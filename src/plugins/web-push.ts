/**
 * The built-in plugin `web-push`: Web Push of a new live mail a routing rule asks for (a
 * rule with `push`, such as the owner's push-only rule for codes and sign-in links), to the
 * owner's devices ([ADR 0017](../../docs/adr/0017-track-what-is-still-owed-on-each-mail.md)
 * items 14 to 16, [ADR 0011](../../docs/adr/0011-verification-codes-in-the-web-client.md)
 * decisions 4 and 5; [web client: notifications](../../docs/web-client.md#notifications)).
 *
 * Runs after the preview and the sign-in link are built, first in the head start at receipt
 * (src/ingress/receipt-runner.ts) and then as a Workflow step beside routing: it reads
 * the stored code and link, the routing configuration's owners and rule for the mail,
 * and the owner lanes routing has written, and never waits for or calls the
 * classifier. Each mail is pushed at most once. Only a status leaves this module: the
 * code, the link and the sender never enter `plugin_deliveries`, Workflow step state or
 * logs.
 */
import { codeView } from "../extraction/code-expiry.ts";
import { inboundMessageId, CURRENT_EXTRACTION_SQL } from "../shared/mail-record.ts";
import { WEB_PUSH_PLUGIN } from "../routing/builtin-plugins.ts";
import { ownerStanding, ownerStandingStatements } from "../routing/owner-standing.ts";
import { loadDispatchConfiguration } from "../routing/routing-dispatch-config.ts";
import { routingOperationId } from "../routing/routing-dispatch-outbox.ts";
import { liveRoutingMetadata } from "../routing/routing-dispatch-source.ts";
import { AuthDomainUnavailableError } from "../routing/routing-auth.ts";
import {
  signInLinkView,
  SIGN_IN_LINK_COLUMNS,
  signInLinkJoin,
} from "../extraction/sign-in-link-view.ts";
import type { SignInLinkRow } from "../extraction/sign-in-link-view.ts";
import type { SignInFacts } from "../extraction/sign-in-reading.ts";
import { allNeeds, fieldNeeds } from "../routing/routing-fields.ts";
import type { ShadowRouter } from "../routing/routing.ts";
import {
  clip,
  PUSH_TEXT_LIMITS,
  readRecipients,
  subjectText,
  type MailPushEnvironment,
  type PushRecipient,
} from "../push/mail-text.ts";
import { pushToDevices, type PushNotification } from "../push/web-push.ts";
import { insertDelivery, logDelivery, recordAnswer } from "./deliveries.ts";
import type { RoutingPlugin } from "./plugin.ts";

