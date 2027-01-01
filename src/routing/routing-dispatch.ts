import {
  CLASSIFICATION_FAILED_EVIDENCE,
  NOTE_IGNORE_PREFIX,
  SPAM_EVIDENCE,
  type RoutingOutcome,
  COPY_HANDLED_EVIDENCE,
  COPY_NOTIFIED_EVIDENCE,
  FAILED_MANIFEST,
} from "./routing-outcome.ts";
import {
  AuthDomainUnavailableError,
  type RoutingAuthEnvironment,
  routingSignals,
} from "./routing-auth.ts";
import * as v from "valibot";
import { ROUTING_LIMITS, routingCategorySchema, routingReceivedAt } from "./routing.ts";
import type { RoutingMetadata, ShadowCandidate, ShadowDecision } from "./routing.ts";
import { parseReceipt } from "../catalog/receipt-schema.ts";
import { inboundMessageId } from "../shared/mail-record.ts";
import { validSigningSecret } from "./webhook-signature.ts";
import {
  notificationAdapterSchema,
  canonicalOfferJson,
  dispatchDigest,
  exchangeOffer,
  exchangeWebhook,
  mappedEntry,
  readDispatchBytes,
  DispatchDecodeError,
} from "./plugin-offer.ts";
import type {
  OfferReceipt,
  OfferTransport,
  PluginOfferRequest,
  NotificationAdapter,
  RoutingOfferService,
} from "./plugin-offer.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import { routingRpcOwnerBindings } from "./routing-rpc-owners.ts";
import { closeScan, FULL_SCAN, openScan, requestFullScan } from "../shared/scan-schedule.ts";
import type { DispatchConfiguration, OfferField } from "./routing-dispatch-config.ts";
import { copyRoutedSql, routedCopy } from "./routing-copies.ts";
import { readSignInPart, routedOriginal, signInFields } from "./sign-in-offer.ts";
import type { SignInSource } from "./sign-in-offer.ts";
import { htmlToText } from "../extraction/html-text.ts";

export interface RoutingDispatchSource {
  /** What the source is routed on. `mime`: a complete current extraction. `failed`: its
   * MIME processing ended `failed` (ADR 0007); it is always notified, with no rules,
   * owners, classifier or gate. `frozen`: a failure notification that was already sent
   * at least once keeps retrying its own frozen identity. `sms`: an SMS from the owner's
   * phone (ADR 0010), routed like mail by the same rules, classifier, gate and
   * destination, and offered only to owners whose manifest reads `channel` (ADR 0014).
   * `ingress`: live mail offered to an
   * exclusive owner at receipt, before MIME processing (ADR 0012); its
   * metadata and text come from the original bytes in memory, and its rows are fenced
   * on those bytes alone. */
  basis: "mime" | "failed" | "frozen" | "sms" | "ingress";
  rawKey: string;
  /** The `read_email` ID of this live message, `mail_<ingestId>`, or the `read_sms` ID
   * of an SMS, `sms_<uuid>`. */
  messageId: string;
  rawSha256: string;
  /** The extraction's `updated_at`, or minus the failed job's `updated_at` for a
   * `failed` source, so the two can never compare equal. */
  extractionUpdatedAt: number;
  receivedAt: string | null;
  metadata: RoutingMetadata;
  metadataJson: string;
  bodyJsonKey: string;
  bodyTextKey: string | null;
  /** The stored HTML part. An owner's grant reads it only when there is no text part. */
  bodyHtmlKey: string | null;
  manifestKey: string;
  /** For mail, the SMTP envelope from the receipt. For an SMS, the sender as the phone
   * reported it and the owner's line number, or null when the line is unknown. */
  envelope: { from: string; to: string } | null;
  /** An SMS's text, from its D1 row. */
  sms?: { text: string };
  /** An `ingress` source's body text, decoded from the original bytes in memory, or null
   * when there is none within the owner text bound. */
  ingressText?: string | null;
  /** An `ingress` source's decoded text and HTML parts and its original bytes, for the
   * `signIn` and `authenticatedDomain` fields. */
  ingressMail?: { text: string | null; html: string | null; raw: Uint8Array };
}
export interface RoutingFallback {
  outcome: RoutingOutcome;
  category: string | null;
  urgent: boolean;
  evidenceCode: string;
  /** The sender note that let the classifier `ignore` the mail (ADR 0017 item 12). */
  senderNote?: string | undefined;
  /** A spam rule or the classifier's spam answer decided (ADR 0021 decision 4). */
  spam?: true | undefined;
}
export interface RoutingDispatchRuntime {
  resolveFallback?(
    source: RoutingDispatchSource,
    decision: ShadowDecision,
  ): Promise<RoutingFallback>;
  gateNotification?(
    source: RoutingDispatchSource,
    resolution: RoutingFallback,
    operationId: string,
  ): Promise<{ outcome: "allow" | "ignore" | "hold"; evidenceCode: string }>;
  transport?: OfferTransport;
  now?: () => number;
  /** Waits before an owner retry; tests advance their clock instead. */
  sleep?: (ms: number) => Promise<void>;
}
export interface RoutingDispatchEnvironment {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_CATALOG: D1Database;
  ROUTING_DISPATCH_AUTH?: string;
  ROUTING_DISPATCH_RPC?: Pick<Fetcher, "fetch"> | RoutingOfferService;
  ROUTING_DISPATCH_RPC_IDENTITY?: string;
  ROUTING_DISPATCH_RPC_TOKEN?: OidcTokenBinding;
  /** Named RPC owners (ADR 0014); their bindings are `ROUTING_OWNER_RPC_<index>` and
   * `ROUTING_OWNER_RPC_TOKEN_<index>`. */
  ROUTING_RPC_OWNERS?: string;
  /** The tayori Worker, which serves `TAYORI_ORIGIN`. */
  TAYORI?: Pick<Fetcher, "fetch">;
}
/** The origin of tayori, the relay that receives the notification webhook. */
export const TAYORI_ORIGIN = "https://tayori.takuk.me";
declare global {
  interface Env {
    ROUTING_DISPATCH_AUTH?: string;
  }
}
interface Control {
  revision: number;
  generation: number;
  configuration_sha256: string;
  destination_sha256: string;
  accepting: number;
  paused: number;
}
interface Outbox {
  operation_id: string;
  raw_key: string;
  lane: string;
  revision: number;
  generation: number;
  source_sha256: string;
  extraction_updated_at: number;
  manifest_key: string;
  target_id: string;
  adapter_json: string;
  credential_sha256: string | null;
  payload_json: string;
  request_sha256: string;
  grant_fields_json: string;
  state:
    | "ready"
    | "sending"
    | "retry"
    | "uncertain"
    | "handled"
    | "accepted"
    | "not_applicable"
    | "rejected"
    | "revoked"
    | "dead";
  attempts: number;
  attempt_expires_at: number;
  reconciliation_attempts: number;
  next_attempt_at: number;
  lease_token: string | null;
  lease_until: number;
  receipt_json: string | null;
  failure_code: string | null;
  created_at: number;
}
interface SourceRow {
  raw_key: string;
  raw_sha256: string;
  updated_at: number;
  metadata_json: string;
  attachment_count: number;
  body_json_key: string;
  body_text_key: string | null;
  body_html_key: string | null;
  manifest_key: string;
  received_at: string | null;
  receipt_snapshot: string | null;
  external_id: string;
}
type Session = D1DatabaseSession;
const LIMIT = 3;
/** Live mail that may notify, with its original present. */
export const LIVE_SOURCE_SQL = `s.raw_state='present' AND s.source_kind='email_routing' AND s.notify_events=1`;
/** Complete current MIME sources of live mail that may notify. */
const DISPATCH_SOURCE_SQL = `e.extractor_version='mime-v1' AND e.status='complete' AND ${LIVE_SOURCE_SQL} AND s.raw_sha256=e.raw_sha256`;
/** No job row, one for other bytes or another extraction, or an undecided (`waiting` or
 * `held`) job of an older configuration. A job decided under an older revision (`ignored`,
 * `complete` or `dead`) keeps its outcome; a new revision does not route it again
 * (owner, 2026-12-12 04:02 UTC). */
const STALE_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=e.raw_sha256 OR j.extraction_updated_at!=e.updated_at OR (j.revision<? AND j.state IN ('waiting','held'))`;
/** 1 for a source whose notification has a retry due: routing the source makes that
 * attempt. An owner's retry does not count, since a source may be past its owners. Takes
 * the current time; reads only the due `retry` rows, from their state index. */
const RETRY_DUE_SQL = `COALESCE(j.raw_key,'') IN (SELECT raw_key FROM routing_dispatch_outbox WHERE state='retry' AND next_attempt_at<=? AND lane='action')`;
const COMPLETE_EXTRACTION_SQL = `EXISTS(SELECT 1 FROM mail_extractions x WHERE x.raw_key=s.raw_key
      AND x.extractor_version='mime-v1' AND x.status='complete' AND x.raw_sha256=s.raw_sha256)`;
/** Live mail whose MIME processing ended in failure (ADR 0007): its `mime-v1` job is
 * `failed` and it has no complete current extraction. A job still `pending` or `running`
 * is not an outcome yet, so it never notifies early. */
const FAILED_SOURCE_SQL = `p.pipeline_version='mime-v1' AND p.state='failed' AND ${LIVE_SOURCE_SQL}
      AND s.raw_sha256 IS NOT NULL AND NOT ${COMPLETE_EXTRACTION_SQL}`;
/** A failed source's job records minus the failed job's `updated_at`; as for mail, only an
 * undecided job of an older configuration is routed again. */
const STALE_FAILED_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=s.raw_sha256 OR j.extraction_updated_at!=-p.updated_at OR (j.revision<? AND j.state IN ('waiting','held'))`;
/** The `manifest_key` of an SMS's rows: an SMS has no MIME manifest. */
const SMS_MANIFEST = "sms-v1";
/** Every R2 key of an SMS original starts with this (`src/sms/sms-ingest.ts`). */
const SMS_PREFIX = "sms/";
/** An SMS without a current job: none, one for other bytes, or an undecided job of an older
 * configuration. */
