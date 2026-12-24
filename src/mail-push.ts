/**
 * Web Push of a new live mail a routing rule asks for (a rule with `push`, such as the
 * owner's push-only rule for codes and sign-in links), to the owner's devices
 * ([ADR 0017](../docs/adr/0017-track-what-is-still-owed-on-each-mail.md) items 14 to 16, [ADR 0011](../docs/adr/0011-verification-codes-in-the-web-client.md)
 * decisions 4 and 5; [web client: notifications](../docs/web-client.md#notifications)).
 *
 * Runs after the preview and the sign-in link are built, first in the head start at receipt
 * (src/receipt-runner.ts) and then as a Workflow step beside routing: it reads
 * the stored code and link, the routing configuration's owners and rule for the mail,
 * and the owner lanes routing has written, and never waits for or calls the
 * classifier. Each mail is pushed at most once (`mail_pushes`). Only a status leaves
 * this module: the code, the link and the sender never enter Workflow step state or
 * logs.
 */
import { resolveGrant } from "./auth.ts";
import { codeView } from "./code-expiry.ts";
import { inboundMessageId, CURRENT_EXTRACTION_SQL } from "./mail-read.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import { liveRoutingMetadata } from "./routing-dispatch.ts";
import { AuthDomainUnavailableError } from "./routing-auth.ts";
import { signInLinkView, SIGN_IN_LINK_COLUMNS, SIGN_IN_LINK_JOIN } from "./sign-in-link-view.ts";
import type { SignInLinkRow } from "./sign-in-link-view.ts";
import type { ShadowRouter } from "./routing.ts";
import {
  pushDevices,
  pushToDevices,
  type PushNotification,
  type StoredSubscription,
  type WebPushEnvironment,
} from "./web-push.ts";

export interface MailPushEnvironment extends WebPushEnvironment {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_GRANTS: string;
}

export const MAIL_PUSH = {
  /** Only mail received at most this long before the step runs is pushed (ADR 0011). */
  maxAgeMs: 10 * 60_000,
  /**
   * Waits for an owner lane that has not answered yet, in order (about a minute in all).
   * After the last one the rules decide as if no owner held the mail (ADR 0011
   * decision 4).
   */
  ownerWaitsMs: [3_000, 5_000, 10_000, 15_000, 30_000],
  /** The push service keeps a notification for an offline device at most this long… */
  ttlMaxSeconds: 15 * 60,
  /** …and at least this long, even for a code that expires sooner. */
  ttlMinSeconds: 60,
  /** Characters of the sender address in the title. */
  titleCharacters: 120,
  /** Characters of the sender address in the tag that replaces its older notification. */
  tagCharacters: 254,
  /** Characters of the link's host in the text. */
  hostCharacters: 100,
  /** Characters of the subject in the text of a rule's push. */
  subjectCharacters: 120,
  /** How long the push service keeps a push that carries the subject (no code or link). */
  subjectTtlSeconds: 60 * 60,
} as const;

export type MailPushStatus =
  /** Not a live mail that may notify, too old, or no rule asks for a push. */
  | "none"
  /** An owner lane answered `handled`. */
  | "owner_handled"
  /** The rule routing applies to the mail is `ignore`, without `push`. */
  | "ignore_rule"
  /** An exclusive owner of the mail has not answered yet: ask again after a wait. */
  | "owner_pending"
  /** This mail, or a copy of it with the same code or link, was pushed before. */
  | "already_pushed"
  /** Sent; `accepted` of `devices` subscriptions were accepted by the push service. */
  | "pushed";

interface PushSource extends SignInLinkRow {
  external_id: string;
  received_at: string | null;
  from_address: string | null;
  message_id: string | null;
  code_value: string | null;
  code_display: string | null;
  code_expires_at: number | null;
  code_lifetime_stated: number | null;
  subject: unknown;
}

/** What the gate reads of the dispatch configuration (src/routing-dispatch-config.ts). */
export interface GateConfiguration {
  artifact: { enabled: boolean };
  owners: readonly { pluginId: string }[];
  router: Pick<ShadowRouter, "evaluate" | "readsSignals">;
  /** The stored rule set, for a configuration that was read ahead. */
  stored?: { id: number };
}

/** Owner lane states that settle the mail as routeOne reads them. */
const SETTLED_LANE = new Set(["handled", "accepted"]);
/** Owner lane states that are still in progress: the owner may yet answer `handled`. A
 * `revoked` lane is offered again after a configuration change. */