export const MAIL_PUSH_LIMITS = {
  /** Only mail received at most this long before the step runs is pushed.
   * Choice: ADR 0011. Measured 2027-01-02: 194 mails were 4.5 s old at most, so this only
   * keeps an outage from ending in a burst of codes that are of no use. */
  maxAgeMs: 10 * 60_000,
  /** A receipt time may be this far ahead of the clock of the Worker that pushes.
   * Choice: clocks of one platform differ by far less, and a later time is a broken one. */
  clockSkewMs: 60_000,
  /**
   * Waits for an owner lane that has not answered yet, in order.
   * After the last one the rules decide as if no owner held the mail.
   * Choice: about a minute in all, after which ADR 0011 (decision 4) pushes anyway. An owner
   * has 5 s for an answer (`OWNER_TIMEOUT_MS`), so most are settled after the second.
   */
  ownerWaitsMs: [3_000, 5_000, 10_000, 15_000, 30_000],
  /** The push service keeps a notification for an offline device at most this long…
   * From: half of what a code is taken to be valid when its mail does not say. */
  ttlMaxSeconds: 15 * 60,
  /** …and at least this long, even for a code that expires sooner.
   * Choice: a phone that sleeps may take some seconds to connect. */
  ttlMinSeconds: 60,
  /** Characters of the sender address in the tag that replaces its older notification.
   * Standard: an address has at most 254 (RFC 3696, erratum 1690). */
  tagCharacters: 254,
  /** Characters of the link's host in the text.
   * Choice: a notification shows about 40 in a line; the end of a longer host is cut. */
  hostCharacters: 100,
  /** How long the push service keeps a push that carries the subject (no code or link).
   * Choice: what is an hour old is seen in the list as well. */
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

/** One notification, for every device that may read the mailbox. */
interface PushContext {
  env: MailPushEnvironment;
  recipients: readonly PushRecipient[];
  notification: PushNotification;
  ttl: number;
}

export const webPushPlugin = {
  id: WEB_PUSH_PLUGIN,
  mode: "observer",
  stage: "fast",
  source: "builtin",
  // A code is worthless minutes later, and a push that was lost may still have arrived.
  retry: "none",
  wants: ({ push }) => push,
  async deliver({ env, recipients, notification, ttl }: PushContext) {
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
    return {
      result: accepted ? "handled" : devices ? "rejected" : "not_applicable",
      facts: { devices, accepted },
    };
  },
} satisfies RoutingPlugin<PushContext>;

interface PushSource extends SignInLinkRow {
  external_id: string;
  raw_sha256: string;
  received_at: string | null;
  from_address: string | null;
  message_id: string | null;
  code_value: string | null;
  code_display: string | null;
  code_expires_at: number | null;
  code_lifetime_stated: number | null;
  subject: unknown;
}

/** What the gate reads of the dispatch configuration (src/routing/routing-dispatch-config.ts). */
export interface GateConfiguration {
  /** The stored rule set; its `id` tells whether a configuration read ahead is still the
   * newest. */
  stored: { enabled: boolean; id?: number };
  owners: readonly { pluginId: string }[];
  router: Pick<ShadowRouter, "evaluate" | "needs">;
}

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((n) => n.toString(16).padStart(2, "0")).join("");

interface Gate {
  status: "push" | "owner_handled" | "ignore_rule" | "owner_pending";
  /** The deciding rule or a push-only rule asks for a push (ADR 0017 items 15, 16):
   * nothing else pushes. With `owner_pending`, it holds once no owner handles the mail. */
  rulePush: boolean;
  /** The authenticated From domain (`""` for none) when the rules read it, so the
   * notification does not read it again. */
  authDomain?: string | undefined;
  /** The rule set that was read. */
  ruleSetId?: number | undefined;
}

/** Whether the newest rule set has a rule with `push` (one indexed read). */
async function rulePushStored(db: D1DatabaseSession): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 FROM routing_rule_versions
      WHERE last_rule_set_id IS NULL AND push=1 LIMIT 1`)
    .first();
  return row !== null;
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
      env,
      allNeeds(config.router.needs.exclusive, config.router.needs.rules),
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
 * Whether routing has kept the mail from pushing: an owner handled it, or the rule routing
 * applies is `ignore`; and whether that rule asks for a push. The owners stand as routing
 * reads them, and the rule decides last (ADR 0014 amendment). The classifier is never
 * consulted: its answer does not matter here (ADR 0017 item 15).
 */
async function routingGate(
  env: MailPushEnvironment,
  rawKey: string,
  /** What was read while an owner was asked, if anything; else it is read here. */
  ahead: Promise<GateInputs> | undefined,
  read: () => Promise<GateInputs>,
  /** The code or link the mail list shows, which push-only rules read (ADR 0017 item 15). */
  shown: SignInFacts,
): Promise<Gate> {
  const reading = ahead ?? unread(read());
  // A session of its own: it must see the answer of an owner that was waited for, and the
  // rules as they are now.
  const session = env.MAIL_CATALOG.withSession("first-primary");
  const [newest, ...standing] = await session.batch<{ id: number | null }>([
    session.prepare("SELECT max(id) AS id FROM routing_rule_sets"),
    ...ownerStandingStatements(session, rawKey),
  ]);
  // Any owner that handled it, at ingress or in routing, under any configuration.
  if (ownerStanding({ owners: [] }, [], standing) === "handled")
    return { status: "owner_handled", rulePush: false };
  let inputs = await reading;
  // Rules that changed since they were read ahead, or could not be read then, are read again.
  const used = inputs?.config.stored.id;
  if (ahead && (!inputs || (used !== undefined && used !== newest!.results[0]?.id)))
    inputs = await read();
  if (!inputs) return { status: "push", rulePush: false };
  const { config, live } = inputs;
  const decision = config.router.evaluate(live.metadata, "live", live.receivedAt, shown);
  if (decision.status !== "shadow") return { status: "push", rulePush: false };
  const { candidates, fallback } = decision;
  return {
    // Dispatch switched off routes nothing, so no owner holds the mail; the rules still say
    // what pushes.
    status:
      config.stored.enabled && ownerStanding(config, candidates, standing) === "pending"
        ? "owner_pending"
        : fallback.outcome === "ignore"
          ? "ignore_rule"
          : "push",
    rulePush: webPushPlugin.wants({
      candidates,
      push: fallback.push === true,
      notify: fallback.outcome === "notify",
    }),
    ruleSetId: config.stored.id,
    authDomain: live.metadata.authDomain,
  };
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
    {
      hasCode: pushCode !== null,
      hasSignInLink: pushLink !== null,
      signInLinkHost: pushLink?.host ?? "",
    },
  );
  if (gate.status === "owner_handled") return { status: "owner_handled" };
  if (gate.status === "owner_pending" && !options.final && gate.rulePush)
    return { status: "owner_pending" };
  // No rule asks for it. A push-only rule's match is already vetoed by `ignore` without
  // push (src/routing/routing.ts), so `ignore_rule` only names why.
  if (!gate.rulePush) return { status: gate.status === "ignore_rule" ? "ignore_rule" : "none" };

  // The notification carries the code or link when there is one, whoever asked for it.
  return deliver(
    env,
    db,
    rawKey,
    loaded,
    options.now ?? Date.now(),
    pushCode ? "code" : pushLink ? "sign_in_link" : "rule",
    gate,
    // Read before the claim: a failed read then spends nothing.
    early && (await early.recipients),
  );
}

/** `promise`, which may be dropped before it is awaited: its rejection is then no one's. */
function unread<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

type Loaded = NonNullable<ReturnType<typeof pushable>>;
type PushReason = "code" | "sign_in_link" | "rule";

/** A live mail that may notify, with its code and link; null otherwise. */
function readPush(db: D1DatabaseSession, rawKey: string): Promise<PushSource | null> {
  return db
    .prepare(`SELECT s.external_id,s.raw_sha256,s.received_at,
      json_extract(e.metadata_json,'$.from.address') AS from_address,
      json_extract(e.metadata_json,'$.messageId') AS message_id,
      json_extract(e.metadata_json,'$.subject') AS subject,
      pv.code_value,pv.code_display,pv.code_expires_at,pv.code_lifetime_stated,
      ${SIGN_IN_LINK_COLUMNS}
    FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
    LEFT JOIN mail_previews pv ON pv.raw_key=e.raw_key AND pv.manifest_key=e.manifest_key
    ${signInLinkJoin("s")}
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
  if (
    !Number.isFinite(received) ||
    now - received > MAIL_PUSH_LIMITS.maxAgeMs ||
    received > now + MAIL_PUSH_LIMITS.clockSkewMs
  )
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
 * routing reads `authDomain` (src/routing/routing-auth.ts, ADR 0017 item 9). Not when the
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
    live = await liveRoutingMetadata(db, rawKey, env, fieldNeeds(["authDomain"]));
  } catch (error) {
    if (error instanceof AuthDomainUnavailableError) return false;
    throw error;
  }
  return !!live?.metadata.authDomain && live.metadata.authDomain === domain;
}