const STALE_SMS_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=m.raw_sha256 OR (j.revision<? AND j.state IN ('waiting','held'))`;
/** The most text an owner granted `text` receives, for mail and SMS alike. */
const GRANTED_TEXT_BYTES = 16 * 1024;
/** Largest stored HTML part read for a granted text of mail without a text part, as
 * the classifier reads such mail. */
export const GRANTED_HTML_BYTES = 512 * 1024;
/** No immediate owner round of an SMS starts later than this after its receipt, the
 * same bound as an offer at ingress (ADR 0012). */
const SMS_OWNER_WINDOW = 20_000;
/** Every pass looks for SMS of the last day without a current job; the hourly full pass
 * looks across all of them, as it does for mail. */
const SMS_RECENT_MS = 24 * 60 * 60 * 1000;
/** The `manifest_key` of an owner row built at ingress (ADR 0012): there is no MIME
 * manifest yet. Its `extraction_updated_at` is 0. */
const INGRESS_MANIFEST = "ingress-owner-v1";
/** Delays before the second to fifth offer of an owner after a guaranteed no-effect
 * answer such as Kogane's `retryable_error` while its code request is in flight. The
 * second to fourth offers go out within 7 seconds, inside the owner's sixty-second code
 * window. The last one waits a minute, past that window, so an owner that stays busy
 * answers it with a durable decline rather than exhausting its retries and logging an
 * owner error before ordinary routing proceeds. */
const OWNER_RETRY_DELAYS = [1000, 2000, 4000, 60_000] as const;
function ownerRetryDelay(attempts: number) {
  return OWNER_RETRY_DELAYS[Math.min(Math.max(attempts, 1), OWNER_RETRY_DELAYS.length) - 1]!;
}
/** The one classification of a failure notification. */
const FAILURE_RESOLUTION: RoutingFallback = {
  outcome: "notify",
  category: null,
  urgent: false,
  evidenceCode: "extraction_failed",
};
/** An exclusive owner lane not settled this long after receipt times out and falls through
 * to ordinary routing (ADR 0014 amendment). */
const OWNER_SETTLE_MS = 15 * 60_000;
/** Emits a structured Workers Logs / Workers Issues error for an exclusive owner failure
 * without altering the mail's routing outcome or logging mail content / tokens. */
function logPluginError(fields: {
  rawKey: string;
  pluginId: string;
  failureCode: string;
  state: string;
  attempts?: number;
}) {
  console.error(
    JSON.stringify({
      event: "plugin_error",
      mode: "exclusive",
      ingestId: fields.rawKey.split("/")[2] ?? "",
      pluginId: fields.pluginId,
      failureCode: fields.failureCode,
      state: fields.state,
      ...(fields.attempts === undefined ? {} : { attempts: fields.attempts }),
    }),
  );
}
/** An outbox row granted `signIn` keeps its codes, links and text at most this long
 * after it was created; then it is never sent again (ADR 0014 decision 9). */
const SIGN_IN_KEEP_MS = 15 * 60_000;
/** The failure code of an owner lane declined without an offer: the owner is granted
 * `signIn` and the source has no fresh code or link, nor a subject that names a code. */
const NO_SIGN_IN = "no_sign_in";
/** The failure code of an owner lane that ended without a send because a granted field
 * could not be built for its source. */
const INPUT_UNAVAILABLE_CODE = "input_unavailable";
const INPUT_UNAVAILABLE = Symbol("input unavailable");
/** The outbox row was built for an owner granted `signIn`. Its grant never changes. */
const SIGN_IN_ROW_SQL = `EXISTS(SELECT 1 FROM json_each(grant_fields_json) WHERE value='signIn')`;
/** The frozen payload without its codes, links and text. The request hash stays, so a
 * receipt lookup still works; the body is never sent again. */
const SCRUBBED_PAYLOAD_SQL = `json_remove(payload_json,'$.input.signIn','$.input.text')`;
function grantsSignIn(row: Pick<Outbox, "grant_fields_json">) {
  return (JSON.parse(row.grant_fields_json) as string[]).includes("signIn");
}
const LEASE = 180_000;
/** The job lease of one owner offer at ingress: above the claim's 30-second outbox lease
 * and the five-second adapter bound, below Cron's. */
const INGRESS_LEASE = 45_000;
const MAX_ATTEMPTS = 5;
const MAX_RECONCILIATIONS = 5;
/** Whether copies of the same message are looked at before this source notifies: an SMS
 * has none, and a failure notification says nothing about the message. */
const hasCopies = (item: RoutingDispatchSource) =>
  item.basis !== "sms" && item.manifestKey !== FAILED_MANIFEST;
/** A generic webhook row that has been sent at least once stays with the
 * destination generation that received it (ADR 0003): its receiver holds the
 * `webhook-id` deduplication state, a new destination would not. */
const ATTEMPTED_WEBHOOK = "attempts>0 AND json_extract(adapter_json,'$.kind')='webhook'";
function webhookRetryDelay(attempts: number) {
  return Math.min(3_600_000, 60_000 * 4 ** Math.max(0, attempts - 1));
}
const reasonPattern = /^[a-z][a-z0-9_]{0,63}$/;
const fieldText = v.pipe(v.string(), v.maxLength(4096));
// postal-mime keeps a group (`To: undisclosed-recipients:;`) as {name, group} without an
// address. The extraction bounds the whole metadata to 32 KiB, and recipients are cut to
// what the router's field bound holds instead of rejecting the source.
const mailbox = v.object({
  address: v.optional(v.string()),
  group: v.optional(v.array(v.object({ address: v.optional(v.string()) }))),
});
const metadataSchema = v.object({
  subject: v.nullable(fieldText),
  from: v.nullable(mailbox),
  to: v.array(mailbox),
});
/** Addresses in order, with a group's members in its place. */
export function addressList(entries: readonly v.InferOutput<typeof mailbox>[]): string[] {
  return entries.flatMap((entry) =>
    entry.address !== undefined
      ? [entry.address]
      : (entry.group ?? []).flatMap((member) =>
          member.address === undefined ? [] : [member.address],
        ),
  );
}
const encoder = new TextEncoder();
/** The first recipients whose comma-joined list fits the router's field bound; an
 * address over the bound on its own is left out. */
export function boundedRecipients(addresses: readonly string[]): string {
  const kept: string[] = [];
  let bytes = 0;
  for (const address of addresses) {
    const size = encoder.encode(address).byteLength;
    if (size > ROUTING_LIMITS.fieldBytes) continue;
    const next = bytes + size + (kept.length ? 1 : 0);
    if (next > ROUTING_LIMITS.fieldBytes) break;
    kept.push(address);
    bytes = next;
  }
  return kept.join(",");
}
export function boundedAddress(address: string | undefined): string {
  return address !== undefined && encoder.encode(address).byteLength <= ROUTING_LIMITS.fieldBytes
    ? address
    : "";
}
const fallbackSchema = v.strictObject({
  outcome: v.picklist(["notify", "leave", "ignore", "unknown"]),
  category: v.nullable(routingCategorySchema),
  urgent: v.boolean(),
  evidenceCode: v.pipe(v.string(), v.regex(reasonPattern)),
  senderNote: v.optional(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/))),
  spam: v.optional(v.literal(true)),
});
const gateSchema = v.strictObject({
  outcome: v.picklist(["allow", "ignore", "hold"]),
  evidenceCode: v.pipe(v.string(), v.regex(reasonPattern)),
});

export function transportFor(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime,
): OfferTransport {
  if (runtime.transport) return runtime.transport;
  let auth: Record<string, string> = {};
  try {
    const json = env.ROUTING_DISPATCH_AUTH ?? "{}";
    if (json.length <= 64 * 1024)
      auth = v.parse(v.record(v.string(), v.string()), JSON.parse(json) as unknown);
  } catch {
    /* Missing or malformed credentials fail closed. */
  }
  const rpcServices: Record<string, RoutingOfferService> = {};
  const rpcIdentities: Record<string, string> = {};
  const rpc = rpcService(env.ROUTING_DISPATCH_RPC, env.ROUTING_DISPATCH_RPC_TOKEN);
  if (rpc) rpcServices["default"] = rpc;
  if (env.ROUTING_DISPATCH_RPC_IDENTITY)
    rpcIdentities["default"] = env.ROUTING_DISPATCH_RPC_IDENTITY;
  for (const owner of routingRpcOwnerBindings(env)) {
    if (owner.ref === "default") continue;
    rpcIdentities[owner.ref] = owner.identity;
    const service = rpcService(owner.binding, owner.tokens);
    if (service) rpcServices[owner.ref] = service;
  }
  return {
    auth,
    rpcServices,
    rpcIdentities,
    webhookServices: env.TAYORI ? { [TAYORI_ORIGIN]: env.TAYORI } : {},
  };
}
/** Native external Worker bindings cannot infer the remote entrypoint type.
 * Read dynamic RPC methods without claiming that a Fetcher implements them. The build
 * declares a token binding with every RPC binding; without one, calls carry no token. */
function rpcService(binding: unknown, tokens: unknown): RoutingOfferService | undefined {
  if ((typeof binding !== "object" && typeof binding !== "function") || binding === null)
    return undefined;
  try {
    const offer: unknown = Reflect.get(binding, "offer");
    const receipt: unknown = Reflect.get(binding, "receipt");
    if (typeof offer === "function" && typeof receipt === "function")
      return {
        ...(tokens ? { token: () => (tokens as OidcTokenBinding).getToken() } : {}),
        async offer(request, token) {
          const result: unknown = Reflect.apply(offer, binding, [request, token]);
          return await result;
        },
        async receipt(request, token) {
          const result: unknown = Reflect.apply(receipt, binding, [request, token]);
          return await result;
        },
      };
  } catch {
    /* An unavailable optional capability fails closed in the offer protocol. */
  }
  return undefined;
}
function snapshotRuntime(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime,
): RoutingDispatchRuntime {
  const transport = transportFor(env, runtime);
  return {
    ...runtime,
    transport: {
      ...transport,
      auth: Object.freeze({ ...transport.auth }),
      ...(transport.rpcServices
        ? { rpcServices: Object.freeze({ ...transport.rpcServices }) }
        : {}),
      ...(transport.rpcIdentities
        ? { rpcIdentities: Object.freeze({ ...transport.rpcIdentities }) }
        : {}),
      ...(transport.webhookServices
        ? { webhookServices: Object.freeze({ ...transport.webhookServices }) }
        : {}),
    },
  };
}
export function ready(adapter: NotificationAdapter, transport: OfferTransport) {
  if (adapter.kind === "rpc") return !!mappedEntry(transport.rpcServices, adapter.serviceRef);
  return validSigningSecret(mappedEntry(transport.auth, adapter.authRef));
}
async function credentialIdentity(
  adapter: NotificationAdapter,
  transport: OfferTransport,
): Promise<string | null> {
  if (adapter.kind === "rpc") {
    const identity = mappedEntry(transport.rpcIdentities, adapter.serviceRef);
    return identity
      ? dispatchDigest(JSON.stringify(["fumi-routing-rpc-identity-v1", identity]))
      : null;
  }
  const secret = mappedEntry(transport.auth, adapter.authRef);
  return secret ? dispatchDigest(JSON.stringify(["fumi-routing-credential-v1", secret])) : null;
}
async function bindDestinationIdentity(config: DispatchConfiguration, transport: OfferTransport) {
  const destination = config.artifact.destination;
  if (
    destination &&
    (destination.adapter.kind !== "rpc" ||
      mappedEntry(transport.rpcIdentities, destination.adapter.serviceRef))
  )
    config.destinationSha256 = await dispatchDigest(
      JSON.stringify([
        config.destinationSha256,
        await credentialIdentity(destination.adapter, transport),
      ]),
    );
}
async function boundedCallback<T>(pending: Promise<T>, deadlineMs = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Routing callback deadline")), deadlineMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
export async function routingOperationId(rawKey: string, lane: string): Promise<string> {
  return dispatchDigest(JSON.stringify(["fumi-routing-v1", rawKey, lane]));
}

interface FailedSourceRow {
  raw_key: string;
  raw_sha256: string;
  updated_at: number;
  received_at: string | null;
  receipt_snapshot: string | null;
  external_id: string;
}
interface ReceiptRow {
  raw_key: string;
  raw_sha256: string;
  received_at: string | null;
  receipt_snapshot: string | null;
}
/** The receipt only when it is tied to these exact original bytes. */
function trustedReceipt(row: ReceiptRow) {
  if (!row.receipt_snapshot || row.receipt_snapshot.length > 16 * 1024) return null;
  let receipt;
  try {
    receipt = parseReceipt(JSON.parse(row.receipt_snapshot) as unknown);
  } catch {
    return null;
  }
  return receipt?.archive.status === "stored" &&
    receipt.archive.key === row.raw_key &&
    receipt.archive.sha256 === row.raw_sha256 &&
    receipt.receivedAt === row.received_at
    ? receipt
    : null;
}
/** The SMTP envelope only from a receipt tied to these exact original bytes. */
function trustedEnvelope(row: ReceiptRow): RoutingDispatchSource["envelope"] {
  return trustedReceipt(row)?.envelope ?? null;
}
/**
 * The `recipient` rule input (ADR 0021 decision 1): the envelope recipient, lowercase,
 * from a receipt tied to these bytes. Empty for mail Gmail relayed back, whose envelope
 * recipient is fumi's own address, and when the receipt is not trusted. Also used by
 * `routing_rule_usage`.
 */
export function routingRecipient(row: ReceiptRow): string {
  const receipt = trustedReceipt(row);
  if (!receipt || ("reason" in receipt.forward && receipt.forward.reason === "gmail_relay"))
    return "";
  return receipt.envelope.to.trim().toLowerCase();
}

/** The metadata the router reads from a complete extraction's stored row; null when the
 * stored metadata is over its bound or invalid. Also used by `routing_rule_usage`. */
export function routingMetadata(row: {
  metadata_json: string;
  attachment_count: number;
}): RoutingMetadata | null {
  if (row.metadata_json.length > 32 * 1024) return null;
  try {
    const parsed = v.parse(metadataSchema, JSON.parse(row.metadata_json) as unknown);
    return {
      subject: parsed.subject ?? "",
      from: boundedAddress(parsed.from?.address),
      to: boundedRecipients(addressList(parsed.to)),
      hasAttachments: row.attachment_count > 0,
    };
  } catch {
    return null;
  }
}

async function source(db: Session, rawKey: string): Promise<RoutingDispatchSource | null> {
  if (rawKey.startsWith(SMS_PREFIX)) return smsSource(db, rawKey);
  const row = await db
    .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at,e.metadata_json,e.attachment_count,
    e.body_json_key,e.body_text_key,e.body_html_key,e.manifest_key,s.received_at,s.receipt_snapshot,s.external_id
    FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
    WHERE e.raw_key=? AND ${DISPATCH_SOURCE_SQL}`)
    .bind(rawKey)
    .first<SourceRow>();
  if (!row) return failedSource(db, rawKey);
  const parsed = routingMetadata(row);
  if (!parsed) return null;
  const metadata = { ...parsed, recipient: routingRecipient(row) };
  return {
    basis: "mime",
    rawKey: row.raw_key,
    messageId: inboundMessageId(row.external_id),
    rawSha256: row.raw_sha256,
    extractionUpdatedAt: row.updated_at,
    receivedAt: row.received_at,
    metadata,
    metadataJson: row.metadata_json,
    bodyJsonKey: row.body_json_key,
    bodyTextKey: row.body_text_key,
    bodyHtmlKey: row.body_html_key,
    manifestKey: row.manifest_key,
    envelope: trustedEnvelope(row),
  };
}

/** A stored SMS. The router sees `from` = the sender as the phone reported it and
 * `to` = the owner's line number (empty when unknown), with no subject or attachments,
 * so mail rules written on addresses and subjects do not match it, and `channel` =
 * `"sms"`. Its envelope, offered to owners granted it, carries the same two values; an
 * SMS whose line is unknown has none and is offered to no owner. */
async function smsSource(db: Session, rawKey: string): Promise<RoutingDispatchSource | null> {
  const row = await db
    .prepare(`SELECT sms_id,raw_key,raw_sha256,sender,line_number,body,received_at
    FROM sms_messages WHERE raw_key=?`)
    .bind(rawKey)
    .first<{
      sms_id: string;
      raw_key: string;
      raw_sha256: string;
      sender: string;
      line_number: string | null;
      body: string;
      received_at: string;
    }>();
  if (!row) return null;
  return {
    basis: "sms",
    rawKey: row.raw_key,
    messageId: row.sms_id,
    rawSha256: row.raw_sha256,
    extractionUpdatedAt: 0,
    receivedAt: row.received_at,
    metadata: {
      subject: "",
      from: boundedAddress(row.sender),
      to: boundedAddress(row.line_number ?? undefined),
      hasAttachments: false,
      channel: "sms",
    },
    metadataJson: "{}",
    bodyJsonKey: "",
    bodyTextKey: null,
    bodyHtmlKey: null,
    manifestKey: SMS_MANIFEST,
    envelope: row.line_number
      ? { from: boundedAddress(row.sender), to: boundedAddress(row.line_number) }
      : null,
    sms: { text: row.body },
  };
}

/** A live source whose MIME processing failed. It carries no message metadata: a
 * failure notification consults no rule, and no lane reads its content. */
async function failedSource(db: Session, rawKey: string): Promise<RoutingDispatchSource | null> {
  const row = await db
    .prepare(`SELECT s.raw_key,s.raw_sha256,p.updated_at,s.received_at,s.receipt_snapshot,s.external_id
    FROM processing_jobs p JOIN archive_sources s ON s.raw_key=p.raw_key
    WHERE p.raw_key=? AND ${FAILED_SOURCE_SQL}`)
    .bind(rawKey)
    .first<FailedSourceRow>();
  if (!row) return null;
  try {
    return {
      basis: "failed",
      rawKey: row.raw_key,
      messageId: inboundMessageId(row.external_id),
      rawSha256: row.raw_sha256,
      extractionUpdatedAt: -row.updated_at,
      receivedAt: row.received_at,
      metadata: { subject: "", from: "", to: "", hasAttachments: false },
      metadataJson: "{}",
      bodyJsonKey: "",
      bodyTextKey: null,
      bodyHtmlKey: null,
      manifestKey: FAILED_MANIFEST,
      envelope: trustedEnvelope(row),
    };
  } catch {
    return null;
  }
}
async function job(db: Session, ...args: JobArguments): Promise<void> {
  // One batch, so the mail is closed only with the decision this lease wrote.
  await db.batch(jobStatements(db, ...args));
}
type JobArguments =
  Parameters<typeof jobStatements> extends [unknown, ...infer Rest] ? Rest : never;

/** The statements `job` writes, for a caller with more to write in the same batch. */
function jobStatements(
  db: Session,
  item: RoutingDispatchSource,
  revision: number,
  state: string,
  reason: string | null,
  now: number,
  token: string,
  // The static rule that decided this outcome, when the outcome is the job's own
  // (ignored or held). A notification's rule is kept on its lane.
  ruleId: string | null = null,
  // The routing outcome (ADR 0017 item 7): by default `unknown` for a held job (no
  // decision yet) and none for any other, such as a job an owner ended.
  outcome: RoutingOutcome | null = state === "held" ? "unknown" : null,
  // The actor that closes the mail with this decision (ADR 0017 item 7): `rule:<id>` for
  // an ignore rule, `owner:<pluginId>` for an owner that handled it, `model` for a
  // classifier ignore a sender note allowed; null leaves its state alone.
  closeAs: string | null = null,
  // The state's note: the sender note that allowed the classifier's ignore.
  closeNote: string | null = null,
  // The spam flag (ADR 0021 decision 4): true or false for a decision, null while there
  // is none (undecided), "keep" to leave the stored flag. By default a decision, an
  // outcome or an owner that handled the mail, is not spam.
  spam: boolean | null | "keep" = (outcome !== null && outcome !== "unknown") ||
  closeAs?.startsWith("owner:") === true
    ? false
    : null,
) {
  const update = db
    .prepare(`UPDATE routing_dispatch_jobs SET source_sha256=?,extraction_updated_at=?,revision=?,state=?,
    failure_code=?,rule_id=?,outcome=?,spam=CASE WHEN ? THEN spam ELSE ? END,next_attempt_at=?,updated_at=?
    WHERE raw_key=? AND lease_token=?`)
    .bind(
      item.rawSha256,
      item.extractionUpdatedAt,
      revision,
      state,
      reason,
      ruleId,
      outcome,
      spam === "keep" ? 1 : 0,
      spam === "keep" || spam === null ? null : spam ? 1 : 0,
      now + 30_000,
      now,
      item.rawKey,
      token,
    );
  return closeAs === null
    ? [update]
    : [update, ...closeStatements(db, item, closeAs, closeNote, now)];
}

/** The principal stored with a state routing writes (`mail_states.principal`). */
export const ROUTING_STATE_PRINCIPAL = "fumi:routing";

/**
 * Writes `done` for a mail routing just decided, as the statements after the job update
 * that must have changed one row (changes()=1). `done` is written only while the mail is
 * `new` and nobody ever decided it (no history, so a decision taken back to `new` stays
 * so), and received at or after the state start time, so it never overrides an agent or
 * the owner, and nothing is written before the start time is set
 * (ADR 0017 items 7 and 18). The change history row follows only when the state did.
 */
function closeStatements(
  db: Session,
  item: RoutingDispatchSource,
  actor: string,
  note: string | null,
  now: number,
) {
  return [
    db
      .prepare(`INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
      SELECT ?1,?2,'done',?3,?4,?5,?6,?7 WHERE changes()=1 AND ?3 IS NOT NULL
        AND ?3>=(SELECT start_at FROM mail_state_start WHERE id=1)
        -- Never after someone took a decision back to new (migration 0055).
        AND NOT EXISTS(SELECT 1 FROM mail_state_changes WHERE raw_key=?1)
      ON CONFLICT(raw_key) DO NOTHING`)
      .bind(
        item.rawKey,
        item.basis === "sms" ? "sms" : "mail",
        item.receivedAt,
        now,
        actor,
        ROUTING_STATE_PRINCIPAL,
        note,
      ),
    db
      .prepare(`INSERT INTO mail_state_changes(raw_key,changed_at,from_state,to_state,actor,principal,note)
      SELECT ?,?,NULL,'done',?,?,? WHERE changes()=1`)
      .bind(item.rawKey, now, actor, ROUTING_STATE_PRINCIPAL, note),
  ];
}

/** Lower revisions, generation rollback, changed bytes under one revision and a
 * destination change without a generation advance cannot replace `row`. */
function staleAgainst(config: DispatchConfiguration, row: Control): boolean {
  const a = config.artifact;
  return (
    a.revision < row.revision ||
    a.generation < row.generation ||
    (a.revision === row.revision && config.configurationSha256 !== row.configuration_sha256) ||
    (a.generation === row.generation && config.destinationSha256 !== row.destination_sha256)
  );
}
/** A newer desired revision revokes what no attempt has claimed and becomes active at
 * once when it keeps the generation, and so the destination: a row still in flight or
 * unknown keeps its operation and holds only its own source. A new generation closes
 * offers and cannot activate until all such outcomes have durable receipt reconciliation. */
async function observe(
  db: Session,
  config: DispatchConfiguration,
): Promise<"active" | "draining" | "paused" | "stale"> {
  const a = config.artifact;
  const [, seeded] = await db.batch<Control>([
    db
      .prepare(`INSERT OR IGNORE INTO routing_dispatch_control(id,revision,generation,configuration_sha256,destination_sha256,accepting)
    VALUES(1,?,?,?,?,?)`)
      .bind(
        a.revision,
        a.generation,
        config.configurationSha256,
        config.destinationSha256,
        a.enabled ? 1 : 0,
      ),
    db.prepare("SELECT * FROM routing_dispatch_control WHERE id=1"),
  ]);
  const current = seeded?.results[0];
  if (!current) throw new Error("Dispatch control unavailable");
  if (!a.enabled) {
    // Fenced on the revision: a pass that loaded an older disabled set must not close a
    // newer one that is enabled.
    await db
      .prepare("UPDATE routing_dispatch_control SET accepting=0 WHERE id=1 AND revision<=?")
      .bind(a.revision)
      .run();
    return "paused";
  }
  if (staleAgainst(config, current)) return "stale";
  if (a.revision > current.revision) {
    // Both control statements carry the same fence: a Worker that lost a race to
    // another activation must not close acceptance on the revision now active.
    const replaceable = "revision<? AND (generation<? OR (generation=? AND destination_sha256=?))";
    const fence = [a.revision, a.generation, a.generation, config.destinationSha256];
    await db.batch([
      db
        .prepare(`UPDATE routing_dispatch_control SET accepting=0 WHERE id=1 AND ${replaceable}`)
        .bind(...fence),
      // An attempted webhook row stays bound to its generation: it is never revoked
      // and rebuilt for another destination. It ends below once a newer generation
      // is active.
      db
        .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code='configuration_revoked',updated_at=?
        WHERE state IN ('ready','retry') AND revision<? AND NOT (${ATTEMPTED_WEBHOOK})`)
        .bind(Date.now(), a.revision),
    ]);
    // The generation fence is part of the statement: another Worker may have
    // activated a different artifact since `current` was read.
    await db
      .prepare(`UPDATE routing_dispatch_control SET revision=?,generation=?,configuration_sha256=?,destination_sha256=?,accepting=?
      WHERE id=1 AND ${replaceable} AND (generation=? OR NOT EXISTS(SELECT 1 FROM routing_dispatch_outbox
        WHERE state IN ('sending','uncertain')))`)
      .bind(
        a.revision,
        a.generation,
        config.configurationSha256,
        config.destinationSha256,
        a.enabled ? 1 : 0,
        ...fence,
        a.generation,
      )
      .run();
  }
  // Checked on every observation, not only on the call that activates a newer
  // generation: a row still `sending` during handoff may reach `retry` later. A row
  // a policy ignore revoked could otherwise never be claimed again and would keep
  // its job waiting forever.
  const [, observed] = await db.batch<Control>([
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state='dead',failure_code='destination_changed',updated_at=?
    WHERE state IN ('ready','retry','revoked') AND ${ATTEMPTED_WEBHOOK}
    AND generation<(SELECT generation FROM routing_dispatch_control WHERE id=1)`)
      .bind(Date.now()),
    db.prepare("SELECT * FROM routing_dispatch_control WHERE id=1"),
  ]);
  const active = observed?.results[0];
  if (active && staleAgainst(config, active)) return "stale";
  if (active?.paused) return "paused";
  return active?.configuration_sha256 === config.configurationSha256 &&
    active.accepting &&
    a.enabled
    ? "active"
    : "draining";
}

