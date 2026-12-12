/**
 * Web Push of a new live mail's verification code or sign-in link, or of the mail a rule
 * with `push` decides, to the owner's devices
 * ([ADR 0017](../docs/adr/0017-track-what-is-still-owed-on-each-mail.md) items 14 to 16, [ADR 0011](../docs/adr/0011-verification-codes-in-the-web-client.md)
 * decisions 4 and 5; [web client: notifications](../docs/web-client.md#notifications)).
 *
 * A Workflow step after the preview and sign-in-link steps, beside routing: it reads
 * the stored code and link, the routing configuration's owners and rule for the mail,
 * and the owner lanes routing has written, and never waits for or calls the
 * classifier. Each mail is pushed at most once (`mail_pushes`). Only a status leaves
 * this module: the code, the link and the sender never enter Workflow step state or
 * logs.
 */
import { resolveGrant } from "./auth.ts";
import { codeView } from "./code-expiry.ts";
import { inboundMessageId, CURRENT_EXTRACTION_SQL } from "./mail-read.ts";
import { hasScope } from "./principal.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import { liveRoutingMetadata } from "./routing-dispatch.ts";
import { AuthDomainUnavailableError } from "./routing-auth.ts";
import { signInLinkView, SIGN_IN_LINK_COLUMNS, SIGN_IN_LINK_JOIN } from "./sign-in-link-view.ts";
import type { SignInLinkRow } from "./sign-in-link-view.ts";
import type { ShadowRouter } from "./routing.ts";
import { pushToPrincipal, type WebPushEnvironment } from "./web-push.ts";

export interface MailPushEnvironment extends WebPushEnvironment {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_GRANTS: string;
}

export const MAIL_PUSH = {
  /** Only mail received at most this long before the step runs is pushed (ADR 0011). */
  maxAgeMs: 10 * 60_000,
  /**
   * Waits for an owner lane that has not answered yet, in order (about a minute in all).
   * After the last one the mail is pushed anyway, as for any mail routing has not
   * decided (ADR 0011 decision 4).
   */
  ownerWaitsMs: [3_000, 5_000, 10_000, 15_000, 30_000],
  /** The push service keeps a notification for an offline device at most this long… */
  ttlMaxSeconds: 15 * 60,
  /** …and at least this long, even for a code that expires sooner. */
  ttlMinSeconds: 60,
  /** Characters of the sender address in the title. */
  titleCharacters: 120,
  /** Characters of the link's host in the text. */
  hostCharacters: 100,
  /** Characters of the subject in the text of a rule's push. */
  subjectCharacters: 120,
  /** How long the push service keeps a push that carries the subject (no code or link). */
  subjectTtlSeconds: 60 * 60,
} as const;

export type MailPushStatus =
  /** Not a live mail that may notify, too old, or neither a code nor a link (still valid)
   * nor a rule with `push`. */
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
  router: Pick<ShadowRouter, "evaluate" | "readsAuthDomain">;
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

function clip(value: string, characters: number): string {
  const all = Array.from(value.replace(HIDDEN, ""));
  return all.length > characters ? `${all.slice(0, characters - 1).join("")}…` : value;
}

interface Gate {
  status: "push" | "owner_handled" | "ignore_rule" | "owner_pending";
  /** The rule routing applies sets `push: true` (ADR 0017 item 16). With
   * `owner_pending`, it holds once no owner handles the mail. */
  rulePush: boolean;
}