const PENDING_LANE = new Set(["ready", "sending", "retry", "uncertain", "revoked"]);
/** Owner lane states of an owner that failed: routing notifies the failure instead of
 * applying the rule. */
const FAILED_LANE = new Set(["rejected", "dead"]);

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((n) => n.toString(16).padStart(2, "0")).join("");

/** Control, direction and invisible characters, removed from notification text: the
 * sender and subject are untrusted. */
const HIDDEN =
  // oxlint-disable-next-line no-control-regex -- Removing them is the point.
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/g;

export function clip(value: string, characters: number): string {
  const all = Array.from(value.replace(HIDDEN, ""));
  return all.length > characters ? `${all.slice(0, characters - 1).join("")}…` : all.join("");
}

interface Gate {
  status: "push" | "owner_handled" | "ignore_rule" | "owner_pending";
  /** The deciding rule or a push-only rule asks for a push (ADR 0017 items 15, 16):
   * nothing else pushes. With `owner_pending`, it holds once no owner handles the mail. */
  rulePush: boolean;
  /** With `owner_pending`: a push-only rule matched, so the push is worth waiting for even
   * when the deciding rule would stop it, since an owner that fails lets it through. */
  pushOnly?: boolean;
  /** The authenticated From domain (`""` for none) when the rules read it, so the
   * notification does not read it again. */
  authDomain?: string | undefined;
}