/**
 * The observation step of a dispatch pass alone, for a writer of a new rule set (ADR
 * 0020): it moves dispatch to the newest set as a pass would, which waits for rows in
 * flight only when the generation changes, and never clears an operator's drain or pause
 * (the activation route does).
 */
export async function observeRoutingDispatch(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime = {},
): Promise<"active" | "draining" | "paused" | "stale" | "disabled"> {
  const config = await loadDispatchConfiguration(env);
  if (!config) return "disabled";
  await bindDestinationIdentity(config, transportFor(env, snapshotRuntime(env, runtime)));
  const state = await observe(env.MAIL_CATALOG.withSession("first-primary"), config);
  // A disabled set closes acceptance; that is not an operator's pause.
  return config.artifact.enabled ? state : "disabled";
}

export async function drainRoutingDispatch(database: D1Database): Promise<void> {
  await database
    .withSession("first-primary")
    .prepare("UPDATE routing_dispatch_control SET accepting=0,paused=1 WHERE id=1")
    .run();
}
export async function activateRoutingDispatch(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime = {},
): Promise<string> {
  const config = await loadDispatchConfiguration(env);
  if (!config?.artifact.enabled) return "disabled";
  await bindDestinationIdentity(config, transportFor(env, runtime));
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const state = await observe(db, config);
  if (state === "draining" || state === "stale") return state;
  const update = await db
    .prepare(`UPDATE routing_dispatch_control SET accepting=1,paused=0 WHERE id=1 AND configuration_sha256=?
    AND NOT EXISTS(SELECT 1 FROM routing_dispatch_outbox WHERE state IN ('sending','uncertain'))`)
    .bind(config.configurationSha256)
    .run();
  if (update.meta.changes !== 1) return "draining";
  // Sources that arrived while dispatch was inactive have no job row.
  await requestFullScan(db, "routing_dispatch");
  return "active";
}

async function saveReceipt(
  db: Session,
  row: Outbox,
  receipt: OfferReceipt,
  now: number,
  token?: string,
  httpAcceptance = false,
) {
  if (receipt.operationId !== row.operation_id || receipt.requestSha256 !== row.request_sha256)
    throw new Error("Receipt identity mismatch");
  let state: Outbox["state"] =
    receipt.result === "not_found" || receipt.result === "retryable_error"
      ? "retry"
      : receipt.result;
  if (httpAcceptance && state === "handled") state = "accepted";
  if (row.lane === "action" && receipt.result === "not_applicable") state = "rejected";
  if (state === "retry" && row.attempts >= MAX_ATTEMPTS) state = "dead";
  // A row granted `signIn` is not sent again once 15 minutes old (ADR 0014 decision 9).
  const signIn = grantsSignIn(row);
  const expired = signIn && state === "retry" && now >= row.created_at + SIGN_IN_KEEP_MS;
  if (expired) state = "dead";
  // Its codes, links and text leave the frozen payload with a terminal receipt, and with
  // any receipt once it is 15 minutes old.
  const scrub =
    signIn && (!["retry", "uncertain"].includes(state) || now >= row.created_at + SIGN_IN_KEEP_MS);
  const failure = expired
    ? "sign_in_expired"
    : state === "dead"
      ? "retry_exhausted"
      : state === "rejected"
        ? "adapter_rejected"
        : state === "uncertain"
          ? row.failure_code === "owner_settle_timeout"
            ? "owner_settle_timeout"
            : "outcome_uncertain"
          : state === "accepted"
            ? "http_acceptance_only"
            : null;
  const result = await db
    .prepare(`UPDATE routing_dispatch_outbox SET state=?,receipt_json=?,failure_code=?,
    next_attempt_at=?,lease_token=NULL,lease_until=0,updated_at=?,
    payload_json=CASE WHEN ?=1 THEN ${SCRUBBED_PAYLOAD_SQL} ELSE payload_json END
    WHERE operation_id=? AND request_sha256=? ${token ? "AND lease_token=?" : "AND state='uncertain'"}`)
    .bind(
      state,
      JSON.stringify(receipt),
      failure,
      state === "uncertain"
        ? Math.max(row.attempt_expires_at + 1, now + Math.min(3_600_000, 1000 * 2 ** row.attempts))
        : state === "retry" && row.lane !== "action"
          ? now + ownerRetryDelay(row.attempts)
          : now + Math.min(3_600_000, 1000 * 2 ** row.attempts),
      now,
      scrub ? 1 : 0,
      row.operation_id,
      row.request_sha256,
      ...(token ? [token] : []),
    )
    .run();
  if (
    result.meta.changes === 1 &&
    row.lane.startsWith("owner:") &&
    (state === "rejected" ||
      state === "dead" ||
      (state === "uncertain" && row.state !== "uncertain"))
  )
    logPluginError({
      rawKey: row.raw_key,
      pluginId: row.target_id,
      failureCode: failure ?? state,
      state,
      attempts: row.attempts,
    });
  return result.meta.changes === 1;
}

/**
 * Ends the rows granted `signIn` that are 15 minutes old (ADR 0014 decision 9): one that
 * may still be sent ends `dead`, with its codes, links and text removed from the frozen
 * payload, and an `uncertain` one loses them too while its receipt is still looked up by
 * its request hash. A row being sent is left to its attempt, which scrubs it with the
 * receipt. Only `operationId`'s row when given. These are the statements; the caller
 * runs them, alone or in a larger batch.
 */