/** Whether the newest rule set has a rule with `push` (one indexed read). */
async function rulePushStored(db: D1DatabaseSession): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 FROM routing_rules WHERE push=1
      AND rule_set_id=(SELECT max(id) FROM routing_rule_sets) LIMIT 1`)
    .first();
  return row !== null;
}

function subjectText(subject: unknown): string {
  return typeof subject === "string"
    ? subject.replace(HIDDEN, " ").replace(/\s+/g, " ").trim()
    : "";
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
  load: () => Promise<GateConfiguration | null>,
): Promise<Gate> {
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const { results: lanes } = await db
    .prepare(
      "SELECT lane,state FROM routing_dispatch_outbox WHERE raw_key=? AND lane LIKE 'owner:%'",
    )
    .bind(rawKey)
    .all<{ lane: string; state: string }>();
  // Any owner that handled it, at ingress or in routing, under any configuration.
  if (lanes.some((lane) => SETTLED_LANE.has(lane.state)))
    return { status: "owner_handled", rulePush: false };
  let config;
  try {
    config = await load();
  } catch {
    // No configuration can be read: routing cannot decide either, so the mail pushes.
    return { status: "push", rulePush: false };
  }
  if (!config?.artifact.enabled) return { status: "push", rulePush: false };
  let metadata;
  try {
    // A rule that names authDomain needs it, read as routing reads it (ADR 0017 item 9).
    metadata = await liveRoutingMetadata(
      db,
      rawKey,
      config.router.readsAuthDomain ? env : undefined,
    );
  } catch (error) {
    // The original cannot be read: routing holds the mail too, so it pushes. Any other
    // error fails the step, which is retried, as before.
    if (!(error instanceof AuthDomainUnavailableError)) throw error;
    return { status: "push", rulePush: false };
  }
  if (!metadata) return { status: "push", rulePush: false };
  const decision = config.router.evaluate(metadata, "live");
  if (decision.status !== "shadow") return { status: "push", rulePush: false };
  const rulePush = decision.fallback.push === true;
  for (const candidate of decision.candidates) {
    if (candidate.mode !== "exclusive") continue;
    const state = lanes.find((lane) => lane.lane === `owner:${candidate.pluginId}`)?.state;
    // Only an enabled adoption has an owner, and routing skips the others, unless an
    // earlier offer to it is still in flight: then routing holds the mail.
    if (!config.owners.some((owner) => owner.pluginId === candidate.pluginId)) {
      if (state === "sending" || state === "uncertain")
        return { status: "owner_pending", rulePush };
      continue;
    }
    if (state === "not_applicable") continue;
    if (state === undefined || PENDING_LANE.has(state))
      return { status: "owner_pending", rulePush };
    // rejected or dead: routing notifies the owner's failure, not the rule.
    return { status: "push", rulePush: false };
  }
  // A failed lane of any owner, a candidate or not, is notified as that owner's failure.
  if (lanes.some((lane) => FAILED_LANE.has(lane.state))) return { status: "push", rulePush: false };
  return { status: decision.fallback.outcome === "ignore" ? "ignore_rule" : "push", rulePush };
}

/**
 * Pushes one live mail once: its code or sign-in link, or, for a rule with `push`, the
 * mail itself. `final` is the last call of the step: an owner that still has not
 * answered no longer holds the push.
 */
export async function pushMail(
  env: MailPushEnvironment,
  rawKey: string,
  options: {
    final: boolean;
    now?: number;
    /** Tests: the dispatch configuration, instead of the stored one… */
    configuration?: () => Promise<GateConfiguration | null>;
    /** …and whether it has a rule with push. */
    rulePushStored?: () => Promise<boolean>;
  },
): Promise<{ status: MailPushStatus; devices?: number; accepted?: number }> {
  const now = options.now ?? Date.now();
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const loaded = await loadPush(db, rawKey, now);
  if (!loaded) return { status: "none" };
  const { pushCode, pushLink } = loaded;
  // Mail with no code or link pushes only for a rule with push: unless the newest rule
  // set has one, the configuration is not read and compiled for it.
  if (!pushCode && !pushLink) {
    const stored = options.rulePushStored ?? (() => rulePushStored(db));
    if (!(await stored())) return { status: "none" };
  }

  const gate = await routingGate(
    env,
    rawKey,
    options.configuration ?? (() => loadDispatchConfiguration(env)),
  );
  if (gate.status === "owner_handled") return { status: "owner_handled" };
  if (!pushCode && !pushLink && !gate.rulePush) return { status: "none" };
  if (gate.status === "owner_pending" && !options.final) return { status: "owner_pending" };
  // A rule's push goes with any outcome, `ignore` included (ADR 0017 item 16); an
  // `ignore` rule without it stops the code and link push (item 15).
  if (gate.status === "ignore_rule" && !gate.rulePush) return { status: "ignore_rule" };

  // The notification carries the code or link when there is one, whoever asked for it.
  return deliver(
    env,
    db,
    rawKey,
    loaded,
    now,
    pushCode ? "code" : pushLink ? "sign_in_link" : "rule",
  );
}

/**
 * Pushes a new live mail the classifier marked a security alert: a sign-in, password or
 * 2-step change, lock or fraud warning the owner may not have caused (ADR 0017 item 16).
 * Reads the classifier's stored answer, so only mail that reached the classifier pushes:
 * no owner handled it and no rule decided it. Called by mail processing once routing and
 * the code and sign-in link steps are done. Once, like every push.
 */
export async function pushSecurityNotice(
  env: MailPushEnvironment,
  rawKey: string,
  now = Date.now(),
): Promise<{ status: MailPushStatus; devices?: number; accepted?: number }> {
  const db = env.MAIL_CATALOG.withSession("first-primary");
  // The classifier's newest stored answer for the mail's current extraction; a mail it
  // never saw (an owner or a rule decided it) has none.
  const answer = await db
    .prepare(`SELECT json_extract(c.result_json,'$.evidenceCode') AS evidence
      FROM routing_classifications c
      JOIN archive_sources s ON s.raw_key=c.raw_key AND s.raw_sha256=c.source_sha256
      JOIN mail_extractions e ON e.raw_key=c.raw_key AND e.manifest_key=c.manifest_key
      WHERE c.raw_key=? AND c.state='complete' AND e.extractor_version='mime-v1'
        AND ${CURRENT_EXTRACTION_SQL}
      ORDER BY c.updated_at DESC LIMIT 1`)
    .bind(rawKey)
    .first<{ evidence: string | null }>();
  if (answer?.evidence !== "model_security_alert") return { status: "none" };
  const loaded = await loadPush(db, rawKey, now);
  if (!loaded) return { status: "none" };
  const { pushCode, pushLink } = loaded;
  return deliver(
    env,
    db,
    rawKey,
    loaded,
    now,
    pushCode ? "code" : pushLink ? "sign_in_link" : "security_alert",
  );
}

type Loaded = NonNullable<Awaited<ReturnType<typeof loadPush>>>;
type PushReason = "code" | "sign_in_link" | "rule" | "security_alert";

/** A live mail that may notify, received at most 10 minutes ago, with its unexpired code
 * and link; null otherwise. */
async function loadPush(db: D1DatabaseSession, rawKey: string, now: number) {
  const row = await db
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
  if (!row) return null;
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

/** Claims the mail in `mail_pushes` and sends one notification to the owner's devices. */
async function deliver(
  env: MailPushEnvironment,
  db: D1DatabaseSession,
  rawKey: string,
  { row, pushCode, pushLink }: Loaded,
  now: number,
  reason: PushReason,
): Promise<{ status: MailPushStatus; devices?: number; accepted?: number }> {
  const expiresAt = pushCode
    ? Date.parse(pushCode.expires_at)
    : pushLink
      ? Date.parse(pushLink.expires_at)
      : now + MAIL_PUSH.subjectTtlSeconds * 1000;
  // A copy of the same message (the same Message-ID) delivered to another address, or
  // relayed from Gmail, carries the same code or link and is not pushed again. The key
  // includes the code or link (else the subject), so another mail reusing a Message-ID
  // suppresses nothing but its own duplicate. Not the reason: a copy pushed for a rule
  // and one pushed as a security alert are the same push.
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
  // Claimed before sending: a retry after a failure in between does not push twice.
  const claimed = await db
    .prepare(`INSERT INTO mail_pushes(raw_key,reason,message_key,created_at) VALUES(?,?,?,?)
      ON CONFLICT DO NOTHING`)
    .bind(rawKey, reason, messageKey, now)
    .run();
  if (claimed.meta.changes === 0) return { status: "already_pushed" };

  const notification = {
    title: clip(
      typeof row.from_address === "string" && row.from_address ? row.from_address : "fumi",
      MAIL_PUSH.titleCharacters,
    ),
    body: pushCode
      ? `Code ${pushCode.display}`
      : pushLink
        ? `Sign-in link · ${clip(pushLink.host, MAIL_PUSH.hostCharacters)}`
        : clip(subjectText(row.subject) || "(no subject)", MAIL_PUSH.subjectCharacters),
    path: `/m/${encodeURIComponent(inboundMessageId(row.external_id))}`,
  };
  const ttl = Math.min(
    pushCode || pushLink ? MAIL_PUSH.ttlMaxSeconds : MAIL_PUSH.subjectTtlSeconds,
    Math.max(MAIL_PUSH.ttlMinSeconds, Math.floor((expiresAt - now) / 1000)),
  );
  // The owner's devices: every principal with a subscription whose grant still reads
  // mail (a revoked grant gets nothing).
  const { results: principals } = await db
    .prepare("SELECT DISTINCT principal_id FROM web_push_subscriptions ORDER BY principal_id")
    .all<{ principal_id: string }>();
  let devices = 0;
  let accepted = 0;
  for (const { principal_id } of principals) {
    const principal = resolveGrant(env.MAIL_GRANTS, principal_id);
    if (!principal || !hasScope(principal, "mail:read")) continue;
    // oxlint-disable-next-line no-await-in-loop -- One principal (the owner) in practice.
    const sent = await pushToPrincipal(env, principal, notification, ttl);
    devices += sent.devices;
    accepted += sent.accepted;
  }
  await db
    .prepare("UPDATE mail_pushes SET devices=?,accepted=? WHERE raw_key=?")
    .bind(devices, accepted, rawKey)
    .run();
  return { status: "pushed", devices, accepted };
}