/** Whether the newest rule set has a rule with `push` (one indexed read). */
async function rulePushStored(db: D1DatabaseSession): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 FROM routing_rules WHERE push=1
      AND rule_set_id=(SELECT max(id) FROM routing_rule_sets) LIMIT 1`)
    .first();
  return row !== null;
}

export function subjectText(subject: unknown): string {
  return typeof subject === "string"
    ? subject.replace(HIDDEN, " ").replace(/\s+/g, " ").trim()
    : "";
}

/** What the gate reads besides the owner lanes, or null when no rule can say to push. */
type GateInputs = {
  config: GateConfiguration;
  live: NonNullable<Awaited<ReturnType<typeof liveRoutingMetadata>>>;
} | null;

async function gateInputs(
  env: MailPushEnvironment,
  db: D1DatabaseSession,
  rawKey: string,
  load: () => Promise<GateConfiguration | null>,
): Promise<GateInputs> {
  // No configuration can be read: no rule says to push.
  const config = await load().catch(() => null);
  if (!config) return null;
  try {
    // A rule that names authDomain needs it, read as routing reads it (ADR 0017 item 9).
    const live = await liveRoutingMetadata(
      db,
      rawKey,
      config.router.readsSignals ? env : undefined,
    );
    return live && { config, live };
  } catch (error) {
    // The original cannot be read: routing holds the mail too, and no rule can be read
    // for it. Any other error fails the step, which is retried, as before.
    if (!(error instanceof AuthDomainUnavailableError)) throw error;
    return null;
  }
}

/**
 * Whether routing has kept the mail from pushing: an owner answered `handled`, or the
 * rule routing applies is `ignore`; and whether that rule asks for a push. Mirrors
 * routeOne's order: exclusive owners first, a `not_applicable` answer passes the mail
 * on, a failed owner is notified instead of the rule, and the rule decides last. The
 * classifier is never consulted: its answer does not matter here (ADR 0017 item 15).
 */
async function routingGate(
  env: MailPushEnvironment,
  rawKey: string,
  /** What was read while an owner was asked, if anything; else it is read here. */
  ahead: Promise<GateInputs> | undefined,
  read: () => Promise<GateInputs>,
  /** What push-only rules may read besides routing's inputs (ADR 0017 item 15). */
  pushInputs: { hasCode: boolean; hasSignInLink: boolean },
): Promise<Gate> {
  const reading = ahead ?? unread(read());
  // A session of its own: it must see the answer of an owner that was waited for, and the
  // rules as they are now.
  const session = env.MAIL_CATALOG.withSession("first-primary");
  const [owned, newest] = await session.batch<{ lane: string; state: string; id: number | null }>([
    session
      .prepare(
        "SELECT lane,state FROM routing_dispatch_outbox WHERE raw_key=? AND lane LIKE 'owner:%'",
      )
      .bind(rawKey),
    session.prepare("SELECT max(id) AS id FROM routing_rule_sets"),
  ]);
  const lanes = owned!.results;
  // Any owner that handled it, at ingress or in routing, under any configuration.
  if (lanes.some((lane) => SETTLED_LANE.has(lane.state)))
    return { status: "owner_handled", rulePush: false };
  let inputs = await reading;
  // Rules that changed since they were read ahead, or could not be read then, are read again.
  const used = inputs?.config.stored?.id;
  if (ahead && (!inputs || (used !== undefined && used !== newest!.results[0]?.id)))
    inputs = await read();
  if (!inputs) return { status: "push", rulePush: false };
  const { config, live } = inputs;
  const gate = decideGate(config, lanes, live, pushInputs);
  return config.router.readsSignals ? { ...gate, authDomain: live.metadata.authDomain } : gate;
}

/** routingGate's answer from what it read. */
function decideGate(
  config: GateConfiguration,
  lanes: readonly { lane: string; state: string }[],
  live: NonNullable<Awaited<ReturnType<typeof liveRoutingMetadata>>>,
  pushInputs: { hasCode: boolean; hasSignInLink: boolean },
): Gate {
  const decision = config.router.evaluate(
    { ...live.metadata, ...pushInputs },
    "live",
    live.receivedAt,
  );
  if (decision.status !== "shadow") return { status: "push", rulePush: false };
  const rulePush = decision.fallback.push === true;
  // Dispatch switched off routes nothing, so no owner holds the mail; the rules still say
  // what pushes.
  if (!config.artifact.enabled)
    return { status: decision.fallback.outcome === "ignore" ? "ignore_rule" : "push", rulePush };
  for (const candidate of decision.candidates) {
    if (candidate.mode !== "exclusive") continue;
    const state = lanes.find((lane) => lane.lane === `owner:${candidate.pluginId}`)?.state;
    // Only an enabled adoption has an owner, and routing skips the others, unless an
    // earlier offer to it is still in flight: then routing holds the mail.
    if (!config.owners.some((owner) => owner.pluginId === candidate.pluginId)) {
      if (state === "sending" || state === "uncertain")
        return { status: "owner_pending", rulePush, pushOnly: decision.pushOnlyMatched === true };
      continue;
    }
    if (state === "not_applicable") continue;
    if (state === undefined || PENDING_LANE.has(state))
      return { status: "owner_pending", rulePush, pushOnly: decision.pushOnlyMatched === true };
    // rejected or dead: routing notifies the owner's failure instead of the rule, so only
    // a push-only rule, which needs no deciding rule, still pushes.
    return { status: "push", rulePush: decision.pushOnlyMatched === true };
  }
  // A failed lane of any owner, a candidate or not, is notified as that owner's failure.
  if (lanes.some((lane) => FAILED_LANE.has(lane.state)))
    return { status: "push", rulePush: decision.pushOnlyMatched === true };
  return { status: decision.fallback.outcome === "ignore" ? "ignore_rule" : "push", rulePush };
}

/**
 * Pushes one live mail once when a rule asks for it (a rule with `push`, such as a
 * push-only rule on `hasCode || hasSignInLink`), with its code or sign-in link if it
 * has one, else its subject. `final` is the last call of the step: an owner that still
 * has not answered no longer holds the push.
 *
 * The owner waits for each round trip. With `after`, the head start's owner offer, what
 * the push needs besides the owner's answer is read at once and while the offer runs.
 */
export async function pushMail(
  env: MailPushEnvironment,
  rawKey: string,
  options: {
    final: boolean;
    /** Nothing reads the owner lanes or claims the push before this ends. It never rejects. */
    after?: Promise<unknown>;
    now?: number;
    /** The dispatch configuration, when the caller has read it… */
    configuration?: () => Promise<GateConfiguration | null>;
    /** …and, in tests, whether it has a rule with push. */
    rulePushStored?: () => Promise<boolean>;
  },
): Promise<{ status: MailPushStatus; devices?: number; accepted?: number }> {
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const load = () => loadDispatchConfiguration(env);
  const early = options.after && {
    gate: unread(gateInputs(env, db, rawKey, options.configuration ?? load)),
    recipients: unread(readRecipients(env, db)),
  };
  // Only a rule with push pushes (ADR 0017 item 15, as amended): unless the newest rule
  // set has one, the Workflow does not read and compile the configuration for it.
  const [row, stored] = await Promise.all([
    readPush(db, rawKey),
    (options.rulePushStored ?? (() => rulePushStored(db)))(),
  ]);
  if (!row || !stored) return { status: "none" };

  await options.after;
  // Judged after the wait: a code may have expired meanwhile.
  const loaded = pushable(row, options.now ?? Date.now());
  if (!loaded) return { status: "none" };
  const { pushCode, pushLink } = loaded;
  const gate = await routingGate(
    env,
    rawKey,
    early?.gate,
    () => gateInputs(env, db, rawKey, (!early && options.configuration) || load),
    { hasCode: pushCode !== null, hasSignInLink: pushLink !== null },
  );
  if (gate.status === "owner_handled") return { status: "owner_handled" };
  // An owner that has not answered may still fail, which lets a push-only rule through.
  if (gate.status === "owner_pending" && !options.final && (gate.rulePush || gate.pushOnly))
    return { status: "owner_pending" };
  // No rule asks for it. A push-only rule's match is already vetoed by `ignore` without
  // push (src/routing.ts), so `ignore_rule` only names why.
  if (!gate.rulePush) return { status: gate.status === "ignore_rule" ? "ignore_rule" : "none" };

  // The notification carries the code or link when there is one, whoever asked for it.
  return deliver(
    env,
    db,
    rawKey,
    loaded,
    options.now ?? Date.now(),
    pushCode ? "code" : pushLink ? "sign_in_link" : "rule",
    gate.authDomain,
    // Read before the claim: a failed read then spends nothing.
    early && (await early.recipients),
  );
}

/** `promise`, which may be dropped before it is awaited: its rejection is then no one's. */
function unread<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

type Recipient = { principal: MailPrincipal; devices: StoredSubscription[] };

/** The devices to push to: of every principal with a subscription whose grant still reads
 * mail (a revoked grant gets nothing). */
async function readRecipients(
  env: MailPushEnvironment,
  db: D1DatabaseSession,
): Promise<Recipient[]> {
  const { results } = await db
    .prepare("SELECT DISTINCT principal_id FROM web_push_subscriptions ORDER BY principal_id")
    .all<{ principal_id: string }>();
  const principals = results.flatMap(({ principal_id }) => {
    const principal = resolveGrant(env.MAIL_GRANTS, principal_id);
    return principal && hasScope(principal, "mail:read") ? [principal] : [];
  });
  return Promise.all(
    principals.map(async (principal) => ({
      principal,
      devices: await pushDevices(env, principal),
    })),
  );
}

type Loaded = NonNullable<ReturnType<typeof pushable>>;
type PushReason = "code" | "sign_in_link" | "rule";

/** A live mail that may notify, with its code and link; null otherwise. */
function readPush(db: D1DatabaseSession, rawKey: string): Promise<PushSource | null> {
  return db
    .prepare(`SELECT s.external_id,s.received_at,
      json_extract(e.metadata_json,'$.from.address') AS from_address,
      json_extract(e.metadata_json,'$.messageId') AS message_id,
      json_extract(e.metadata_json,'$.subject') AS subject,
      pv.code_value,pv.code_display,pv.code_expires_at,pv.code_lifetime_stated,
      ${SIGN_IN_LINK_COLUMNS}
    FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
    LEFT JOIN mail_previews pv ON pv.raw_key=e.raw_key AND pv.manifest_key=e.manifest_key
    ${SIGN_IN_LINK_JOIN}
    WHERE s.raw_key=? AND s.source_kind='email_routing' AND s.notify_events=1
      AND e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL}`)
    .bind(rawKey)
    .first<PushSource>();
}

/** A mail received at most 10 minutes ago, with its unexpired code and link; null for an
 * older one. */
function pushable(row: PushSource, now: number) {
  const received = Date.parse(row.received_at ?? "");
  // A mail without a receipt time cannot be shown to be new.
  if (!Number.isFinite(received) || now - received > MAIL_PUSH.maxAgeMs || received > now + 60_000)
    return null;
  const code =
    row.code_value === null || row.code_display === null
      ? null
      : codeView(
          { value: row.code_value, display: row.code_display },
          row.code_expires_at,
          row.code_lifetime_stated === 1,
          row.received_at,
          now,
        );
  const link = signInLinkView(row, now);
  // An expired code or link is not pushed (docs/verification-codes.md#expiry).
  const pushCode = code && !code.expired ? code : null;
  const pushLink = link?.url ? link : null;
  return { row, pushCode, pushLink };
}

/**
 * Whether Cloudflare's verdict at receipt authenticates the domain of `from`, read as
 * routing reads `authDomain` (src/routing-auth.ts, ADR 0017 item 9). Not when the
 * original cannot be read.
 */
async function authenticatedSender(
  env: MailPushEnvironment,
  db: D1DatabaseSession,
  rawKey: string,
  from: string,
  /** The domain the gate read, when it did. */
  known: string | undefined,
): Promise<boolean> {
  const domain = from.slice(from.lastIndexOf("@") + 1).toLowerCase();
  if (known !== undefined) return known !== "" && known === domain;
  let live;
  try {
    live = await liveRoutingMetadata(db, rawKey, env);
  } catch (error) {
    if (error instanceof AuthDomainUnavailableError) return false;
    throw error;
  }
  return !!live?.metadata.authDomain && live.metadata.authDomain === domain;
}

/** Claims the mail in `mail_pushes` and sends one notification to the owner's devices. */
async function deliver(
  env: MailPushEnvironment,
  db: D1DatabaseSession,
  rawKey: string,
  { row, pushCode, pushLink }: Loaded,
  now: number,
  reason: PushReason,
  authDomain: string | undefined,
  /** The recipients, when they are read already. */
  known?: Recipient[],
): Promise<{ status: MailPushStatus; devices?: number; accepted?: number }> {
  const expiresAt = pushCode
    ? Date.parse(pushCode.expires_at)
    : pushLink
      ? Date.parse(pushLink.expires_at)
      : now + MAIL_PUSH.subjectTtlSeconds * 1000;
  // A copy of the same message (the same Message-ID) delivered to another address, or
  // relayed from Gmail, carries the same code or link and is not pushed again. The key
  // includes the code or link (else the subject), so another mail reusing a Message-ID
  // suppresses nothing but its own duplicate.
  const messageKey =
    typeof row.message_id === "string" && row.message_id
      ? hex(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(
              `${row.message_id}\n${pushCode ? `code\n${pushCode.value}` : pushLink ? `sign_in_link\n${pushLink.url}` : `subject\n${subjectText(row.subject)}`}`,
            ),
          ),
        )
      : null;
  const from = typeof row.from_address === "string" && row.from_address ? row.from_address : null;
  // A newer code or sign-in link from the same sender replaces the older one, which is
  // spent or about to expire. Only a sender Cloudflare authenticated: a forged From would
  // otherwise take a genuine code's notification away. Read before the claim, as it can
  // fail.
  const tag =
    from && (pushCode || pushLink) && (await authenticatedSender(env, db, rawKey, from, authDomain))
      ? `from:${clip(from.toLowerCase(), MAIL_PUSH.tagCharacters)}`
      : null;
  // Claimed before sending: a retry after a failure in between does not push twice.
  const [claimed, recipients] = await Promise.all([
    db
      .prepare(`INSERT INTO mail_pushes(raw_key,reason,message_key,created_at) VALUES(?,?,?,?)
        ON CONFLICT DO NOTHING`)
      .bind(rawKey, reason, messageKey, now)
      .run(),
    known ?? readRecipients(env, db),
  ]);
  if (claimed.meta.changes === 0) return { status: "already_pushed" };

  const page = `/m/${encodeURIComponent(inboundMessageId(row.external_id))}`;
  const notification: PushNotification = {
    title: clip(from ?? "fumi", MAIL_PUSH.titleCharacters),
    body: pushCode
      ? `Code ${pushCode.display}`
      : pushLink
        ? `Sign-in link · ${clip(pushLink.host, MAIL_PUSH.hostCharacters)}`
        : clip(subjectText(row.subject) || "(no subject)", MAIL_PUSH.subjectCharacters),
    // A tap on a code opens the mail page, which copies the code as it opens: a service
    // worker cannot write the clipboard (docs/web-client.md#notifications).
    path: pushCode ? `${page}?copy=code` : page,
    ...(tag ? { tag } : {}),
    ...(pushCode ? { copy: "code" as const } : {}),
  };
  const ttl = Math.min(
    pushCode || pushLink ? MAIL_PUSH.ttlMaxSeconds : MAIL_PUSH.subjectTtlSeconds,
    Math.max(MAIL_PUSH.ttlMinSeconds, Math.floor((expiresAt - now) / 1000)),
  );
  let devices = 0;
  let accepted = 0;
  for (const recipient of recipients) {
    // oxlint-disable-next-line no-await-in-loop -- One principal (the owner) in practice.
    const sent = await pushToDevices(
      env,
      recipient.principal,
      recipient.devices,
      notification,
      ttl,
    );
    devices += sent.devices;
    accepted += sent.accepted;
  }
  await db
    .prepare("UPDATE mail_pushes SET devices=?,accepted=? WHERE raw_key=?")
    .bind(devices, accepted, rawKey)
    .run();
  return { status: "pushed", devices, accepted };
}