function signInExpiry(db: Session, now: number, operationId?: string) {
  const one = operationId ?? null;
  return [
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state='dead',failure_code='sign_in_expired',
      payload_json=${SCRUBBED_PAYLOAD_SQL},next_attempt_at=?,updated_at=?
      WHERE state IN ('ready','retry','revoked') AND created_at<=? AND ${SIGN_IN_ROW_SQL}
      AND (? IS NULL OR operation_id=?)
      RETURNING raw_key,lane,target_id,attempts`)
      .bind(now, now, now - SIGN_IN_KEEP_MS, one, one),
    db
      .prepare(`UPDATE routing_dispatch_outbox SET payload_json=${SCRUBBED_PAYLOAD_SQL},updated_at=?
      WHERE state='uncertain' AND created_at<=? AND ${SIGN_IN_ROW_SQL}
      AND (json_type(payload_json,'$.input.signIn') IS NOT NULL OR json_type(payload_json,'$.input.text') IS NOT NULL)
      AND (? IS NULL OR operation_id=?)`)
      .bind(now, now - SIGN_IN_KEEP_MS, one, one),
  ];
}

function logExpiredSignInRows(result: D1Result<unknown> | undefined) {
  const rows = (result?.results ?? []) as {
    raw_key: string;
    lane: string;
    target_id: string;
    attempts: number;
  }[];
  for (const row of rows) {
    if (row.lane.startsWith("owner:"))
      logPluginError({
        rawKey: row.raw_key,
        pluginId: row.target_id,
        failureCode: "sign_in_expired",
        state: "dead",
        attempts: row.attempts,
      });
  }
}

async function expireSignInRows(db: Session, now: number, operationId?: string) {
  const [expired] = await db.batch(signInExpiry(db, now, operationId));
  logExpiredSignInRows(expired);
}

/** Administrative receipt recording requires authenticated operator wiring plus
 * externally verified owner evidence. It is not exposed to mail/model callers. */
export async function recordRoutingDispatchReceipt(
  database: D1Database,
  receipt: OfferReceipt,
): Promise<void> {
  const db = database.withSession("first-primary");
  const row = await db
    .prepare("SELECT * FROM routing_dispatch_outbox WHERE operation_id=? AND state='uncertain'")
    .bind(receipt.operationId)
    .first<Outbox>();
  if (
    !row ||
    !["handled", "not_applicable", "rejected", "not_found", "retryable_error"].includes(
      receipt.result,
    ) ||
    (["not_found", "retryable_error"].includes(receipt.result) &&
      row.attempt_expires_at > Date.now())
  )
    throw new Error("Invalid routing receipt");
  const adapter = v.parse(notificationAdapterSchema, JSON.parse(row.adapter_json) as unknown);
  if (adapter.kind === "webhook" && !["handled", "rejected"].includes(receipt.result))
    throw new Error("Webhook outcome requires verified evidence");
  if (!(await saveReceipt(db, row, receipt, Date.now(), undefined, adapter.kind === "webhook")))
    throw new Error("Routing receipt no longer current");
}

export async function routingDispatchStatus(database: D1Database) {
  const db = database.withSession("first-primary");
  const observed = await db
    .prepare(
      "SELECT revision,generation,accepting,paused,destination_sha256 FROM routing_dispatch_control WHERE id=1",
    )
    .first<{
      revision: number;
      generation: number;
      accepting: number;
      paused: number;
      destination_sha256: string;
    }>();
  const mode = !observed
    ? "unobserved"
    : observed.destination_sha256 === (await dispatchDigest("null"))
      ? "owner_only"
      : "configured_destination";
  const control = observed
    ? {
        revision: observed.revision,
        generation: observed.generation,
        accepting: observed.accepting,
        paused: observed.paused,
      }
    : null;
  const counts = await db
    .prepare("SELECT state,COUNT(*) AS count FROM routing_dispatch_outbox GROUP BY state")
    .all<{ state: string; count: number }>();
  const held = await db
    .prepare(`SELECT operation_id,request_sha256,lane,generation,state,failure_code FROM routing_dispatch_outbox
    WHERE state IN ('dead','rejected','uncertain') ORDER BY updated_at,operation_id LIMIT 20`)
    .all();
  const heldJobs = await db
    .prepare(`SELECT raw_key,state,failure_code,revision FROM routing_dispatch_jobs
    WHERE state IN ('held','dead') ORDER BY updated_at,raw_key LIMIT 20`)
    .all();
  const jobCounts = await db
    .prepare(
      "SELECT state,failure_code,COUNT(*) AS count FROM routing_dispatch_jobs GROUP BY state,failure_code",
    )
    .all();
  return {
    mode,
    control,
    counts: counts.results,
    held: held.results,
    heldJobs: heldJobs.results,
    jobCounts: jobCounts.results,
  };
}

export async function reconcileRoutingDispatch(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime = {},
  rawKey?: string,
) {
  runtime = snapshotRuntime(env, runtime);
  const now = runtime.now?.() ?? Date.now();
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const transport = transportFor(env, runtime);
  // One batch, one round trip: D1 runs the statements in order, in one transaction.
  const sweep = await db.batch<Outbox>([
    // A signed webhook resend reuses its `webhook-id`, so an interrupted attempt is
    // retried rather than held for manual reconciliation.
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state=CASE WHEN attempts>=? THEN 'dead' ELSE 'retry' END,
    failure_code=CASE WHEN attempts>=? THEN 'retry_exhausted' ELSE 'interrupted_attempt' END,
    lease_token=NULL,lease_until=0,next_attempt_at=?,updated_at=? WHERE state='sending' AND lease_until<=?
    AND json_extract(adapter_json,'$.kind')='webhook' AND (? IS NULL OR raw_key=?)`)
      .bind(MAX_ATTEMPTS, MAX_ATTEMPTS, now, now, now, rawKey ?? null, rawKey ?? null),
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state='uncertain',failure_code='interrupted_attempt',lease_token=NULL,
    lease_until=0 WHERE operation_id IN (SELECT operation_id FROM routing_dispatch_outbox
      WHERE state='sending' AND lease_until<=? AND (? IS NULL OR raw_key=?) ORDER BY lease_until,operation_id LIMIT ?)
    RETURNING raw_key,lane,target_id,attempts`)
      .bind(now, rawKey ?? null, rawKey ?? null, LIMIT),
    // After the interrupted attempts above became `uncertain`, so they are scrubbed now.
    ...signInExpiry(db, now),
    db
      .prepare(`SELECT * FROM routing_dispatch_outbox WHERE state='uncertain' AND lease_until<=?
    AND next_attempt_at<=? AND attempt_expires_at<=? AND reconciliation_attempts<? AND (? IS NULL OR raw_key=?)
    ORDER BY next_attempt_at,operation_id LIMIT ?`)
      .bind(now, now, now, MAX_RECONCILIATIONS, rawKey ?? null, rawKey ?? null, LIMIT),
  ]);
  for (const row of (sweep[1]?.results ?? []) as {
    raw_key: string;
    lane: string;
    target_id: string;
    attempts: number;
  }[]) {
    if (row.lane.startsWith("owner:"))
      logPluginError({
        rawKey: row.raw_key,
        pluginId: row.target_id,
        failureCode: "interrupted_attempt",
        state: "uncertain",
        attempts: row.attempts,
      });
  }
  logExpiredSignInRows(sweep[2]);
  const rows = sweep.at(-1);
  if (!rows) throw new Error("Dispatch reconciliation unavailable");
  let checked = 0;
  for (const row of rows.results) {
    const adapter = v.parse(notificationAdapterSchema, JSON.parse(row.adapter_json) as unknown);
    if (adapter.kind === "webhook") {
      // oxlint-disable-next-line no-await-in-loop -- Generic providers have no status contract and require verified manual reconciliation.
      await db
        .prepare(
          "UPDATE routing_dispatch_outbox SET failure_code='manual_reconciliation_required',next_attempt_at=? WHERE operation_id=? AND state='uncertain'",
        )
        .bind(Number.MAX_SAFE_INTEGER, row.operation_id)
        .run();
      continue;
    }
    if (!ready(adapter, transport)) continue;
    // The old operation must be queried using its original account credential,
    // never a new token repurposed under the same reference.
    // oxlint-disable-next-line no-await-in-loop -- At most three local credential fingerprints per reconciliation.
    if ((await credentialIdentity(adapter, transport)) !== row.credential_sha256) {
      // oxlint-disable-next-line no-await-in-loop -- Fail closed without sending even an identity/hash status request.
      await db
        .prepare(
          `UPDATE routing_dispatch_outbox
          SET failure_code=CASE WHEN failure_code='owner_settle_timeout' THEN 'owner_settle_timeout' ELSE 'credentials_changed' END,
              next_attempt_at=?
          WHERE operation_id=? AND state='uncertain'`,
        )
        .bind(now + 60_000, row.operation_id)
        .run();
      continue;
    }
    const token = crypto.randomUUID();
    // oxlint-disable-next-line no-await-in-loop -- Sequential leases cap reconciliation fan-out.
    const lease = await db
      .prepare(`UPDATE routing_dispatch_outbox SET lease_token=?,lease_until=?,reconciliation_attempts=reconciliation_attempts+1
      WHERE operation_id=? AND state='uncertain' AND lease_until<=?`)
      .bind(token, now + 30_000, row.operation_id, now)
      .run();
    if (lease.meta.changes !== 1) continue;
    checked++;
    // Status carries only stable operation identity and request hash, never new mail fields.
    // oxlint-disable-next-line no-await-in-loop -- One authenticated, bounded status call per lease.
    const receipt = await exchangeOffer(
      adapter,
      transport,
      row.operation_id,
      row.request_sha256,
      "",
      true,
    );
    // oxlint-disable-next-line no-await-in-loop -- Persist each result before advancing the bounded batch.
    await saveReceipt(db, row, receipt, now, token);
    if (receipt.result === "uncertain") {
      const exhausted = row.reconciliation_attempts + 1 >= MAX_RECONCILIATIONS;
      // oxlint-disable-next-line no-await-in-loop -- Exhausted ambiguity stops subsequent exclusive offers while allowing ordinary routing.
      const recorded = await db
        .prepare(
          `UPDATE routing_dispatch_outbox
          SET failure_code=CASE WHEN ?=1 THEN 'reconciliation_exhausted'
            WHEN failure_code='owner_settle_timeout' THEN 'owner_settle_timeout'
            ELSE 'outcome_uncertain' END,
              next_attempt_at=?
          WHERE operation_id=? AND state='uncertain'`,
        )
        .bind(
          exhausted ? 1 : 0,
          exhausted ? Number.MAX_SAFE_INTEGER : now + 60_000,
          row.operation_id,
        )
        .run();
      if (exhausted && recorded.meta.changes === 1 && row.lane.startsWith("owner:"))
        logPluginError({
          rawKey: row.raw_key,
          pluginId: row.target_id,
          failureCode: "reconciliation_exhausted",
          state: "uncertain",
          attempts: row.attempts,
        });
    }
  }
  return { checked };
}

/** A granted text that this extraction cannot supply, whatever later passes do: neither
 * a text part within 16 KiB nor an HTML part whose text fits (see {@link grantedMailText}),
 * or a stored part or manifest that is missing or does not match. A
 * failed R2 read, a timeout or a missing envelope throws an ordinary error instead and
 * is retried. */
export class GrantUnavailableError extends Error {}

/** A stored derivative read for a granted text: bytes that are not UTF-8 do not change
 * on a later read, so they are a {@link GrantUnavailableError}; a deadline, a stall or an
 * R2 error is retried. */
async function readGrantedBytes(body: ReadableStream<Uint8Array>, limit: number) {
  try {
    return await readDispatchBytes(body, limit, 5000);
  } catch (error) {
    if (error instanceof DispatchDecodeError)
      throw new GrantUnavailableError("Granted text unavailable");
    throw error;
  }
}

/** The granted input of an owner or notification offer, or `null` when an owner
 * granted `signIn` must not be offered the source: it has no code, no sign-in link and
 * no subject that names a code (ADR 0014 decision 8 and its amendment of 2026-12-30).
 * Throws {@link GrantUnavailableError} when a granted field cannot be built for this
 * source. */
export async function projectedInput(
  env: RoutingDispatchEnvironment,
  item: RoutingDispatchSource,
  fields: readonly OfferField[],
): Promise<Record<string, unknown> | null> {
  const input: Record<string, unknown> = {};
  for (const field of fields) {
    if (field === "envelope") {
      // The receipt can still arrive after the raw object, so this is retried.
      if (!item.envelope || !item.receivedAt) throw new Error("Trusted envelope unavailable");
      input[field] = { ...item.envelope, receivedAt: item.receivedAt };
    } else if (field === "channel") input[field] = item.metadata.channel ?? "mail";
    else if (field !== "text" && field !== "signIn" && field !== "authenticatedDomain")
      input[field] = item.metadata[field];
  }
  if (fields.includes("signIn") || fields.includes("authenticatedDomain")) {
    const material = signInSource(env, item);
    const granted = {
      signIn: fields.includes("signIn"),
      authenticatedDomain: fields.includes("authenticatedDomain"),
    };
    const signIn = material
      ? await signInFields(material, granted)
      : granted.signIn
        ? null
        : { authenticatedDomain: null };
    if (!signIn) return null;
    Object.assign(input, signIn);
  }
  if (fields.includes("text") && item.basis === "sms") {
    // Bounded like a mail text part; the ingest endpoint takes at most 16 KiB anyway.
    const text = item.sms?.text;
    if (typeof text !== "string" || encoder.encode(text).byteLength > GRANTED_TEXT_BYTES)
      throw new GrantUnavailableError("Granted text unavailable");
    input["text"] = text;
  } else if (fields.includes("text") && item.basis === "ingress") {
    // Decoded from the original bytes whose SHA-256 the source fence checks; bounded to
    // the 16 KiB a granted text may have.
    if (typeof item.ingressText !== "string")
      throw new GrantUnavailableError("Granted text unavailable");
    input["text"] = item.ingressText;
  } else if (fields.includes("text")) {
    input["text"] = await grantedMailText(env, item);
  }
  return input;
}

/** The granted `text` of mail whose only body is HTML: the text a reader sees, within
 * the bound of a granted text. Throws {@link GrantUnavailableError} when it is longer
 * or cannot be converted. */
export function grantedHtmlText(html: string): string {
  let text: string;
  try {
    text = htmlToText(html);
  } catch {
    throw new GrantUnavailableError("Granted text unavailable");
  }
  if (encoder.encode(text).byteLength > GRANTED_TEXT_BYTES)
    throw new GrantUnavailableError("Granted text unavailable");
  return text;
}

/** The granted `text` of an extracted mail: its text part, or for mail without one the
 * text a reader of its HTML part sees ({@link htmlToText}, as the classifier reads such
 * mail). Either is read only as the extraction's manifest describes it. Throws
 * {@link GrantUnavailableError} when it cannot be built: no part, a part or derived text
 * over its bound, or a manifest or part that does not match. */
async function grantedMailText(env: RoutingDispatchEnvironment, item: RoutingDispatchSource) {
  const part = item.bodyTextKey
    ? ({ kind: "text", key: item.bodyTextKey, limit: GRANTED_TEXT_BYTES } as const)
    : item.bodyHtmlKey
      ? ({ kind: "html", key: item.bodyHtmlKey, limit: GRANTED_HTML_BYTES } as const)
      : null;
  if (!part) throw new GrantUnavailableError("Granted text unavailable");
  const manifestObject = await env.MAIL_ARCHIVE.get(item.manifestKey);
  if (!manifestObject || manifestObject.size > 128 * 1024) {
    if (manifestObject)
      await Promise.race([manifestObject.body.cancel().catch(() => undefined), Promise.resolve()]);
    throw new GrantUnavailableError("Granted text unavailable");
  }
  const reference = v.object({
    key: v.literal(part.key),
    sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
    size: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(part.limit)),
  });
  const referenceSchema = v.object({
    rawSha256: v.literal(item.rawSha256),
    // The HTML part is read only when the manifest records no text part.
    body:
      part.kind === "text"
        ? v.object({ text: reference })
        : v.object({ text: v.null(), html: reference }),
  });
  const manifestText = await readGrantedBytes(manifestObject.body, 128 * 1024);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestText) as unknown;
  } catch {
    throw new GrantUnavailableError("Granted text unavailable");
  }
  const parsed = v.safeParse(referenceSchema, parsedJson);
  // No part within its bound, or a manifest that does not describe this source.
  if (!parsed.success) throw new GrantUnavailableError("Granted text unavailable");
  const body = parsed.output.body;
  const expected = part.kind === "html" && "html" in body ? body.html : body.text;
  if (!expected) throw new GrantUnavailableError("Granted text unavailable");
  const object = await env.MAIL_ARCHIVE.get(part.key);
  if (!object || object.size !== expected.size) {
    if (object)
      await Promise.race([object.body.cancel().catch(() => undefined), Promise.resolve()]);
    throw new GrantUnavailableError("Granted text unavailable");
  }
  const value = await readGrantedBytes(object.body, part.limit);
  if ((await dispatchDigest(value)) !== expected.sha256)
    throw new GrantUnavailableError("Granted text unavailable");
  if (part.kind === "text") return value;
  return grantedHtmlText(value);
}

/** What the `signIn` and `authenticatedDomain` fields read: the stored text and HTML
 * parts and the original of a complete extraction, the parts and bytes decoded at
 * ingress, or an SMS's text. A failed source has none. */
function signInSource(
  env: RoutingDispatchEnvironment,
  item: RoutingDispatchSource,
): SignInSource | null {
  if (item.basis === "sms") {
    const text = item.sms?.text ?? null;
    return {
      channel: "sms",
      subject: "",
      body: async () => (text === null ? null : { text, html: null, complete: true }),
      original: async () => null,
    };
  }
  if (item.basis === "ingress") {
    const mail = item.ingressMail;
    if (!mail) return null;
    return {
      channel: "mail",
      subject: item.metadata.subject,
      // Decoded whole from at most 256 KiB of original bytes.
      body: async () => ({ text: mail.text, html: mail.html, complete: true }),
      original: async () => mail.raw,
    };
  }
  if (item.basis !== "mime") return null;
  return {
    channel: "mail",
    subject: item.metadata.subject,
    body: async () => {
      const [text, html] = await Promise.all([
        readSignInPart(env.MAIL_ARCHIVE, item.bodyTextKey),
        readSignInPart(env.MAIL_ARCHIVE, item.bodyHtmlKey),
      ]);
      if (text === undefined || html === undefined) return null;
      return {
        text: text?.value ?? null,
        html: html?.value ?? null,
        complete: (text?.whole ?? true) && (html?.whole ?? true),
      };
    },
    // Only the original whose SHA-256 the source fence checks is read.
    original: () => routedOriginal(env.MAIL_ARCHIVE, item.rawKey, item.rawSha256),
  };
}

async function currentFence(
  db: Session,
  config: DispatchConfiguration,
  token: string,
  item: RoutingDispatchSource,
) {
  // A stored rule set is never changed, so it is still current while no newer one exists,
  // which the statement below checks (ADR 0020).
  const fence = sourceFence(item);
  return !!(await db
    .prepare(`SELECT 1 FROM routing_dispatch_control c JOIN routing_dispatch_jobs j ON j.raw_key=?
    WHERE ${fence.sql} AND c.id=1 AND c.accepting=1 AND c.paused=0
    AND c.configuration_sha256=? AND j.lease_token=? AND j.lease_until>?
    AND (SELECT max(id) FROM routing_rule_sets)=?`)
    .bind(
      item.rawKey,
      ...fence.binds,
      config.configurationSha256,
      token,
      Date.now(),
      config.stored.id,
    )
    .first());
}

/** The condition, for job `j`, that the source routed is still the current one. A
 * complete extraction must still be the one read; a failure must still be the failed
 * job read, with no complete extraction since; a frozen failure notification and an owner
 * offer built at ingress need only the same original bytes; an SMS row must still hold the
 * same original bytes. */
function sourceFence(item: RoutingDispatchSource): { sql: string; binds: (string | number)[] } {
  if (item.basis === "sms")
    return {
      sql: `EXISTS(SELECT 1 FROM sms_messages m WHERE m.raw_key=j.raw_key AND m.raw_sha256=?)`,
      binds: [item.rawSha256],
    };
  const live = `s.raw_key=j.raw_key AND ${LIVE_SOURCE_SQL} AND s.raw_sha256=?`;
  if (item.basis === "mime")
    return {
      sql: `EXISTS(SELECT 1 FROM archive_sources s WHERE ${live} AND EXISTS(SELECT 1 FROM mail_extractions e WHERE e.raw_key=s.raw_key
        AND e.extractor_version='mime-v1' AND e.status='complete' AND e.raw_sha256=s.raw_sha256
        AND e.updated_at=? AND e.manifest_key=?))`,
      binds: [item.rawSha256, item.extractionUpdatedAt, item.manifestKey],
    };
  if (item.basis === "failed")
    return {
      sql: `EXISTS(SELECT 1 FROM archive_sources s WHERE ${live} AND EXISTS(SELECT 1 FROM processing_jobs p WHERE p.raw_key=s.raw_key
        AND p.pipeline_version='mime-v1' AND p.state='failed' AND p.updated_at=?)
        AND NOT ${COMPLETE_EXTRACTION_SQL})`,
      binds: [item.rawSha256, -item.extractionUpdatedAt],
    };
  return { sql: `EXISTS(SELECT 1 FROM archive_sources s WHERE ${live})`, binds: [item.rawSha256] };
}

/** Records an unattempted owner lane as `dead` with a fixed failure code
 * (`input_unavailable` or `owner_unavailable_timeout`) and no payload under the current
 * lease fence, logging a structured error once when the transition commits. `held` when a
 * concurrent worker wrote the lane first or this pass no longer holds the source. */
async function recordOwnerDead(
  db: Session,
  config: DispatchConfiguration,
  globalToken: string,
  item: RoutingDispatchSource,
  lane: string,
  operationId: string,
  targetId: string,
  adapter: NotificationAdapter,
  fields: OfferField[],
  failureCode: string,
  now: number,
): Promise<"dead" | "held"> {
  const fence = sourceFence(item);
  // Written only under this pass's source lease, configuration and source, as a claim is:
  // a worker whose lease expired or whose configuration was replaced writes nothing. One
  // batch, one round trip.
  const [updated, inserted, recordedRows] = await db.batch<{
    state: string;
    failure_code: string | null;
  }>([
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state='dead',failure_code=?,
    payload_json=${SCRUBBED_PAYLOAD_SQL},updated_at=?
    WHERE operation_id=? AND attempts=0 AND state IN ('ready','revoked')
    AND EXISTS(SELECT 1 FROM routing_dispatch_control c JOIN routing_dispatch_jobs j ON j.raw_key=?
      WHERE ${fence.sql} AND c.id=1 AND c.accepting=1 AND c.paused=0 AND j.lease_token=? AND c.configuration_sha256=? AND j.lease_until>?)`)
      .bind(
        failureCode,
        now,
        operationId,
        item.rawKey,
        ...fence.binds,
        globalToken,
        config.configurationSha256,
        Date.now(),
      ),
    db
      .prepare(`INSERT OR IGNORE INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
    extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,request_sha256,grant_fields_json,
    state,failure_code,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,?,?,NULL,'{}','',?,'dead',?,?,?
    WHERE EXISTS(SELECT 1 FROM routing_dispatch_control c JOIN routing_dispatch_jobs j ON j.raw_key=?
      WHERE ${fence.sql} AND c.id=1 AND c.accepting=1 AND c.paused=0 AND j.lease_token=? AND c.configuration_sha256=? AND j.lease_until>?)`)
      .bind(
        operationId,
        item.rawKey,
        lane,
        config.artifact.revision,
        config.artifact.generation,
        item.rawSha256,
        item.extractionUpdatedAt,
        item.manifestKey,
        targetId,
        JSON.stringify(adapter),
        JSON.stringify(fields),
        failureCode,
        now,
        now,
        item.rawKey,
        ...fence.binds,
        globalToken,
        config.configurationSha256,
        Date.now(),
      ),
    db
      .prepare("SELECT state,failure_code FROM routing_dispatch_outbox WHERE operation_id=?")
      .bind(operationId),
  ]);
  if (
    ((updated?.meta.changes ?? 0) > 0 || (inserted?.meta.changes ?? 0) > 0) &&
    lane.startsWith("owner:")
  )
    logPluginError({
      rawKey: item.rawKey,
      pluginId: targetId,
      failureCode,
      state: "dead",
      attempts: 0,
    });
  const recorded = recordedRows?.results[0];
  return recorded?.state === "dead" && recorded.failure_code === failureCode ? "dead" : "held";
}

const outboxRow = (db: Session, operationId: string) =>
  db.prepare("SELECT * FROM routing_dispatch_outbox WHERE operation_id=?").bind(operationId);

