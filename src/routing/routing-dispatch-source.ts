// What dispatch routes: a mail, a mail whose MIME processing failed, or an SMS, read from
// D1 as one shape, and the condition that it is still the current one.
import * as v from "valibot";
import { parseReceipt } from "../catalog/receipt-schema.ts";
import { inboundMessageId, SMS_MANIFEST } from "../shared/mail-record.ts";
import { readSignIn, signInFacts } from "../extraction/sign-in-reading.ts";
import type { SignInReading } from "../extraction/sign-in-reading.ts";
import {
  repliedIds,
  routingAnswersSentMail,
  routingSignals,
  routingSignIn,
} from "./routing-auth.ts";
import { FAILED_MANIFEST } from "./routing-outcome.ts";
import { ROUTING_LIMITS, routingReceivedAt } from "./routing.ts";
import type { FieldNeeds } from "./routing-fields.ts";
import { storedSignIn } from "./sign-in-offer.ts";
import type { RoutingAuthEnvironment } from "./routing-auth.ts";
import type { RoutingMetadata } from "./routing.ts";

export interface RoutingDispatchSource {
  /** What the source is routed on. `mime`: a complete current extraction. `failed`: its
   * MIME processing ended `failed` (ADR 0007); it is always notified, with no rules,
   * owners or classifier. `sms`: an SMS from the owner's phone (ADR 0010), routed like
   * mail by the same rules and classifier and notified the same way, and offered only to
   * owners whose manifest reads `channel` (ADR 0014).
   * `ingress`: live mail offered to an
   * exclusive owner at receipt, before MIME processing (ADR 0012); its
   * metadata and text come from the original bytes in memory, and its rows are fenced
   * on those bytes alone. */
  basis: "mime" | "failed" | "sms" | "ingress";
  rawKey: string;
  /** The `read_messages` ID of this live message, `mail_<ingestId>`, or the `read_messages` ID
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
  /** An `ingress` source's original bytes, for the sender check. */
  ingressRaw?: Uint8Array;
  /** The code and links fumi read in it, from the first time a match or an offer needed
   * them (`signInReading`). */
  signIn?: Promise<SignInReading | null>;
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

/** Live mail that may notify, with its original present. */
export const LIVE_SOURCE_SQL = `s.raw_state='present' AND s.source_kind='email_routing' AND s.notify_events=1`;

/** Complete current MIME sources of live mail that may notify. */
export const DISPATCH_SOURCE_SQL = `e.extractor_version='mime-v1' AND e.status='complete' AND ${LIVE_SOURCE_SQL} AND s.raw_sha256=e.raw_sha256`;

const COMPLETE_EXTRACTION_SQL = `EXISTS(SELECT 1 FROM mail_extractions x WHERE x.raw_key=s.raw_key
      AND x.extractor_version='mime-v1' AND x.status='complete' AND x.raw_sha256=s.raw_sha256)`;

/** Live mail whose MIME processing ended in failure (ADR 0007): its `mime-v1` job is
 * `failed` and it has no complete current extraction. A job still `pending` or `running`
 * is not an outcome yet, so it never notifies early. */
export const FAILED_SOURCE_SQL = `p.pipeline_version='mime-v1' AND p.state='failed' AND ${LIVE_SOURCE_SQL}
      AND s.raw_sha256 IS NOT NULL AND NOT ${COMPLETE_EXTRACTION_SQL}`;

/** Every R2 key of an SMS original starts with this (`src/sms/sms-ingest.ts`). */
export const SMS_PREFIX = "sms/";

/** The `manifest_key` of an owner row built at ingress (ADR 0012): there is no MIME
 * manifest yet. Its `extraction_updated_at` is 0. */
export const INGRESS_MANIFEST = "ingress-owner-v1";

/** Whether copies of the same message are looked at before this source notifies: an SMS
 * has none, and a failure notification says nothing about the message. */
export const hasCopies = (item: RoutingDispatchSource) =>
  item.basis !== "sms" && item.manifestKey !== FAILED_MANIFEST;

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

export interface FailedSourceRow {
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
export function trustedEnvelope(row: ReceiptRow): RoutingDispatchSource["envelope"] {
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

export async function source(
  db: D1DatabaseSession,
  rawKey: string,
): Promise<RoutingDispatchSource | null> {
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
export async function smsSource(
  db: D1DatabaseSession,
  rawKey: string,
): Promise<RoutingDispatchSource | null> {
  const row = await db
    .prepare(`SELECT ${SMS_SOURCE_COLUMNS} FROM sms_messages WHERE raw_key=?`)
    .bind(rawKey)
    .first<SmsSourceRow>();
  return row && smsItem(row);
}

export const SMS_SOURCE_COLUMNS = "sms_id,raw_key,raw_sha256,sender,line_number,body,received_at";
export interface SmsSourceRow {
  sms_id: string;
  raw_key: string;
  raw_sha256: string;
  sender: string;
  line_number: string | null;
  body: string;
  received_at: string;
}
export function smsItem(row: SmsSourceRow): RoutingDispatchSource {
  const reading = readSignIn({
    channel: "sms",
    subject: "",
    text: row.body,
    html: null,
    complete: true,
  });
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
      ...signInFacts(reading, null),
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
    signIn: Promise.resolve(reading),
  };
}

/** A live source whose MIME processing failed. It carries no message metadata: a
 * failure notification consults no rule, and no lane reads its content. */
async function failedSource(
  db: D1DatabaseSession,
  rawKey: string,
): Promise<RoutingDispatchSource | null> {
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

/** The condition, for job `j`, that the source routed is still the current one. A
 * complete extraction must still be the one read; a failure must still be the failed
 * job read, with no complete extraction since; an owner offer built at ingress needs only the
 * same original bytes; an SMS row must still hold the
 * same original bytes. */
export function sourceFence(item: RoutingDispatchSource): {
  sql: string;
  binds: (string | number)[];
} {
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

/** What fumi reads in the source's body, once for every match and offer of this pass.
 * `null` when it has none that can be read. */
export function signInReading(
  env: Pick<RoutingAuthEnvironment, "MAIL_ARCHIVE">,
  item: RoutingDispatchSource,
): Promise<SignInReading | null> {
  return (item.signIn ??=
    item.basis === "mime"
      ? storedSignIn(env.MAIL_ARCHIVE, {
          subject: item.metadata.subject,
          textKey: item.bodyTextKey,
          htmlKey: item.bodyHtmlKey,
        })
      : Promise.resolve(null));
}

/** The source's metadata with the fields in `needs` that are not in the message's headers.
 * Throws `AuthDomainUnavailableError` when the mail cannot be read for them now. The other
 * sources hold theirs from the start: an SMS has its text, and a mail at ingress is in
 * memory. */
export async function neededMetadata(
  env: RoutingAuthEnvironment,
  item: RoutingDispatchSource,
  needs: FieldNeeds,
  now?: number,
): Promise<RoutingMetadata> {
  if (item.basis !== "mime") return item.metadata;
  const { rawKey, rawSha256 } = item;
  const metadata = { ...item.metadata };
  if (needs.sender && metadata.authDomain === undefined) {
    const { authDomain, dmarc } = await routingSignals(env, rawKey, rawSha256, now);
    Object.assign(metadata, { authDomain, dmarc });
  }
  if (needs.signIn && metadata.hasCode === undefined)
    Object.assign(
      metadata,
      await routingSignIn(env, rawKey, rawSha256, { reading: () => signInReading(env, item) }, now),
    );
  if (needs.reply && metadata.answersSentMail === undefined)
    metadata.answersSentMail = await routingAnswersSentMail(
      env,
      rawKey,
      rawSha256,
      repliedIds(item.metadataJson),
      now,
    );
  return metadata;
}

/** A mail's receipt and what routing stored of it, as a query of many mails reads them from
 * `archive_sources`, `mail_extractions` and `routing_auth_domains`. */
export interface StoredFields extends ReceiptRow {
  metadata_json: string | null;
  auth_domain: string | null;
  dmarc: string | null;
  has_code: number | null;
  has_sign_in_link: number | null;
  sign_in_link_host: string | null;
  answers_sent_mail: number | null;
}

/** The fields of `neededMetadata` as far as they are stored; null when one that `needs`
 * names was never read. */
export function storedFields(row: StoredFields, needs: FieldNeeds) {
  if (
    (needs.sender && (row.auth_domain === null || row.dmarc === null)) ||
    (needs.signIn && row.has_code === null) ||
    // Stored only for a mail that could answer one.
    (needs.reply &&
      row.answers_sent_mail === null &&
      row.auth_domain !== "" &&
      repliedIds(row.metadata_json ?? "{}").length > 0)
  )
    return null;
  return {
    recipient: routingRecipient(row),
    authDomain: row.auth_domain ?? "",
    dmarc: row.dmarc ?? "",
    hasCode: row.has_code === 1,
    hasSignInLink: row.has_sign_in_link === 1,
    signInLinkHost: row.sign_in_link_host ?? "",
    answersSentMail: row.answers_sent_mail === 1,
  };
}

/** The metadata the router reads for a live mail, or null when it is not a complete
 * current live mail that may notify (src/plugins/web-push.ts). `auth` reads what its `needs`
 * name too, and `AuthDomainUnavailableError` is thrown when the original cannot be read. */
export async function liveRoutingMetadata(
  db: D1DatabaseSession,
  rawKey: string,
  auth: RoutingAuthEnvironment,
  needs: FieldNeeds,
): Promise<{ metadata: RoutingMetadata; receivedAt: number | null } | null> {
  const item = await liveMailSource(db, rawKey);
  return (
    item && {
      metadata: await neededMetadata(auth, item, needs),
      receivedAt: routingReceivedAt(item.receivedAt),
    }
  );
}

/** A live mail as routing reads it, or null when it is not a complete current live mail
 * that may notify (src/plugins/post-routing.ts). */
export async function liveMailSource(db: D1DatabaseSession, rawKey: string) {
  if (rawKey.startsWith(SMS_PREFIX)) return null;
  const item = await source(db, rawKey);
  return item?.basis === "mime" ? item : null;
}