/** Claims the mail in `plugin_deliveries` and sends one notification to the owner's devices. */
async function deliver(
  env: MailPushEnvironment,
  db: D1DatabaseSession,
  rawKey: string,
  { row, pushCode, pushLink }: Loaded,
  now: number,
  reason: PushReason,
  { authDomain, ruleSetId }: Gate,
  /** The recipients, when they are read already. */
  known?: PushRecipient[],
): Promise<{ status: MailPushStatus; devices?: number; accepted?: number }> {
  const expiresAt = pushCode
    ? Date.parse(pushCode.expires_at)
    : pushLink
      ? Date.parse(pushLink.expires_at)
      : now + MAIL_PUSH_LIMITS.subjectTtlSeconds * 1000;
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
      ? `from:${clip(from.toLowerCase(), MAIL_PUSH_LIMITS.tagCharacters)}`
      : null;
  const operationId = await routingOperationId(rawKey, `observer:${webPushPlugin.id}`);
  const [claimed, recipients] = await Promise.all([
    insertDelivery(db, webPushPlugin, {
      operationId,
      rawKey,
      rawSha256: row.raw_sha256,
      ruleSetId: ruleSetId ?? null,
      dedupeKey: messageKey,
      facts: { reason },
      // A retry after a failure in between does not push twice.
      claimed: true,
      now,
    }).run(),
    known ?? readRecipients(env, db),
  ]);
  if (claimed.meta.changes === 0) return { status: "already_pushed" };

  const page = `/m/${encodeURIComponent(inboundMessageId(row.external_id))}`;
  const notification: PushNotification = {
    title: clip(from ?? "fumi", PUSH_TEXT_LIMITS.titleCharacters),
    body: pushCode
      ? `Code ${pushCode.display}`
      : pushLink
        ? `Sign-in link · ${clip(pushLink.host, MAIL_PUSH_LIMITS.hostCharacters)}`
        : clip(subjectText(row.subject) || "(no subject)", PUSH_TEXT_LIMITS.subjectCharacters),
    // A tap on a code opens the mail page, which copies the code as it opens: a service
    // worker cannot write the clipboard (docs/web-client.md#notifications).
    path: pushCode ? `${page}?copy=code` : page,
    ...(tag ? { tag } : {}),
    ...(pushCode ? { copy: "code" as const } : {}),
  };
  const ttl = Math.min(
    pushCode || pushLink ? MAIL_PUSH_LIMITS.ttlMaxSeconds : MAIL_PUSH_LIMITS.subjectTtlSeconds,
    Math.max(MAIL_PUSH_LIMITS.ttlMinSeconds, Math.floor((expiresAt - now) / 1000)),
  );
  const started = Date.now();
  const { result, facts } = await webPushPlugin.deliver({ env, recipients, notification, ttl });
  const ended = now + Date.now() - started;
  logDelivery(rawKey, webPushPlugin.id, result, 1, ended - Date.parse(row.received_at!));
  await recordAnswer(
    db,
    webPushPlugin,
    { operation_id: operationId, attempts: 0 },
    { result, facts: { reason, ...facts } },
    ended,
  );
  return { status: "pushed", ...facts };
}