async function attempt(
  env: RoutingDispatchEnvironment,
  db: Session,
  config: DispatchConfiguration,
  globalToken: string,
  item: RoutingDispatchSource,
  lane: string,
  targetId: string,
  adapter: NotificationAdapter,
  fields: OfferField[],
  payloadExtra: Record<string, unknown>,
  runtime: RoutingDispatchRuntime,
  budget: { remaining: number },
  resolution?: RoutingFallback,
  /** A failure notification (ADR 0007) is sent without the notification gate. */
  gated = true,
  /** The static rule that decided this notification; kept with the payload it built. */
  ruleId: string | null = null,
  /** The lane's row, when the caller read it (null for none) under the lease `globalToken`. */
  known?: Outbox | null,
): Promise<Outbox["state"] | "held" | { state: "ignored"; evidenceCode: string }> {
  const operationId = await routingOperationId(item.rawKey, lane);
  let row = known === undefined ? await outboxRow(db, operationId).first<Outbox>() : known;
  // Settled for good. This includes a `signIn` decline that never left fumi (failure code
  // `no_sign_in`): unlike an unsent offer it is not rebuilt, so a later pass cannot offer
  // the source to this owner after a lower one.
  if (row && ["handled", "accepted", "not_applicable", "rejected", "dead"].includes(row.state))
    return row.state;
  if (row?.state === "uncertain" || row?.state === "sending") return row.state;
  // An owner offer built at ingress (ADR 0012) that has left fumi keeps its frozen body
  // and identity: a later pass retries it against the same original bytes, not against
  // the extraction that completed since.
  if (
    row &&
    lane !== "action" &&
    row.manifest_key === INGRESS_MANIFEST &&
    row.attempts > 0 &&
    row.source_sha256 === item.rawSha256 &&
    item.basis !== "ingress"
  )
    item = {
      ...item,
      basis: "ingress",
      extractionUpdatedAt: row.extraction_updated_at,
      manifestKey: INGRESS_MANIFEST,
    };
  const sourceChanged = (existing: Outbox) =>
    existing.source_sha256 !== item.rawSha256 ||
    existing.extraction_updated_at !== item.extractionUpdatedAt ||
    existing.manifest_key !== item.manifestKey;
  const grantChanged = (existing: Outbox) => JSON.stringify(fields) !== existing.grant_fields_json;
  const classificationChanged = (existing: Outbox) => {
    if (lane !== "action" || !resolution) return false;
    const frozen = JSON.parse(existing.payload_json) as {
      classification?: { category: string | null; urgent: boolean; evidenceCode: string };
    };
    const failed = (code: string) => code === CLASSIFICATION_FAILED_EVIDENCE;
    return (
      !frozen.classification ||
      frozen.classification.category !== resolution.category ||
      frozen.classification.urgent !== resolution.urgent ||
      // Only a failure that never left fumi gives way to an answer.
      (existing.attempts === 0 &&
        failed(frozen.classification.evidenceCode) !== failed(resolution.evidenceCode))
    );
  };
  const transport = transportFor(env, runtime);
  const fingerprint = await credentialIdentity(adapter, transport);
  // While the adapter has no credentials the row waits: nothing could be sent.
  const credentialsChanged = (existing: Outbox) =>
    ready(adapter, transport) && existing.credential_sha256 !== fingerprint;
  // A payload that no attempt has claimed has never left fumi, so it is rebuilt
  // from the current decision and for the current credentials. Only an attempted
  // payload stays frozen and holds.
  if (
    row &&
    row.attempts === 0 &&
    (row.revision !== config.artifact.revision ||
      sourceChanged(row) ||
      grantChanged(row) ||
      classificationChanged(row) ||
      credentialsChanged(row))
  ) {
    await db
      .prepare(
        "DELETE FROM routing_dispatch_outbox WHERE operation_id=? AND attempts=0 AND state IN ('ready','revoked')",
      )
      .bind(operationId)
      .run();
    // Not one batch with the delete: a row another worker inserts between the two is
    // held below (a test pins this). A row with the same bytes inserted later is sent,
    // as before batching.
    row = await db
      .prepare("SELECT * FROM routing_dispatch_outbox WHERE operation_id=?")
      .bind(operationId)
      .first<Outbox>();
    // A row that survived the delete was claimed or inserted by a concurrent worker
    // whose decision was never checked here; the next pass reads it from the start.
    if (row) return "held";
  }
  const now = runtime.now?.() ?? Date.now();
  // Codes and links are kept briefly: a row granted `signIn` that is not finished 15
  // minutes after it was created is never sent again (ADR 0014 decision 9). An owner still
  // in `retry` 15 minutes after receipt ends too, so that it is not offered the source after
  // the next owner. Both come before every check that holds the row, such as an extraction
  // written again since: a held row would keep the source from the rules for good.
  if (row && grantsSignIn(row) && now >= row.created_at + SIGN_IN_KEEP_MS) {
    await expireSignInRows(db, now, operationId);
    return "dead";
  }
  const received = item.receivedAt === null ? 0 : Date.parse(item.receivedAt) || 0;
  if (
    row &&
    lane !== "action" &&
    row.state === "retry" &&
    row.attempts > 0 &&
    now >= Math.max(row.created_at, received) + OWNER_SETTLE_MS
  ) {
    const expired = await db
      .prepare(`UPDATE routing_dispatch_outbox SET state='dead',failure_code='owner_settle_timeout',
        next_attempt_at=?,updated_at=? WHERE operation_id=? AND state='retry'`)
      .bind(now, now, operationId)
      .run();
    // A concurrent worker settled or claimed the lane first: the next pass reads it.
    if (expired.meta.changes !== 1) return "held";
    logPluginError({
      rawKey: item.rawKey,
      pluginId: row.target_id,
      failureCode: "owner_settle_timeout",
      state: "dead",
      attempts: row.attempts,
    });
    return "dead";
  }
  if (row && sourceChanged(row)) return "held";
  // An owner granted `signIn` is offered only code and sign-in mail (ADR 0014 decision
  // 8), and only while it is fresh: mail received earlier, such as a backlog routed when
  // the owner is adopted, is passed over. Any other source goes on to the next owner and
  // the ordinary rules, even while that owner cannot be reached. Once the source is no
  // longer fresh, an owner that cannot be reached is not recorded as declining it: it is
  // `held` below, and routeOne ends the lane as `owner_unavailable_timeout`.
  // An owner granted a text this source cannot supply, such as a text part over 16 KiB,
  // is never offered it: the lane ends `dead` (`input_unavailable`) without a send, logs
  // a structured error, and falls through to any next owner and ordinary rules instead of
  // being held and retried for good. The ingress pass checks its fields first and leaves
  // such an owner to this pass.
  const projected = async () => {
    try {
      return await projectedInput(env, item, fields);
    } catch (error) {
      if (!(error instanceof GrantUnavailableError) || lane === "action") throw error;
      if (item.basis !== "mime" && item.basis !== "sms") throw error;
      return INPUT_UNAVAILABLE;
    }
  };
  const signInInput =
    !row && fields.includes("signIn")
      ? item.receivedAt !== null && now < Date.parse(item.receivedAt) + SIGN_IN_KEEP_MS
        ? await projected()
        : ready(adapter, transport)
          ? null
          : undefined
      : undefined;
  if (signInInput === INPUT_UNAVAILABLE)
    return recordOwnerDead(
      db,
      config,
      globalToken,
      item,
      lane,
      operationId,
      targetId,
      adapter,
      fields,
      INPUT_UNAVAILABLE_CODE,
      now,
    );
  if (signInInput === null) {
    // The decline is recorded, with no payload, so that later passes (the Workflow after
    // an ingress offer included) keep it even when a DKIM lookup or a decoded part would
    // now differ, and no lower owner offered meanwhile is followed by this one.
    const [, declinedRows] = await db.batch<{ failure_code: string | null }>([
      db
        .prepare(`INSERT OR IGNORE INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
      extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,request_sha256,grant_fields_json,
      state,failure_code,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,'{}','',?,'not_applicable',?,?,?)`)
        .bind(
          operationId,
          item.rawKey,
          lane,
          config.artifact.revision,
          config.artifact.generation,
          item.rawSha256,
          item.extractionUpdatedAt,
          item.manifestKey,
          targetId,
          JSON.stringify(adapter),
          JSON.stringify(fields),
          NO_SIGN_IN,
          now,
          now,
        ),
      db
        .prepare("SELECT failure_code FROM routing_dispatch_outbox WHERE operation_id=?")
        .bind(operationId),
    ]);
    const declined = declinedRows?.results[0];
    // A concurrent worker inserted an offer first: the next pass reads it.
    return declined?.failure_code === NO_SIGN_IN ? "not_applicable" : "held";
  }
  if (row && row.next_attempt_at > now && row.state !== "revoked") return row.state;
  if (!ready(adapter, transport)) return "held";
  if (row && row.credential_sha256 !== fingerprint) {
    const noEffect = row.receipt_json
      ? (JSON.parse(row.receipt_json) as { result?: string }).result
      : null;
    if (!(
      row.state === "revoked" &&
      row.generation < config.artifact.generation &&
      (noEffect === "retryable_error" || noEffect === "not_found")
    ))
      return "held";
  }
  if (row && (grantChanged(row) || classificationChanged(row))) return "held";
  const token = crypto.randomUUID();
  let attemptExpiresAt = 0;
  const fence = sourceFence(item);
  // The claim binds the exact bytes sent. A worker whose source lease
  // expired may still rebuild a never-attempted row: the bytes sent must be the
  // bytes whose hash D1 keeps for receipts and reconciliation, and the source and
  // grant identity a retry compares must be the ones checked above. A stored rule set is
  // never changed, so it is still current while no newer one exists (ADR 0020). A
  // notification is not sent once an owner is known to have handled the source: its late
  // answer can be reconciled while the classifier or the gate runs. Nor is it sent when a
  // copy of the same message settled it or is being sent, so of two copies routed at the
  // same time only one notifies.
  const copyRouted =
    lane === "action" && hasCopies(item)
      ? copyRoutedSql(item.rawKey, now < received + OWNER_SETTLE_MS)
      : null;
  const claim = (requestSha256: string) => {
    attemptExpiresAt = Date.now() + adapter.timeoutMs;
    return db
      .prepare(`UPDATE routing_dispatch_outbox SET state='sending',lease_token=?,lease_until=?,attempts=attempts+1,attempt_expires_at=?,
    revision=?,generation=?,target_id=?,adapter_json=?,credential_sha256=?,updated_at=? WHERE operation_id=? AND request_sha256=?
    AND source_sha256=? AND extraction_updated_at=? AND manifest_key=? AND grant_fields_json=?
    AND state IN ('ready','retry','revoked') AND attempts<? AND NOT (${ATTEMPTED_WEBHOOK} AND generation<>?)
    AND NOT (${SIGN_IN_ROW_SQL} AND created_at<=?) AND EXISTS(SELECT 1 FROM routing_dispatch_control c JOIN routing_dispatch_jobs j ON j.raw_key=?
      WHERE ${fence.sql} AND c.id=1 AND c.accepting=1 AND c.paused=0 AND j.lease_token=? AND c.configuration_sha256=? AND j.lease_until>?)
    AND (SELECT max(id) FROM routing_rule_sets)=?
    AND (lane!='action' OR NOT EXISTS(SELECT 1 FROM routing_dispatch_outbox o
      WHERE o.raw_key=routing_dispatch_outbox.raw_key AND o.lane!='action' AND o.state='handled'))
    ${copyRouted ? `AND NOT ${copyRouted.sql}` : ""}`)
      .bind(
        token,
        Date.now() + 30_000,
        attemptExpiresAt,
        config.artifact.revision,
        config.artifact.generation,
        targetId,
        JSON.stringify(adapter),
        fingerprint,
        now,
        operationId,
        requestSha256,
        item.rawSha256,
        item.extractionUpdatedAt,
        item.manifestKey,
        JSON.stringify(fields),
        MAX_ATTEMPTS,
        config.artifact.generation,
        now - SIGN_IN_KEEP_MS,
        item.rawKey,
        ...fence.binds,
        globalToken,
        config.configurationSha256,
        Date.now(),
        config.stored.id,
        ...(copyRouted?.binds ?? []),
      );
  };
  let claimed: D1Result | undefined;
  if (!row) {
    const input = signInInput ?? (await projected());
    if (input === INPUT_UNAVAILABLE)
      return recordOwnerDead(
        db,
        config,
        globalToken,
        item,
        lane,
        operationId,
        targetId,
        adapter,
        fields,
        INPUT_UNAVAILABLE_CODE,
        now,
      );
    if (!input) return "not_applicable";
    const body = canonicalOfferJson({
      schemaVersion: 1,
      kind: lane === "action" ? "notification" : "owner",
      operationId,
      ...(lane === "action" && adapter.kind === "webhook" ? { messageId: item.messageId } : {}),
      source: {
        eventId: await dispatchDigest(JSON.stringify(["fumi-event-v1", item.rawKey])),
        rawSha256: item.rawSha256,
        receivedAt: item.receivedAt,
      },
      ...payloadExtra,
      input,
    });
    if (new TextEncoder().encode(body).byteLength > 32 * 1024) {
      // The same source gives the same body on every pass, so an owner is never offered it.
      if (lane === "action" || (item.basis !== "mime" && item.basis !== "sms")) return "held";
      return recordOwnerDead(
        db,
        config,
        globalToken,
        item,
        lane,
        operationId,
        targetId,
        adapter,
        fields,
        INPUT_UNAVAILABLE_CODE,
        now,
      );
    }
    const hash = await dispatchDigest(body);
    // The insert and the read of the row that won, in one round trip. An owner's offer
    // passes no gate, so it is claimed in the same one: a mail waits for each.
    const statements = [
      db
        .prepare(`INSERT OR IGNORE INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
      extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,request_sha256,grant_fields_json,rule_id,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'ready',?,?)`)
        .bind(
          operationId,
          item.rawKey,
          lane,
          config.artifact.revision,
          config.artifact.generation,
          item.rawSha256,
          item.extractionUpdatedAt,
          item.manifestKey,
          targetId,
          JSON.stringify(adapter),
          fingerprint,
          body,
          hash,
          JSON.stringify(fields),
          ruleId,
          now,
          now,
        ),
      outboxRow(db, operationId),
    ];
    if (lane !== "action" && budget.remaining > 0) statements.push(claim(hash));
    const [, inserted, sending] = await db.batch<Outbox>(statements);
    claimed = sending;
    row = inserted?.results[0] ?? null;
    // A concurrent worker inserted a different payload first. Its decision was never
    // checked here, so hold; the next pass sends it if the decision is unchanged and
    // rebuilds it if it changed and the row is still unattempted.
    if (row?.request_sha256 !== hash) return "held";
  }
  if (!row) return "held";
  const ignore = async (evidenceCode: string) => {
    await db
      .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code=?,updated_at=?
      WHERE operation_id=? AND state IN ('ready','retry','revoked')`)
      .bind(evidenceCode, now, operationId)
      .run();
    return { state: "ignored" as const, evidenceCode };
  };
  if (lane === "action" && !resolution) return "held";
  if (lane === "action" && gated && resolution) {
    if (!runtime.gateNotification) return "held";
    const gate = v.parse(
      gateSchema,
      await boundedCallback(runtime.gateNotification(item, resolution, operationId)),
    );
    if (gate.outcome === "ignore") return ignore(gate.evidenceCode);
    if (gate.outcome !== "allow") return "held";
  }
  if (budget.remaining <= 0) return "held";
  if (lane === "action" && gated && resolution && runtime.gateNotification) {
    // The claim checks the same fence; a gate is not asked again for a source that moved on.
    if (!(await currentFence(db, config, globalToken, item))) return "held";
    const gate = v.parse(
      gateSchema,
      await boundedCallback(runtime.gateNotification(item, resolution, operationId)),
    );
    if (gate.outcome === "ignore") return ignore(gate.evidenceCode);
    if (gate.outcome !== "allow") return "held";
  }
  claimed ??= await claim(row.request_sha256).run();
  if (claimed.meta.changes !== 1) return "held";
  budget.remaining--;
  if (adapter.kind === "webhook") {
    const result = await exchangeWebhook(adapter, transport, operationId, row.payload_json);
    const attempts = row.attempts + 1;
    const state = result === "accepted" ? "accepted" : attempts >= MAX_ATTEMPTS ? "dead" : "retry";
    const written = await db
      .prepare(`UPDATE routing_dispatch_outbox SET state=?,failure_code=?,lease_token=NULL,lease_until=0,updated_at=?,next_attempt_at=?
      WHERE operation_id=? AND lease_token=? AND state='sending'`)
      .bind(
        state,
        state === "accepted"
          ? "http_acceptance_only"
          : state === "dead"
            ? "retry_exhausted"
            : "webhook_not_accepted",
        Date.now(),
        state === "retry" ? now + webhookRetryDelay(attempts) : now,
        operationId,
        token,
      )
      .run();
    // A lost lease means recovery already moved the row; the job must not settle on
    // this attempt's result.
    return written.meta.changes === 1 ? state : "held";
  }
  // No configuration, authorization or data lookup is started after this claim.
  // Interruption or missing acknowledgement leaves the durable sending row uncertain.
  const receipt = await exchangeOffer(
    adapter,
    transport,
    operationId,
    row.request_sha256,
    row.payload_json,
    false,
    { generation: config.artifact.generation, expiresAt: attemptExpiresAt },
  );
  await saveReceipt(
    db,
    { ...row, attempts: row.attempts + 1, attempt_expires_at: attemptExpiresAt },
    receipt,
    now,
    token,
  );
  return lane === "action" && receipt.result === "not_applicable"
    ? "rejected"
    : receipt.result === "retryable_error"
      ? row.attempts + 1 >= MAX_ATTEMPTS
        ? "dead"
        : "retry"
      : receipt.result === "not_found"
        ? "uncertain"
        : receipt.result;
}

/** Owner offers built at ingress that were sent and may still be retried, as router
 * candidates taken from their frozen bodies. */
async function ingressOwnerCandidates(db: Session, rawKey: string): Promise<ShadowCandidate[]> {
  const rows = await db
    .prepare(`SELECT payload_json FROM routing_dispatch_outbox WHERE raw_key=? AND lane!='action'
    AND manifest_key=? AND attempts>0 AND state IN ('retry','revoked') ORDER BY created_at,operation_id`)
    .bind(rawKey, INGRESS_MANIFEST)
    .all<{ payload_json: string }>();
  return rows.results.flatMap((row) => {
    const payload = JSON.parse(row.payload_json) as Partial<
      Record<"pluginId" | "manifestVersion" | "manifestSha256", unknown>
    >;
    return typeof payload.pluginId === "string" &&
      typeof payload.manifestVersion === "string" &&
      typeof payload.manifestSha256 === "string"
      ? [
          {
            pluginId: payload.pluginId,
            manifestVersion: payload.manifestVersion,
            manifestSha256: payload.manifestSha256,
            mode: "exclusive" as const,
          },
        ]
      : [];
  });
}

/** Whether an exclusive owner lane of this source timed out in an uncertain or previously
 * sent state (ADR 0014 amendment): reconciliation was exhausted, or a sent lane is still in
 * `sending`, `uncertain` or `revoked` 15 minutes after receipt or lane creation, whichever
 * is later. Such a lane skips subsequent exclusive owners (to avoid double-consuming a
 * single-use token) while falling through to ordinary CEL rules and the classifier. */
function ownerLaneUncertainTimedOut(
  db: Session,
  item: RoutingDispatchSource,
  now: number,
  received: number,
) {
  return db
    .prepare(`SELECT operation_id,raw_key,lane,target_id,state,attempts,failure_code FROM routing_dispatch_outbox
    WHERE raw_key=? AND lane!='action'
    AND ((state='uncertain' AND failure_code='reconciliation_exhausted')
      OR (attempts>0 AND state IN ('sending','uncertain','revoked') AND ?>=MAX(created_at,?)+?))
    LIMIT 1`)
    .bind(item.rawKey, now, received, OWNER_SETTLE_MS);
}

/** Records `owner_settle_timeout` once on an open timed-out owner lane (`sending`,
 * `uncertain`, or `revoked`) and logs a structured error only on the transition, so
 * subsequent passes neither repeat the log nor clobber `reconciliation_exhausted`. */
async function markOwnerSettleTimeout(
  db: Session,
  row: {
    operation_id: string;
    raw_key: string;
    target_id: string;
    state: string;
    attempts: number;
    failure_code: string | null;
  },
  now: number,
) {
  if (
    row.failure_code === "reconciliation_exhausted" ||
    row.failure_code === "owner_settle_timeout"
  )
    return;
  const marked = await db
    .prepare(`UPDATE routing_dispatch_outbox SET failure_code='owner_settle_timeout',updated_at=?
      WHERE operation_id=? AND state IN ('sending','uncertain','revoked')
      AND COALESCE(failure_code,'') NOT IN ('reconciliation_exhausted','owner_settle_timeout')`)
    .bind(now, row.operation_id)
    .run();
  if (marked.meta.changes === 1)
    logPluginError({
      rawKey: row.raw_key,
      pluginId: row.target_id,
      failureCode: "owner_settle_timeout",
      state: row.state,
      attempts: row.attempts,
    });
}

async function routeOne(
  env: RoutingDispatchEnvironment,
  db: Session,
  config: DispatchConfiguration,
  token: string,
  item: RoutingDispatchSource,
  runtime: RoutingDispatchRuntime,
  budget: { remaining: number },
) {
  const now = runtime.now?.() ?? Date.now();
  const received = item.receivedAt === null ? 0 : Date.parse(item.receivedAt) || 0;
  const action = await routingOperationId(item.rawKey, "action");
  // The source's prior outcomes, read in one round trip (one transaction): each read
  // below is used only as the code after it decides.
  const [sentRows, priorRows, timedOutRows, frozenRows] = await db.batch<Record<string, unknown>>([
    // A notification that already left fumi is the source's one notification: it keeps
    // retrying with its own classification, no owner is offered the source after it,
    // and an owner lane that ended without handling it no longer holds it.
    db
      .prepare(`SELECT payload_json,state,failure_code,generation,source_sha256,extraction_updated_at,manifest_key
    FROM routing_dispatch_outbox WHERE operation_id=? AND attempts>0`)
      .bind(action),
    db
      .prepare(`SELECT state,lane FROM routing_dispatch_outbox WHERE raw_key=?
    AND (state IN ('handled','accepted')
      OR (lane='action' AND state IN ('sending','uncertain'))
      OR (lane!='action' AND state IN ('sending','uncertain')
        AND COALESCE(failure_code,'')!='reconciliation_exhausted'
        AND ?<MAX(created_at,?)+?))
    ORDER BY CASE WHEN state IN ('handled','accepted') THEN 0 ELSE 1 END LIMIT 1`)
      .bind(item.rawKey, now, received, OWNER_SETTLE_MS),
    ownerLaneUncertainTimedOut(db, item, now, received),
    // A failure notification that was sent at least once (ADR 0007) stays the source's
    // one notification: it keeps retrying its own frozen body and identity, even after a
    // later extraction completed or failed again.
    db
      .prepare(`SELECT source_sha256,extraction_updated_at FROM routing_dispatch_outbox
    WHERE operation_id=? AND manifest_key=? AND attempts>0 AND state IN ('retry','revoked')`)
      .bind(action, FAILED_MANIFEST),
  ]);
  if (!sentRows || !priorRows || !timedOutRows || !frozenRows)
    throw new Error("Routing outcomes unavailable");
  const sentAction = sentRows.results[0] as
    | Pick<
        Outbox,
        | "payload_json"
        | "state"
        | "failure_code"
        | "generation"
        | "source_sha256"
        | "extraction_updated_at"
        | "manifest_key"
      >
    | undefined;
  const actionSent = !!sentAction;
  const sentClassification = sentAction
    ? (JSON.parse(sentAction.payload_json) as PluginOfferRequest).classification
    : undefined;
  const sentEvidence = sentClassification?.evidenceCode;
  const prior = priorRows.results[0] as { state: string; lane: string } | undefined;
  if (prior) {
    await job(
      db,
      item,
      config.artifact.revision,
      ["handled", "accepted"].includes(prior.state) ? "complete" : "held",
      "prior_routing_outcome",
      now,
      token,
      null,
      // A notification already sent keeps its outcome, whichever lane the read found
      // first; an owner's finished lane has none, and one still open no decision yet.
      actionSent || prior.lane === "action"
        ? "notify"
        : ["handled", "accepted"].includes(prior.state)
          ? null
          : "unknown",
      // An owner whose handled answer came after the attempt (a receipt or a lookup).
      prior.state === "handled" && prior.lane.startsWith("owner:") ? prior.lane : null,
      null,
      // A sent notification is spam only as the classifier's urgent spam answer (a spam
      // rule never notifies); an action lane not sent yet keeps the flag its decision
      // wrote; otherwise the default: an owner's decision, or none yet.
      actionSent ? sentEvidence === SPAM_EVIDENCE : prior.lane === "action" ? "keep" : undefined,
    );
    return;
  }
  const timedOutOwner = timedOutRows.results[0] as
    | {
        operation_id: string;
        raw_key: string;
        lane: string;
        target_id: string;
        state: string;
        attempts: number;
        failure_code: string | null;
      }
    | undefined;
  if (timedOutOwner && !actionSent) await markOwnerSettleTimeout(db, timedOutOwner, now);
  const frozen = frozenRows.results[0] as
    | { source_sha256: string; extraction_updated_at: number }
    | undefined;
  let send = item;
  // A MIME failure's fixed classification skips the rules and the classifier.
  let fixed: RoutingFallback | null = null;
  let decision: ShadowDecision | null = null;
  if (frozen) {
    send = {
      ...item,
      basis: "frozen",
      rawSha256: frozen.source_sha256,
      extractionUpdatedAt: frozen.extraction_updated_at,
      manifestKey: FAILED_MANIFEST,
    };
    fixed = FAILURE_RESOLUTION;
  } else if (item.basis === "failed") fixed = FAILURE_RESOLUTION;
  else {
    // Owners never read authDomain: it is added just before the rules decide, below.
    decision = config.router.evaluate(item.metadata, "live", routingReceivedAt(item.receivedAt));
    if (decision.status !== "shadow") {
      await job(db, item, config.artifact.revision, "held", "invalid_metadata", now, token);
      return;
    }
  }
  // An SMS is offered only to owners whose manifest reads `channel` (the router leaves
  // the rest out), and only when its line is known (ADR 0014).
  // A failed source has no metadata to match, but an owner offer that already left fumi
  // at ingress (ADR 0012) keeps retrying its frozen body before the failure is notified.
  // A timed-out uncertain/sent owner skips subsequent exclusive owners so we never
  // double-consume a single-use token, while still falling through to ordinary rules.
  const candidates =
    timedOutOwner || actionSent
      ? []
      : item.basis === "failed" && !frozen
        ? await ingressOwnerCandidates(db, item.rawKey)
        : fixed || (item.basis === "sms" && !item.envelope)
          ? []
          : (decision?.candidates ?? []);
  for (const candidate of candidates) {
    if (candidate.mode !== "exclusive") continue;
    // Only an enabled adoption has an owner.
    const owner = config.owners.find((entry) => entry.pluginId === candidate.pluginId);
    // An unprovisioned/revoked owner cannot receive data. No active in-flight attempt is
    // allowed to fall through while still inside its settle window.
    if (!owner) {
      // oxlint-disable-next-line no-await-in-loop -- Check durable ambiguity before skipping a revoked owner.
      const previous = await db
        .prepare(
          "SELECT state,attempts,created_at,failure_code FROM routing_dispatch_outbox WHERE raw_key=? AND lane=?",
        )
        .bind(item.rawKey, `owner:${candidate.pluginId}`)
        .first<{
          state: string;
          attempts: number;
          created_at: number;
          failure_code: string | null;
        }>();
      if (previous?.state === "handled") {
        // oxlint-disable-next-line no-await-in-loop -- Preserve the handled exclusive lane.
        await job(
          db,
          item,
          config.artifact.revision,
          "complete",
          "owner_revoked",
          now,
          token,
          null,
          undefined,
          `owner:${candidate.pluginId}`,
        );
        return;
      }
      if (previous && (previous.state === "sending" || previous.state === "uncertain")) {
        const previousTimedOut =
          (previous.state === "uncertain" &&
            previous.failure_code === "reconciliation_exhausted") ||
          (previous.attempts > 0 &&
            now >= Math.max(previous.created_at, received) + OWNER_SETTLE_MS);
        if (previousTimedOut) break;
        // oxlint-disable-next-line no-await-in-loop -- Preserve the exclusive lane on active ambiguous claims.
        await job(
          db,
          item,
          config.artifact.revision,
          "held",
          "owner_revoked",
          now,
          token,
          null,
          undefined,
          null,
        );
        return;
      }
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- Only the current exclusive owner may act before fallback.
    const state = await attempt(
      env,
      db,
      config,
      token,
      item,
      `owner:${candidate.pluginId}`,
      candidate.pluginId,
      owner.adapter,
      owner.offerFields,
      {
        pluginId: candidate.pluginId,
        manifestVersion: candidate.manifestVersion,
        manifestSha256: candidate.manifestSha256,
      },
      runtime,
      budget,
    );
    if (typeof state !== "string") {
      // oxlint-disable-next-line no-await-in-loop -- Fail closed if an unexpected owner result requests policy suppression.
      await job(
        db,
        item,
        config.artifact.revision,
        "ignored",
        state.evidenceCode,
        now,
        token,
        null,
        "leave",
      );
      return;
    }
    // Guaranteed no-effect terminal outcomes (`not_applicable`, `rejected`, `dead`) continue
    // to any subsequent exclusive owner and then fall through to ordinary routing.
    if (state === "not_applicable" || state === "rejected" || state === "dead") continue;
    // An owner whose binding still cannot be reached 15 minutes after receipt (or with no
    // receipt time) never received the source: record it dead once under the lease fence
    // (preventing repeated error logs and exposing it to explain_routing) and continue.
    if (
      state === "held" &&
      (item.receivedAt === null || now >= received + OWNER_SETTLE_MS) &&
      !ready(owner.adapter, transportFor(env, runtime))
    ) {
      // oxlint-disable-next-line no-await-in-loop -- Compute the deterministic operation ID before recording the lane dead.
      const operationId = await routingOperationId(item.rawKey, `owner:${candidate.pluginId}`);
      // oxlint-disable-next-line no-await-in-loop -- Persist the unavailable timeout under the source lease before advancing.
      const recorded = await recordOwnerDead(
        db,
        config,
        token,
        item,
        `owner:${candidate.pluginId}`,
        operationId,
        candidate.pluginId,
        owner.adapter,
        owner.offerFields,
        "owner_unavailable_timeout",
        now,
      );
      if (recorded === "dead") continue;
    }
    if (state !== "handled") {
      // oxlint-disable-next-line no-await-in-loop -- Read the lane this attempt just wrote.
      const laneRow = await db
        .prepare(
          "SELECT operation_id,raw_key,target_id,state,attempts,created_at,failure_code FROM routing_dispatch_outbox WHERE raw_key=? AND lane=?",
        )
        .bind(item.rawKey, `owner:${candidate.pluginId}`)
        .first<{
          operation_id: string;
          raw_key: string;
          target_id: string;
          state: string;
          attempts: number;
          created_at: number;
          failure_code: string | null;
        }>();
      const laneTimedOut =
        laneRow !== null &&
        ((laneRow.state === "uncertain" && laneRow.failure_code === "reconciliation_exhausted") ||
          (laneRow.attempts > 0 &&
            ["sending", "uncertain", "revoked"].includes(laneRow.state) &&
            now >= Math.max(laneRow.created_at, received) + OWNER_SETTLE_MS));
      if (laneTimedOut) {
        // oxlint-disable-next-line no-await-in-loop -- Mark the timed-out lane once before falling through.
        await markOwnerSettleTimeout(db, laneRow, now);
        break;
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- Persist the lane outcome before another scheduled attempt.
    await job(
      db,
      item,
      config.artifact.revision,
      state === "handled" ? "complete" : "waiting",
      state === "handled" ? null : state === "uncertain" ? "owner_uncertain" : "owner_pending",
      now,
      token,
      null,
      undefined,
      // An owner that handled the mail closes it (ADR 0017 item 7).
      state === "handled" ? `owner:${candidate.pluginId}` : null,
    );
    return;
  }
  // A removed matcher cannot bypass an old handled or active in-flight claim.
  const blocking = await db
    .prepare(`SELECT state,lane FROM routing_dispatch_outbox WHERE raw_key=? AND lane!='action'
    AND (state='handled'
      OR (state IN ('sending','uncertain')
        AND COALESCE(failure_code,'')!='reconciliation_exhausted'
        AND ?<MAX(created_at,?)+?)) LIMIT 1`)
    .bind(item.rawKey, now, received, OWNER_SETTLE_MS)
    .first<{ state: string; lane: string }>();
  if (blocking) {
    await job(
      db,
      item,
      config.artifact.revision,
      blocking.state === "handled" ? "complete" : "held",
      "prior_owner_claim",
      now,
      token,
      null,
      undefined,
      blocking.state === "handled" && blocking.lane.startsWith("owner:") ? blocking.lane : null,
    );
    return;
  }
  // Mail received before the configured cutoff is never notified, so a new
  // destination does not notify the backlog held while there was none. Owners and the
  // rules come first, so an ignore rule still decides such mail (ADR 0017 item 17); any
  // other decision, a rule's notify included, and a hold that only a notification or
  // a rule would wait out, is left for the sweep and never closed, with no classifier
  // call. A pending notification of such mail is revoked either way. An unknown
  // receipt time cannot be shown to be after the cutoff.
  const cutoff = config.artifact.notifyReceivedAfter;
  const beforeCutoff =
    cutoff !== undefined &&
    !(item.receivedAt !== null && Date.parse(item.receivedAt) >= Date.parse(cutoff));
  const revokeBeforeCutoff = async () => {
    await db
      .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code='received_before_cutoff',updated_at=?
      WHERE operation_id=? AND (state IN ('ready','retry')
        OR (state='revoked' AND failure_code='configuration_revoked'))`)
      .bind(now, await routingOperationId(item.rawKey, "action"))
      .run();
  };
  const leaveBeforeCutoff = async () => {
    await revokeBeforeCutoff();
    await job(
      db,
      item,
      config.artifact.revision,
      "ignored",
      "received_before_cutoff",
      now,
      token,
      null,
      "leave",
    );
  };
  const destination = config.artifact.destination;
  // An SMS is notified only by a generic webhook, whose body names it by its `sms_`
  // ID and grants no fields. Other adapters carry no message ID or channel, so an SMS
  // would read as mail there.
  if (item.basis === "sms" && destination && destination.adapter.kind !== "webhook") {
    if (beforeCutoff) return leaveBeforeCutoff();
    await job(
      db,
      item,
      config.artifact.revision,
      "held",
      "sms_destination_unsupported",
      now,
      token,
    );
    return;
  }
  if (!destination) {
    // Owners remain independent of ordinary delivery. Without a destination,
    // unmatched mail is held before classification, gating, or notification IO.
    await job(
      db,
      item,
      config.artifact.revision,
      "held",
      "notification_not_configured",
      now,
      token,
    );
    return;
  }
  // A notification that already left fumi and still has a retry keeps its own decision:
  // rules, a classifier policy or an answer that changed since decide nothing about it.
  // Otherwise the retry would conflict with the frozen body, or never be claimed, and the
  // notification would be lost (ADR 0020 decision 3). The cutoff above still applies, and
  // so does the end of a policy ignore, which revoked the row.
  let sent: RoutingFallback | null = null;
  if (
    sentAction &&
    sentClassification &&
    !frozen &&
    !beforeCutoff &&
    (sentAction.state === "retry" ||
      // A new revision revokes the retry of an adapter that is not a webhook, and the
      // same generation takes it up again. A new generation is another destination.
      (sentAction.state === "revoked" &&
        sentAction.failure_code === "configuration_revoked" &&
        sentAction.generation === config.artifact.generation))
  ) {
    sent = {
      outcome: "notify",
      category: sentClassification.category,
      urgent: sentClassification.urgent,
      evidenceCode: sentClassification.evidenceCode,
      ...(sentEvidence === SPAM_EVIDENCE ? { spam: true as const } : {}),
    };
    fixed = null;
    decision = null;
    // A webhook body carries nothing read from the extraction, so one written again since
    // changes nothing in it: like a failure notification, the retry then checks only the
    // original bytes.
    if (
      destination.adapter.kind === "webhook" &&
      sentAction.source_sha256 === item.rawSha256 &&
      (sentAction.extraction_updated_at !== item.extractionUpdatedAt ||
        sentAction.manifest_key !== item.manifestKey)
    )
      send = {
        ...item,
        basis: "frozen",
        extractionUpdatedAt: sentAction.extraction_updated_at,
        manifestKey: sentAction.manifest_key,
      };
  }
  // A rule that names authDomain needs it (ADR 0017 item 9): read only now, after the
  // owners and the destination checks, so an unreadable original holds only the rules'
  // decision. An SMS has none.
  if (!fixed && decision && config.router.readsSignals && item.basis === "mime") {
    try {
      const signals = await routingSignals(env, item.rawKey, item.rawSha256, now);
      decision = config.router.evaluate(
        { ...item.metadata, authDomain: signals.authDomain, dmarc: signals.dmarc },
        "live",
        routingReceivedAt(item.receivedAt),
      );
    } catch (error) {
      if (!(error instanceof AuthDomainUnavailableError)) throw error;
      if (beforeCutoff) return leaveBeforeCutoff();
      await job(db, item, config.artifact.revision, "held", "auth_domain_unavailable", now, token);
      return;
    }
    if (decision.status !== "shadow") {
      if (beforeCutoff) return leaveBeforeCutoff();
      await job(db, item, config.artifact.revision, "held", "invalid_metadata", now, token);
      return;
    }
  }
  let resolution: RoutingFallback | null = fixed ?? sent;
  // Kept for the web client's list: with the job when the rule ends the routing, with
  // the notification's lane when it sends one. A decision the classifier resolves, and
  // a fixed failure notification, have no rule.
  let ruleId: string | null = null;
  if (!resolution && decision) {
    if (decision.fallback.outcome !== "unresolved") ruleId = decision.fallback.ruleId;
    resolution =
      decision.fallback.outcome === "notify"
        ? {
            outcome: "notify",
            category: decision.fallback.category ?? null,
            urgent: decision.fallback.urgent ?? false,
            evidenceCode: "static_rule",
          }
        : {
            // `unresolved` without a classifier has no decision.
            outcome:
              decision.fallback.outcome === "unresolved" ? "unknown" : decision.fallback.outcome,
            category: null,
            urgent: false,
            evidenceCode: "static_rule",
            ...(decision.fallback.spam === true ? { spam: true as const } : {}),
          };
    if (beforeCutoff && resolution.outcome !== "ignore") resolution = null;
    else if (decision.fallback.outcome === "unresolved" && runtime.resolveFallback)
      resolution = v.parse(
        fallbackSchema,
        await boundedCallback(runtime.resolveFallback(item, decision), 45_000),
      );
  }
  if (beforeCutoff && (!resolution || resolution.outcome !== "ignore")) return leaveBeforeCutoff();
  if (beforeCutoff) await revokeBeforeCutoff();
  if (!resolution) throw new Error("Routing decision unavailable");
  if (resolution.outcome !== "notify") {
    await job(
      db,
      item,
      config.artifact.revision,
      resolution.outcome === "unknown" ? "held" : "ignored",
      resolution.evidenceCode,
      now,
      token,
      ruleId,
      resolution.outcome,
      // An ignore rule closes the mail, and so does a classifier ignore a sender note
      // allowed or a spam answer the switch allowed; an ignore fallback closes nothing
      // (ADR 0017 items 7 and 12, ADR 0021 decision 5).
      resolution.outcome !== "ignore"
        ? null
        : ruleId !== null && resolution.evidenceCode === "static_rule"
          ? `rule:${ruleId}`
          : (resolution.senderNote !== undefined &&
                resolution.evidenceCode.startsWith(NOTE_IGNORE_PREFIX)) ||
              (resolution.spam === true && resolution.evidenceCode === SPAM_EVIDENCE)
            ? "model"
            : null,
      resolution.senderNote !== undefined
        ? `sender note ${resolution.senderNote}`
        : resolution.spam === true && resolution.evidenceCode === SPAM_EVIDENCE
          ? "spam"
          : null,
      resolution.outcome === "unknown" ? null : resolution.spam === true,
    );
    return;
  }
  // The same message may have reached fumi at another address too (docs/copy-grouping.md).
  // It is notified once: not after an owner handled a copy or a copy notified, and while a
  // copy's offer has no answer this mail waits for it, at most 15 minutes after receipt.
  const copy = hasCopies(send)
    ? await routedCopy(env, item, now < received + OWNER_SETTLE_MS, now)
    : null;
  if (copy?.status === "open") {
    await job(
      db,
      item,
      config.artifact.revision,
      "waiting",
      "copy_pending",
      now,
      token,
      null,
      "notify",
      null,
      null,
      resolution.spam === true,
    );
    return;
  }
  if (copy) {
    const handled = copy.status === "handled";
    const evidence = handled ? COPY_HANDLED_EVIDENCE : COPY_NOTIFIED_EVIDENCE;
    await db
      .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code=?,updated_at=?
      WHERE operation_id=? AND state IN ('ready','retry','revoked')`)
      .bind(evidence, now, action)
      .run();
    await job(
      db,
      item,
      config.artifact.revision,
      "ignored",
      evidence,
      now,
      token,
      null,
      // The owner that handled the copy closes this mail too, as the message it took needs
      // nothing more; a notified message is still owed.
      handled ? "ignore" : "leave",
      handled ? copy.lane : null,
      null,
      resolution.spam === true,
    );
    return;
  }
  // A pre-deploy `owner_failed` notification still retrying was written with empty
  // `grant_fields_json` and bypassed the notification gate; keep retrying it unchanged.
  const legacyOwnerFailure = sent !== null && sentEvidence === "owner_failed";
  const state = await attempt(
    env,
    db,
    config,
    token,
    send,
    "action",
    destination.id,
    destination.adapter,
    // A failure has no extracted content to grant: its notification carries no input.
    fixed || legacyOwnerFailure ? [] : destination.offerFields,
    {
      classification: {
        outcome: "review",
        category: resolution.category,
        urgent: resolution.urgent,
        evidenceCode: resolution.evidenceCode,
      },
    },
    runtime,
    budget,
    resolution,
    fixed !== FAILURE_RESOLUTION && !legacyOwnerFailure && send.basis !== "frozen",
    ruleId,
  );
  if (typeof state !== "string") {
    // The notification gate decided, not the rule: nothing closes the mail.
    await job(
      db,
      item,
      config.artifact.revision,
      "ignored",
      state.evidenceCode,
      now,
      token,
      null,
      "leave",
      null,
      null,
      resolution.spam === true,
    );
    return;
  }
  await job(
    db,
    item,
    config.artifact.revision,
    ["handled", "accepted"].includes(state)
      ? "complete"
      : ["dead", "rejected"].includes(state)
        ? "dead"
        : "waiting",
    ["handled", "accepted"].includes(state) ? null : "notification_pending",
    now,
    token,
    null,
    "notify",
    null,
    null,
    // Urgent spam is notified, flagged (ADR 0021 decision 5).
    resolution.spam === true,
  );
}

/** Scheduler mount: absent/disabled private configuration never starts external IO. */
export async function repairRoutingDispatch(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime = {},
  rawKey?: string,
  scheduled = false,
) {
  runtime = snapshotRuntime(env, runtime);
  const sweep = scheduled && rawKey === undefined;
  // Codes and links leave D1 after 15 minutes even while dispatch is off or its
  // configuration is refused (ADR 0014 decision 9).
  // Best effort, on every call while dispatch is off (one UPDATE on the state index): a
  // failure here is not a dispatch failure, and the next pass tries again.
  const expire = async () => {
    try {
      await expireSignInRows(
        env.MAIL_CATALOG.withSession("first-primary"),
        runtime.now?.() ?? Date.now(),
      );
    } catch {
      /* Retried by the next scheduled pass. */
    }
  };
  let config: DispatchConfiguration | null;
  try {
    config = await loadDispatchConfiguration(env);
  } catch {
    await expire();
    return { status: "invalid_config", processed: 0 };
  }
  if (!config) {
    await expire();
    return { status: "disabled", processed: 0 };
  }
  await bindDestinationIdentity(config, transportFor(env, runtime));
  const db = env.MAIL_CATALOG.withSession("first-primary");
  // Sources that arrive while dispatch is paused, draining, stale or disabled get no job
  // row, from the Workflow hook or from Cron; the first scheduled run after it becomes
  // active again looks for them across the whole catalog. Without a configuration object
  // the stage touches D1 only to expire sign-in offers.
  const inactive = async <T>(result: T) => {
    await requestFullScan(db, "routing_dispatch");
    return result;
  };
  const state = await observe(db, config);
  if (!config.artifact.enabled) {
    await expire();
    return inactive({ status: "disabled", processed: 0 });
  }
  await reconcileRoutingDispatch(env, runtime, rawKey);
  const active = state === "draining" ? await observe(db, config) : state;
  if (active !== "active") return inactive({ status: active, processed: 0 });
  const now = runtime.now?.() ?? Date.now();
  let processed = 0;
  const budget = { remaining: LIMIT };
  const fingerprint = String(config.artifact.revision);
  const window = sweep ? await openScan(db, "routing_dispatch", fingerprint, now) : FULL_SCAN;
  type Row = { raw_key: string; raw_sha256: string; updated_at: number };
  type DueRow = Row & { due_at: number; retry_due: number };
  /** Failed sources without a current job and (with `due`) their due retries. Failed
   * jobs are few: the selection reads only `failed` rows of the processing_jobs state
   * index. */
  const failedRows = async (due: boolean) =>
    (
      await db
        .prepare(`SELECT s.raw_key,s.raw_sha256,-p.updated_at AS updated_at,COALESCE(j.next_attempt_at,0) AS due_at,${RETRY_DUE_SQL} AS retry_due FROM processing_jobs p
      CROSS JOIN archive_sources s ON s.raw_key=p.raw_key LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key
      WHERE ${FAILED_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_FAILED_JOB_SQL}${due ? " OR (j.state IN ('waiting','held') AND j.next_attempt_at<=?)" : ""})
      ORDER BY retry_due DESC,COALESCE(j.next_attempt_at,0),s.raw_key LIMIT ?`)
        .bind(now, Date.now(), config.artifact.revision, ...(due ? [now] : []), LIMIT)
        .all<DueRow>()
    ).results;
  /** SMS without a current job, or whose owners declined or failed at ingest and are due
   * for ordinary routing: those of the last day (the `received_at` index), or all of them.
   * SMS rows are few. No Workflow hook names an SMS, so only Cron routes them. */
  const smsRows = async (scope: "recent" | "all") =>
    (
      await db
        .prepare(`SELECT m.raw_key,m.raw_sha256,0 AS updated_at,COALESCE(j.next_attempt_at,0) AS due_at FROM sms_messages m
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=m.raw_key
      WHERE ${scope === "recent" ? "m.received_at>=?" : "1"}
      AND COALESCE(j.lease_until,0)<=? AND (${STALE_SMS_JOB_SQL}
      OR (j.state='waiting' AND j.failure_code IN ('owner_declined','owner_failed') AND j.next_attempt_at<=?))
      ORDER BY COALESCE(j.next_attempt_at,0),m.raw_key LIMIT ?`)
        .bind(
          ...(scope === "recent" ? [new Date(now - SMS_RECENT_MS).toISOString()] : []),
          Date.now(),
          config.artifact.revision,
          now,
          LIMIT,
        )
        .all<Row & { due_at: number }>()
    ).results;
  /** Due retries of SMS jobs, read from the job side like mail's. */
  const dueSmsRows = async () =>
    (
      await db
        .prepare(`SELECT m.raw_key,m.raw_sha256,0 AS updated_at,j.next_attempt_at AS due_at,${RETRY_DUE_SQL} AS retry_due FROM routing_dispatch_jobs j
      CROSS JOIN sms_messages m ON m.raw_key=j.raw_key
      WHERE j.state IN ('waiting','held') AND j.next_attempt_at<=? AND j.lease_until<=?
      ORDER BY retry_due DESC,j.next_attempt_at,m.raw_key LIMIT ?`)
        .bind(now, now, Date.now(), LIMIT)
        .all<DueRow>()
    ).results;
  let rows: Row[];
  let uncovered = 0;
  if (rawKey !== undefined) {
    // The Workflow hook names one source: read it by key. A `? IS NULL OR e.raw_key=?`
    // filter cannot use the key and read every extraction for each hook call.
    rows = (
      await db
        .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
      WHERE e.raw_key=? AND ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_JOB_SQL} OR j.state IN ('waiting','held','ignored'))
      LIMIT ?`)
        .bind(rawKey, Date.now(), config.artifact.revision, LIMIT)
        .all<Row>()
    ).results;
    // The same hook runs after a MIME failure (ADR 0007).
    if (!rows.length)
      rows = (
        await db
          .prepare(`SELECT s.raw_key,s.raw_sha256,-p.updated_at AS updated_at FROM processing_jobs p
      JOIN archive_sources s ON s.raw_key=p.raw_key LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key
      WHERE p.raw_key=? AND ${FAILED_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_FAILED_JOB_SQL} OR j.state IN ('waiting','held','ignored'))
      LIMIT ?`)
          .bind(rawKey, Date.now(), config.artifact.revision, LIMIT)
          .all<Row>()
      ).results;
  } else if (!sweep) {
    rows = (
      await db
        .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
      WHERE ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_JOB_SQL} OR (j.state IN ('waiting','held') AND j.next_attempt_at<=?))
      ORDER BY COALESCE(j.next_attempt_at,0),e.raw_key LIMIT ?`)
        .bind(Date.now(), config.artifact.revision, now, LIMIT)
        .all<Row>()
    ).results;
    if (rows.length < LIMIT) rows.push(...(await failedRows(true)).slice(0, LIMIT - rows.length));
    for (const more of [() => smsRows("all"), dueSmsRows]) {
      if (rows.length >= LIMIT) break;
      const chosen = new Set(rows.map((row) => row.raw_key));
      // oxlint-disable-next-line no-await-in-loop -- Only while slots are left.
      for (const row of await more())
        if (rows.length < LIMIT && !chosen.has(row.raw_key)) rows.push(row);
    }
  } else {
    // The MIME Workflow dispatches each new source itself. A full pass (scan-schedule.ts)
    // looks for sources without a current job; due retries come from the indexed query
    // below, so they cannot keep a full pass from ever coming back below its limit.
    // Failed sources are few and are found through the processing_jobs state index on
    // every pass, so a long full pass cannot keep a failure waiting for its notification.
    // SMS have no Workflow hook: each pass finds the last day's new SMS, so one waits
    // for at most one scheduled run, and a full pass finds any older one without a
    // current job. They share the pass's slots with failures, ahead of mail.
    const sms = await smsRows(window.full ? "all" : "recent");
    const failed = [...(await failedRows(false)), ...sms];
    const full = window.full
      ? (
          await db
            .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at,${RETRY_DUE_SQL} AS retry_due FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
      WHERE ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=? AND (${STALE_JOB_SQL})
      ORDER BY retry_due DESC,COALESCE(j.next_attempt_at,0),e.raw_key LIMIT ?`)
            .bind(now, Date.now(), config.artifact.revision, LIMIT)
            .all<Row>()
        ).results
      : [];
    const picked = new Set([...failed, ...full].map((row) => row.raw_key));
    const due = (
      await db
        .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at,j.next_attempt_at AS due_at,${RETRY_DUE_SQL} AS retry_due FROM routing_dispatch_jobs j CROSS JOIN mail_extractions e ON e.raw_key=j.raw_key
      CROSS JOIN archive_sources s ON s.raw_key=e.raw_key
      WHERE j.state IN ('waiting','held') AND j.next_attempt_at<=? AND j.lease_until<=? AND ${DISPATCH_SOURCE_SQL}
      ${window.full ? `AND NOT (${STALE_JOB_SQL})` : ""}
      ORDER BY retry_due DESC,j.next_attempt_at,e.raw_key LIMIT ?`)
        // A full pass already reads the stale jobs (an older revision's held jobs are both
        // stale and due): leaving them out here keeps them from filling the retries.
        .bind(now, now, Date.now(), ...(window.full ? [config.artifact.revision] : []), LIMIT)
        .all<DueRow>()
    ).results;
    // Due failures and due SMS share the retries with due extractions: first a mail whose
    // notification has a retry due, then the oldest.
    const retries = [...due, ...(await failedRows(true)), ...(await dueSmsRows())]
      .filter((row) => !picked.has(row.raw_key))
      .sort(
        (a, b) =>
          b.retry_due - a.retry_due || a.due_at - b.due_at || (a.raw_key < b.raw_key ? -1 : 1),
      );
    // On a full pass one slot stays with the first due retry, so a backlog of sources
    // without a current job (after an outage, or a new revision that re-routes many held
    // jobs) cannot hold a live mail's retry for hours, and held retries take at most the
    // slots the full pass leaves plus that one. Between full passes failures and new SMS
    // still come first.
    const cap = window.full && retries.length ? LIMIT - 1 : LIMIT;
    // A full-pass source left out for a failure or a retry keeps the scan open for the
    // next pass. So does a full pass whose SMS filled the limit: older SMS may be behind
    // them.
    uncovered =
      failed.length + full.length > cap || (window.full && sms.length >= LIMIT)
        ? LIMIT
        : full.length;
    rows = [...failed, ...full].slice(0, cap);
    const chosen = new Set(rows.map((row) => row.raw_key));
    for (const row of retries) {
      if (rows.length >= LIMIT) break;
      if (chosen.has(row.raw_key)) continue;
      chosen.add(row.raw_key);
      rows.push(row);
    }
  }
  for (const row of rows) {
    // oxlint-disable-next-line no-await-in-loop -- Per-source leases and a three-source batch bound scheduled work.
    const item = await source(db, row.raw_key);
    if (!item) {
      // oxlint-disable-next-line no-await-in-loop -- Persist fixed failures so malformed metadata cannot starve later sources.
      await db
        .prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,failure_code,outcome,next_attempt_at,updated_at)
          VALUES(?,?,?,?,'held','invalid_source','unknown',?,?) ON CONFLICT(raw_key) DO UPDATE SET
          source_sha256=excluded.source_sha256,extraction_updated_at=excluded.extraction_updated_at,
          revision=excluded.revision,state='held',failure_code='invalid_source',rule_id=NULL,outcome='unknown',
          spam=NULL,next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at
          WHERE routing_dispatch_jobs.lease_until<=?`)
        .bind(
          row.raw_key,
          row.raw_sha256,
          row.updated_at,
          config.artifact.revision,
          now + 60_000,
          now,
          Date.now(),
        )
        .run();
      continue;
    }
    const token = crypto.randomUUID();
    // The job row and the compare-and-set lease in one round trip, before any
    // asynchronous classification or adapter work.
    // oxlint-disable-next-line no-await-in-loop -- Per-source leases allow urgent owners to avoid unrelated classifier work.
    const [, lease] = await db.batch([
      db
        .prepare(`INSERT OR IGNORE INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,updated_at)
        VALUES(?,?,?,?,'waiting',?)`)
        .bind(item.rawKey, item.rawSha256, item.extractionUpdatedAt, config.artifact.revision, now),
      db
        .prepare(
          `UPDATE routing_dispatch_jobs SET lease_token=?,lease_until=? WHERE raw_key=? AND lease_until<=?`,
        )
        .bind(token, Date.now() + LEASE, item.rawKey, Date.now()),
    ]);
    if (lease?.meta.changes !== 1) continue;
    processed++;
    try {
      // oxlint-disable-next-line no-await-in-loop -- Complete each lane's durable decision before advancing.
      await routeOne(env, db, config, token, item, runtime, budget);
    } catch {
      // oxlint-disable-next-line no-await-in-loop -- Poison metadata cannot starve later sources.
      await job(db, item, config.artifact.revision, "held", "processing_unavailable", now, token);
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- Release only the exact acquired source lease.
      await db
        .prepare(
          "UPDATE routing_dispatch_jobs SET lease_token=NULL,lease_until=0 WHERE raw_key=? AND lease_token=?",
        )
        .bind(item.rawKey, token)
        .run();
    }
  }
  // Each selected source now has a job row; a full pass that found fewer than LIMIT
  // left no source without a current job.
  if (sweep && window.full && uncovered < LIMIT)
    await closeScan(db, "routing_dispatch", fingerprint, window, now);
  return { status: "complete", processed };
}

/** The longest a hook waits in place for one retry to come due: an owner's quick retries
 * and a strict adapter's first backoffs, not a webhook's minutes. */
const RETRY_WAIT_LIMIT = 4000;
/** The earliest due time of a retryable offer of this source (or of one operation), or
 * null. */
async function dueRetry(db: Session, rawKey: string, operationId?: string): Promise<number | null> {
  const row = await db
    .prepare(`SELECT MIN(next_attempt_at) AS due FROM routing_dispatch_outbox WHERE raw_key=?
    AND state='retry' AND attempts<? AND (? IS NULL OR operation_id=?)`)
    .bind(rawKey, MAX_ATTEMPTS, operationId ?? null, operationId ?? null)
    .first<{ due: number | null }>();
  return row?.due ?? null;
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Immediate MIME-completion hook. An offer that got a guaranteed no-effect answer is
 * retried in place while it comes due within four seconds (an owner's 1, 2 and 4 second
 * retries, a strict adapter's first backoffs), independently of the five-minute repair
 * cadence; status reconciliation still precedes uncertain work. While another pass, such
 * as the offer at ingress, holds the source's lease, it waits up to four
 * seconds and looks again. */
export async function dispatchRoutingSource(
  env: RoutingDispatchEnvironment,
  rawKey: string,
  runtime: RoutingDispatchRuntime = {},
) {
  let result = await repairRoutingDispatch(env, runtime, rawKey);
  for (let retries = 0; retries < MAX_ATTEMPTS - 1; retries++) {
    if (result.status !== "complete") break;
    const db = env.MAIL_CATALOG.withSession("first-primary");
    let wait: number | null;
    if (result.processed === 0) {
      // This pass routed nothing. Only a source held by a short lease, such as the
      // offer at ingress, is worth waiting for; a Cron classification's lease
      // is not, and neither is a retry row no current pass picks up.
      // oxlint-disable-next-line no-await-in-loop -- Only when this pass routed nothing.
      const lease = await db
        .prepare("SELECT lease_until FROM routing_dispatch_jobs WHERE raw_key=? AND lease_until>?")
        .bind(rawKey, Date.now())
        .first<{ lease_until: number }>();
      const left = lease ? lease.lease_until - Date.now() : null;
      wait = left !== null && left <= INGRESS_LEASE ? Math.min(left, RETRY_WAIT_LIMIT) : null;
    } else {
      // oxlint-disable-next-line no-await-in-loop -- At most four brief waits after guaranteed no-effect answers.
      const due = await dueRetry(db, rawKey);
      wait = due === null ? null : due - (runtime.now?.() ?? Date.now());
    }
    if (wait === null || wait > RETRY_WAIT_LIMIT) break;
    // oxlint-disable-next-line no-await-in-loop -- Each wait is at most four seconds, with no detached work.
    await (runtime.sleep ?? sleep)(Math.max(0, wait));
    // oxlint-disable-next-line no-await-in-loop -- Retry the same durable operation/body, never blind replay of uncertainty.
    result = await repairRoutingDispatch(env, runtime, rawKey);
  }
  return result;
}

/** The metadata the router reads for a live mail, or null when it is not a complete
 * current live mail that may notify (src/push/mail-push.ts). With `auth`, `authDomain` is read
 * too, and `AuthDomainUnavailableError` is thrown when the original cannot be read. */
export async function liveRoutingMetadata(
  db: Session,
  rawKey: string,
  auth?: RoutingAuthEnvironment,
): Promise<{ metadata: RoutingMetadata; receivedAt: number | null } | null> {
  if (rawKey.startsWith(SMS_PREFIX)) return null;
  const item = await source(db, rawKey);
  if (item?.basis !== "mime") return null;
  const receivedAt = routingReceivedAt(item.receivedAt);
  if (!auth) return { metadata: item.metadata, receivedAt };
  const signals = await routingSignals(auth, item.rawKey, item.rawSha256);
  return {
    metadata: { ...item.metadata, authDomain: signals.authDomain, dmarc: signals.dmarc },
    receivedAt,
  };
}

/** A live mail as routing reads it, or null when it is not a complete current live mail
 * that may notify (src/routing/mail-observers.ts). */
export async function liveMailSource(db: Session, rawKey: string) {
  if (rawKey.startsWith(SMS_PREFIX)) return null;
  const item = await source(db, rawKey);
  return item?.basis === "mime" ? item : null;
}

/** The exclusive owners this live metadata would be offered to, in CEL priority order:
 * candidates with an enabled adoption and a provisioned adapter, as routeOne offers them.
 * Empty when none matches. */
export function ingressOwnerMatches(config: DispatchConfiguration, metadata: RoutingMetadata) {
  // Only the owners' candidates are read, and an owner's match has no expiry.
  const decision = config.router.evaluate(metadata, "live", null);
  if (decision.status !== "shadow") return [];
  return decision.candidates.flatMap((candidate) => {
    if (candidate.mode !== "exclusive") return [];
    // Only an enabled adoption has an owner.
    const owner = config.owners.find((entry) => entry.pluginId === candidate.pluginId);
    return owner ? [{ candidate, owner }] : [];
  });
}
type IngressMatch = ReturnType<typeof ingressOwnerMatches>[number];

export interface IngressOwnerOffer {
  config: DispatchConfiguration;
  rawKey: string;
  /** SHA-256 of the original bytes the metadata and text were read from. */
  rawSha256: string;
  metadata: RoutingMetadata;
  text: string | null;
  /** The decoded text and HTML parts and the original bytes, for an owner granted
   * `signIn` or `authenticatedDomain`. Without them such an owner is not offered the
   * mail here. */
  mail?: { text: string | null; html: string | null; raw: Uint8Array };
  /** No offer starts after this instant (epoch milliseconds). */
  deadline: number;
  /** Settles once the source is in the catalog, and rejects when it is not. Without it
   * the source is already there. */
  catalogued?: Promise<void>;
}
export type IngressOwnerResult =
  | { status: "inactive" | "not_live" | "no_owner" | "busy" | "input_unavailable" | "late" }
  | {
      status: "offered";
      result: Outbox["state"] | "held";
      /** Offers this call sent, and when the round that sent the first one started (epoch
       * milliseconds, 0 when none was sent). */
      sends: number;
      firstSentAt: number;
    };

/** One owner offer of a source at ingress, under the source's job lease: the lane state
 * and whether an offer left fumi, or `busy` while another pass holds the lease. */
async function ingressRound(
  env: RoutingDispatchEnvironment,
  db: Session,
  config: DispatchConfiguration,
  item: RoutingDispatchSource,
  match: IngressMatch,
  runtime: RoutingDispatchRuntime,
): Promise<{ state: Outbox["state"] | "held"; sent: boolean } | "busy"> {
  const now = runtime.now?.() ?? Date.now();
  const token = crypto.randomUUID();
  const { candidate, owner } = match;
  const lane = `owner:${candidate.pluginId}`;
  const operationId = await routingOperationId(item.rawKey, lane);
  const release = () =>
    db
      .prepare(
        "UPDATE routing_dispatch_jobs SET lease_token=NULL,lease_until=0 WHERE raw_key=? AND lease_token=?",
      )
      .bind(item.rawKey, token);
  // The job row, the lease and what the round reads under it, in one round trip: a mail
  // the owner waits for waits for each. One offer of at most the adapter
  // timeout, not a classification: a shorter lease than Cron's, so an interrupted round
  // does not keep the Workflow hook out for long.
  const [, lease, priorRows, laneRows] = await db.batch<Record<string, unknown>>([
    db
      .prepare(`INSERT OR IGNORE INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,updated_at)
      VALUES(?,?,?,?,'waiting',?)`)
      .bind(item.rawKey, item.rawSha256, item.extractionUpdatedAt, config.artifact.revision, now),
    db
      .prepare(
        `UPDATE routing_dispatch_jobs SET lease_token=?,lease_until=? WHERE raw_key=? AND lease_until<=?`,
      )
      .bind(token, Date.now() + INGRESS_LEASE, item.rawKey, Date.now()),
    // An outcome another pass already recorded for this source stands, as in routeOne.
    db
      .prepare(`SELECT state FROM routing_dispatch_outbox WHERE raw_key=?
      AND state IN ('handled','accepted','sending','uncertain')
      LIMIT 1`)
      .bind(item.rawKey),
    outboxRow(db, operationId),
  ]);
  if (lease?.meta.changes !== 1) return "busy";
  let released = false;
  try {
    const prior = priorRows?.results[0] as { state: Outbox["state"] } | undefined;
    if (prior) return { state: prior.state, sent: false };
    const budget = { remaining: 1 };
    const result = await attempt(
      env,
      db,
      config,
      token,
      item,
      lane,
      candidate.pluginId,
      owner.adapter,
      owner.offerFields,
      {
        pluginId: candidate.pluginId,
        manifestVersion: candidate.manifestVersion,
        manifestSha256: candidate.manifestSha256,
      },
      runtime,
      budget,
      undefined,
      undefined,
      undefined,
      (laneRows?.results[0] as Outbox | undefined) ?? null,
    );
    const state = typeof result === "string" ? result : "held";
    // The MIME Workflow routes the source again once it is extracted: this job's
    // extraction time (0) never matches an extraction's, so the hook and the full pass
    // select it. Only the owner lane's state is recorded here.
    // A lane that ended rejected or dead stays `waiting` too: the later pass runs
    // ordinary CEL rules and the classifier (ADR 0014 amendment).
    await db.batch([
      ...jobStatements(
        db,
        item,
        config.artifact.revision,
        state === "handled" ? "complete" : "waiting",
        state === "handled"
          ? null
          : state === "uncertain"
            ? "owner_uncertain"
            : state === "not_applicable"
              ? "owner_declined"
              : state === "held"
                ? "ingress_held"
                : ["dead", "rejected"].includes(state)
                  ? "owner_failed"
                  : "owner_pending",
        now,
        token,
        null,
        undefined,
        // An owner that handled it closes the source here: a completed SMS job is never
        // routed again (ADR 0017 item 7).
        state === "handled" ? lane : null,
      ),
      release(),
    ]);
    released = true;
    // Each claimed attempt takes one from the budget.
    return { state, sent: budget.remaining === 0 };
  } finally {
    if (!released) await release().run();
  }
}

/**
 * Offers live mail to its exclusive owners at receipt, without waiting for
 * the MIME Workflow (ADR 0012). The caller has catalogued the source and decoded its
 * metadata and text from the original bytes, whose SHA-256 must be the catalogued one.
 * It uses the same outbox, operation ID, leases, attempt expiry and claim fences as the
 * Workflow hook, so a later pass of the hook or Cron returns or retries the same frozen
 * offer. Owners are offered in priority order, moving on after `not_applicable`,
 * `rejected`, or guaranteed-no-effect `dead` (while `uncertain` stops further exclusive
 * offers); guaranteed no-effect answers are retried as soon as they are due, and no round
 * starts after `deadline`. Ordinary rules, the classifier and notifications are left to
 * the Workflow.
 */
export async function offerOwnerAtIngress(
  env: RoutingDispatchEnvironment,
  input: IngressOwnerOffer,
  runtime: RoutingDispatchRuntime = {},
): Promise<IngressOwnerResult> {
  runtime = snapshotRuntime(env, runtime);
  const { config } = input;
  const matches = ingressOwnerMatches(config, input.metadata);
  if (!matches.length) return { status: "no_owner" };
  await bindDestinationIdentity(config, transportFor(env, runtime));
  const db = env.MAIL_CATALOG.withSession("first-primary");
  // Observing dispatch needs no source, so it does not wait for the catalog commit.
  const [state] = await Promise.all([observe(db, config), input.catalogued]);
  if (state !== "active") return { status: "inactive" };
  // A new session: the one above may have started before the catalog commit it must see.
  const row = await env.MAIL_CATALOG.withSession("first-primary")
    .prepare(`SELECT s.raw_key,s.raw_sha256,s.received_at,s.receipt_snapshot,s.external_id
    FROM archive_sources s WHERE s.raw_key=? AND ${LIVE_SOURCE_SQL}`)
    .bind(input.rawKey)
    .first<FailedSourceRow>();
  if (!row || row.raw_sha256 !== input.rawSha256) return { status: "not_live" };
  const item: RoutingDispatchSource = {
    basis: "ingress",
    rawKey: row.raw_key,
    messageId: inboundMessageId(row.external_id),
    rawSha256: row.raw_sha256,
    extractionUpdatedAt: 0,
    receivedAt: row.received_at,
    metadata: input.metadata,
    metadataJson: "{}",
    bodyJsonKey: "",
    bodyTextKey: null,
    bodyHtmlKey: null,
    manifestKey: INGRESS_MANIFEST,
    envelope: trustedEnvelope(row),
    ingressText: input.text,
    ...(input.mail ? { ingressMail: input.mail } : {}),
  };
  return offerOwnersInOrder(
    env,
    db,
    config,
    item,
    matches,
    input.deadline,
    runtime,
    (fields) =>
      (!fields.includes("text") || input.text !== null) &&
      (!(fields.includes("signIn") || fields.includes("authenticatedDomain")) || !!input.mail),
  );
}

/** Offers a source to its matching exclusive owners in priority order, one round at a
 * time under the source's job lease, moving on after `not_applicable`, `rejected`, or
 * guaranteed-no-effect `dead` (while `uncertain` stops further exclusive offers). A
 * guaranteed no-effect answer is retried as soon as it is due; no round starts after
 * `deadline`. `available` says whether the source can carry an owner's granted fields:
 * an offer missing one would be refused for good under the operation ID the later
 * pass uses too, so that owner, and every one after it, is left to that pass. */
async function offerOwnersInOrder(
  env: RoutingDispatchEnvironment,
  db: Session,
  config: DispatchConfiguration,
  item: RoutingDispatchSource,
  matches: IngressMatch[],
  deadline: number,
  runtime: RoutingDispatchRuntime,
  available: (fields: readonly OfferField[]) => boolean,
): Promise<IngressOwnerResult> {
  let rounds = 0;
  let sends = 0;
  let firstSentAt = 0;
  let state: Outbox["state"] | "held" = "not_applicable";
  const done = (result: Outbox["state"] | "held"): IngressOwnerResult => ({
    status: "offered",
    result,
    sends,
    firstSentAt,
  });
  // Owners in priority order, as routeOne offers them: `not_applicable`, `rejected`, and
  // `dead` advance to the next owner; `uncertain` stops further exclusive offers.
  for (const match of matches) {
    const fields = match.owner.offerFields;
    if (!available(fields) || (fields.includes("envelope") && (!item.envelope || !item.receivedAt)))
      return rounds ? done(state) : { status: "input_unavailable" };
    // oxlint-disable-next-line no-await-in-loop -- Owners are offered one at a time, in priority order.
    const operationId = await routingOperationId(item.rawKey, `owner:${match.candidate.pluginId}`);
    for (;;) {
      const now = runtime.now?.() ?? Date.now();
      if (now > deadline) return rounds ? done(state) : { status: "late" };
      // oxlint-disable-next-line no-await-in-loop -- One offer per round; a retry waits for its due time.
      const round = await ingressRound(env, db, config, item, match, runtime);
      // Another pass holds the source: it carries on from the recorded state.
      if (round === "busy") return rounds ? done(state) : { status: "busy" };
      rounds++;
      state = round.state;
      if (round.sent) {
        sends++;
        firstSentAt ||= now;
      }
      if (state !== "retry") break;
      // oxlint-disable-next-line no-await-in-loop -- The due time this owner's retry recorded.
      const due = await dueRetry(db, item.rawKey, operationId);
      if (due === null || due > deadline) return done(state);
      // oxlint-disable-next-line no-await-in-loop -- Bounded by the deadline and the attempt budget.
      await (runtime.sleep ?? sleep)(Math.max(0, due - (runtime.now?.() ?? Date.now())));
    }
    if (state !== "not_applicable" && state !== "rejected" && state !== "dead") break;
  }
  return done(state);
}

/**
 * Offers a stored SMS to its exclusive owners right after the ingest endpoint stored it
 * (ADR 0014), with the same outbox, operation IDs, leases and fences as the scheduled
 * pass. Only owners whose manifest reads `channel` match an SMS, and only an SMS whose
 * line is known is offered. Ordinary rules, the classifier and notifications stay on
 * the scheduled pass: when no owner handles the SMS its job stays `waiting` and due.
 */
export async function offerSmsOwners(
  env: RoutingDispatchEnvironment,
  rawKey: string,
  runtime: RoutingDispatchRuntime = {},
): Promise<IngressOwnerResult> {
  runtime = snapshotRuntime(env, runtime);
  let config: DispatchConfiguration | null;
  try {
    config = await loadDispatchConfiguration(env);
  } catch {
    return { status: "inactive" };
  }
  if (!config?.artifact.enabled) return { status: "inactive" };
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const item = await smsSource(db, rawKey);
  if (!item?.envelope || !item.receivedAt) return { status: "no_owner" };
  const matches = ingressOwnerMatches(config, item.metadata);
  if (!matches.length) return { status: "no_owner" };
  await bindDestinationIdentity(config, transportFor(env, runtime));
  if ((await observe(db, config)) !== "active") return { status: "inactive" };
  return offerOwnersInOrder(
    env,
    db,
    config,
    item,
    matches,
    Date.parse(item.receivedAt) + SMS_OWNER_WINDOW,
    runtime,
    () => true,
  );
}
