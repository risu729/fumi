import * as v from "valibot";
import { hasScope, type MailPrincipal } from "./principal.ts";
import {
  readMailSignInCandidates,
  SIGN_IN_LINK_COLUMNS,
  SIGN_IN_LINK_JOIN,
  signInLinkView,
} from "./sign-in-link-view.ts";
import type { SignInLinkRow } from "./sign-in-link-view.ts";
import { CONVERSION_LIMITS, ConversionBlocked, readVerified } from "./attachment-conversion-io.ts";
import { htmlToText } from "./html-text.ts";
import { senderAuthentication } from "./dkim.ts";
import {
  extractReservations,
  mayStateReservations,
  RESERVATION_LIMITS,
  type Reservation,
} from "./reservation.ts";
import { imageType } from "./mail-image.ts";
import { type MailAuth, readMailAuth } from "./mail-auth.ts";
import { bimiForMcp, bimiLogoPath, bimiLogoSql, readMailBimi } from "./bimi-view.ts";
import { isSmimeSignature, readMailSmime, smimeForMcp, smimeSignatureSql } from "./smime-view.ts";
import { labelled, mailOutcome } from "./mail-outcome.ts";
import {
  searchStates,
  searchOutcomes,
  type SearchState,
  type SearchOutcome,
} from "./search-values.ts";
import { readRuleLabels, type DispatchConfigurationSource } from "./routing-dispatch-config.ts";
import { objectPrefix } from "./object-prefix.ts";
import { truncateCodeUnits } from "./utf16.ts";
import { conversionPartId, DOWNLOAD_PART_BASE } from "./conversion-part.ts";
import { decodeWords } from "postal-mime";
import { CURRENT_IDENTITY_SQL, IDENTITY_VERSION } from "./mail-identity.ts";

export interface MailReadEnvironment {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
}

export class MailReadError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

interface MailRow {
  source_kind: "email_routing" | "gmail" | "mailbox_export";
  source_namespace: string;
  gmail_message_id: string | null;
  gmail_thread_id: string | null;
  gmail_internal_date: string | null;
  gmail_label_ids_json: string | null;
  gmail_imported_at: string | null;
  gmail_thread_anchor: string | null;
  pst_folder_json: string | null;
  pst_item_kind: string | null;
  pst_headers: string | null;
  pst_imported_at: string | null;
  /** The receipt's `forward.reason` of a live capture, such as `gmail_relay`. */
  forward_reason: string | null;
  /** The SMTP envelope sender of a live capture (MAIL FROM), `""` for a null one. */
  envelope_from: string | null;
  /** The SMTP envelope recipient of a live capture (RCPT TO): the address the mail was
   * delivered to, whatever its To header says. */
  envelope_to: string | null;
  external_id: string;
  raw_key: string;
  received_at: string | null;
  raw_size: number | null;
  status: string | null;
  failure_code: string | null;
  metadata_json: string | null;
  /** Header fields from the complete identity row of the current original, used when
   * no extraction metadata exists (ADR 0007). */
  header_subject: string | null;
  header_from: string | null;
  header_to_json: string | null;
  header_date: string | null;
  header_message_id: string | null;
  header_available: 0 | 1;
  attachments_json: string | null;
  /** The S/MIME signature part the mail hides (docs/smime.md); null when none. */
  smime_signature_sha256: string | null;
  body_json_key: string | null;
  body_text_key: string | null;
  body_html_key: string | null;
  extraction_current: 0 | 1;
  copy_group_id?: string | null;
  copies?: number;
}
interface Attachment {
  index: number;
  filename: string | null;
  mimeType: string;
  key: string;
  size: number;
  sha256: string;
  representation?: string;
  charset?: string | null;
  /** `Content-ID` as written, angle brackets included: `<logo@example.com>`. */
  contentId?: string | null;
}
/** A body text part too large for the body, kept as its bytes beside the attachments. */
function textPart(a: Attachment) {
  return a.representation === "mime-body-text-part"
    ? { body_text_part: true, charset: a.charset ?? null }
    : {};
}
/**
 * A mail_extractions row `e` is current for its archive_sources row `s` only while it is
 * complete and was extracted from the original the catalog holds now. Every reader of
 * derived content uses this, and it matches current_complete in mail-health.ts.
 */
export const CURRENT_EXTRACTION_SQL =
  "e.status='complete' AND s.raw_state='present' AND e.raw_sha256=s.raw_sha256";
const MAIL_COLUMNS = `s.external_id,s.raw_key,s.received_at,s.raw_size,s.source_kind,s.source_namespace,
 g.message_id AS gmail_message_id,g.thread_id AS gmail_thread_id,g.internal_date AS gmail_internal_date,
 g.label_ids_json AS gmail_label_ids_json,g.imported_at AS gmail_imported_at,
 (SELECT MIN(t.external_id) FROM gmail_messages gm JOIN archive_sources t ON t.raw_key=gm.raw_key
   WHERE t.source_kind='gmail' AND gm.account_namespace=g.account_namespace AND gm.thread_id=g.thread_id) AS gmail_thread_anchor,
 p.folder_json AS pst_folder_json,p.item_kind AS pst_item_kind,p.headers AS pst_headers,
 p.imported_at AS pst_imported_at,
 CASE WHEN s.source_kind='email_routing' AND json_valid(s.receipt_snapshot)
   THEN json_extract(s.receipt_snapshot,'$.forward.reason') END AS forward_reason,
 CASE WHEN s.source_kind='email_routing' AND json_valid(s.receipt_snapshot)
   AND json_type(s.receipt_snapshot,'$.envelope.from')='text'
   THEN json_extract(s.receipt_snapshot,'$.envelope.from') END AS envelope_from,
 CASE WHEN s.source_kind='email_routing' AND json_valid(s.receipt_snapshot)
   AND json_type(s.receipt_snapshot,'$.envelope.to')='text'
   THEN json_extract(s.receipt_snapshot,'$.envelope.to') END AS envelope_to,
 e.status,e.failure_code,e.metadata_json,e.attachments_json,e.body_json_key,e.body_text_key,
 e.body_html_key,
 CASE WHEN ${CURRENT_EXTRACTION_SQL} THEN 1 ELSE 0 END AS extraction_current,
 hi.subject AS header_subject,hi.from_address AS header_from,hi.to_json AS header_to_json,
 hi.header_date,hi.message_id AS header_message_id,
 CASE WHEN hi.raw_key IS NULL THEN 0 ELSE 1 END AS header_available,
 ${smimeSignatureSql("s")} AS smime_signature_sha256`;
const MAIL_JOINS = `LEFT JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.extractor_version='mime-v1'
 LEFT JOIN mail_identity hi ON hi.raw_key=s.raw_key AND hi.identity_version='${IDENTITY_VERSION}'
   AND hi.status='complete' AND s.raw_state='present' AND hi.raw_sha256=s.raw_sha256
 LEFT JOIN gmail_messages g ON g.raw_key=s.raw_key AND s.source_kind='gmail'
 LEFT JOIN pst_messages p ON p.raw_key=s.raw_key AND s.source_kind='mailbox_export'`;
const SELECT_MAIL = `SELECT ${MAIL_COLUMNS} FROM archive_sources s ${MAIL_JOINS}`;
/**
 * Copies of one message (ADR 0004) collapse after filters to one representative per
 * copy group: live capture first, then Gmail copies by earliest provider receipt time
 * (the account that received it first, before any forwarding hop), then mailbox exports
 * (ADR 0006: rebuilt MIME, whose delivery time is earlier than any Gmail receipt), then
 * external ID.
 * A thread read prefers the message it was asked for. Rows without a complete identity
 * row for their current, present original (as in CURRENT_EXTRACTION_SQL), or whose row
 * is newer than the snapshot, stand alone.
 * `copies` counts the originals of the group that matched the same filters.
 */
const SOURCE_RANK = "CASE source_kind WHEN 'email_routing' THEN 0 WHEN 'gmail' THEN 1 ELSE 2 END";
function collapsedSql(
  where: string,
  order: string,
  expand: boolean,
  options: { after?: string; preferRawKey?: boolean } = {},
) {
  const { after = "", preferRawKey = false } = options;
  return `WITH matched AS (SELECT s.rowid AS source_row,s.raw_key,s.source_kind,s.received_at,s.external_id,
   CASE WHEN i.rowid<=? AND ${CURRENT_IDENTITY_SQL} AND i.status='complete' AND s.raw_state='present' AND i.raw_sha256=s.raw_sha256 THEN i.group_id END AS copy_group_id
   FROM archive_sources s ${MAIL_JOINS} LEFT JOIN mail_identity i ON i.raw_key=s.raw_key WHERE ${where}),
 ranked AS (SELECT source_row,copy_group_id,
   ROW_NUMBER() OVER (PARTITION BY COALESCE(copy_group_id,'raw:'||raw_key)
     ORDER BY ${preferRawKey ? "CASE WHEN raw_key=? THEN 0 ELSE 1 END," : ""}${SOURCE_RANK},COALESCE(received_at,'~'),external_id) AS copy_rank,
   COUNT(*) OVER (PARTITION BY COALESCE(copy_group_id,'raw:'||raw_key)) AS copies FROM matched)
 SELECT ${MAIL_COLUMNS},r.copy_group_id,r.copies FROM ranked r JOIN archive_sources s ON s.rowid=r.source_row ${MAIL_JOINS}
 WHERE ${expand ? "1" : "r.copy_rank=1"}${after ? ` AND ${after}` : ""} ORDER BY ${order} LIMIT ?`;
}
const NEWEST_FIRST = "COALESCE(s.received_at,'') DESC,s.external_id DESC";
const OLDEST_FIRST = "COALESCE(s.received_at,'') ASC,s.external_id ASC";
/** Identity rows at or below this rowid group; the snapshot keeps pages consistent. */
async function identitySnapshot(env: MailReadEnvironment) {
  return (await env.MAIL_CATALOG.prepare(
    "SELECT COALESCE(MAX(rowid),0) AS maximum FROM mail_identity",
  ).first<{ maximum: number }>())!.maximum;
}
const LIMIT = 16_000;
function bodyPreview(value: string | null): string | null {
  if (value === null) return null;
  // Detach the small prefix: V8 slices can retain the entire multi-megabyte source string.
  return JSON.parse(JSON.stringify(truncateCodeUnits(value, LIMIT))) as string;
}
export const inboundMessageId = (id: string) => `mail_${id}`;
/** A public sent-record ID. Its suffix names a principal's outbound operation. */
export const SENT_ID = /^sent_[A-Za-z0-9_-]{1,200}$/;

function requireRead(principal: MailPrincipal) {
  if (!hasScope(principal, "mail:read")) throw new MailReadError("forbidden");
}
function externalId(id: string) {
  if (!/^mail_[a-zA-Z0-9-]{1,128}$/.test(id)) throw new MailReadError("invalid_message_id");
  return id.slice(5);
}
// The catalog key is (source_kind, source_namespace, external_id). Message IDs carry only
// the external ID, so never pick an arbitrary source when corrupt data shares one.
async function sourceRow<T>(env: MailReadEnvironment, sql: string, id: string) {
  const rows = (
    await env.MAIL_CATALOG.prepare(`${sql} WHERE s.external_id=? LIMIT 2`)
      .bind(externalId(id))
      .all<T>()
  ).results;
  if (!rows.length) throw new MailReadError("message_not_found");
  if (rows.length > 1) throw new MailReadError("message_conflict");
  return rows[0]!;
}
export async function resolveMailRawKey(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
) {
  requireRead(principal);
  return (await sourceRow<{ raw_key: string }>(env, "SELECT raw_key FROM archive_sources s", id))
    .raw_key;
}
const mailRow = (env: MailReadEnvironment, id: string) => sourceRow<MailRow>(env, SELECT_MAIL, id);
/** Derived content is available only while it was extracted from the present original. */
const extractionCurrent = (row: MailRow) => row.extraction_current === 1;
function resourceUri(base: string, id: string, kind: string) {
  return new URL(`/api/mail/${encodeURIComponent(id)}/${kind}`, base).href;
}
/** Extraction metadata, or else the header fields of the identity row: a mail whose
 * extraction is pending, blocked or failed still shows its subject and sender
 * (ADR 0007). The header subject has its encoded words decoded here. */
function metadata(row: MailRow): {
  metadata: Record<string, unknown> | null;
  metadata_source: "mime" | "headers" | null;
} {
  if (row.metadata_json)
    return {
      metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
      metadata_source: "mime",
    };
  if (!row.header_available) return { metadata: null, metadata_source: null };
  return {
    metadata: {
      subject: row.header_subject === null ? null : decodeWords(row.header_subject),
      from: row.header_from === null ? null : { address: row.header_from },
      to: (JSON.parse(row.header_to_json ?? "[]") as string[]).map((address) => ({ address })),
      date: row.header_date,
      messageId: row.header_message_id,
    },
    metadata_source: "headers",
  };
}
function summary(row: MailRow) {
  return {
    id: inboundMessageId(row.external_id),
    thread_id: inboundMessageId(row.gmail_thread_anchor ?? row.external_id),
    received_at: row.received_at,
    // A PST original keeps its folder in provenance, not as a label (ADR 0006).
    label_ids:
      row.source_kind === "gmail"
        ? (JSON.parse(row.gmail_label_ids_json ?? "[]") as string[])
        : row.source_kind === "mailbox_export"
          ? []
          : ["INBOX"],
    provenance: {
      source_kind: row.source_kind,
      source_namespace: row.source_namespace,
      ...(row.source_kind === "gmail"
        ? {
            message_id: row.gmail_message_id,
            thread_id: row.gmail_thread_id,
            internal_date: row.gmail_internal_date,
            imported_at: row.gmail_imported_at,
            smtp_envelope_available: false,
          }
        : row.source_kind === "mailbox_export"
          ? {
              // Folder names are the mailbox's own, untrusted and possibly localized.
              folder: row.pst_folder_json ? (JSON.parse(row.pst_folder_json) as string[]) : null,
              item_kind: row.pst_item_kind,
              // "synthesized": the converter built the headers from item properties.
              headers: row.pst_headers,
              imported_at: row.pst_imported_at,
              mime_rebuilt: true,
              smtp_envelope_available: false,
            }
          : row.forward_reason === "gmail_relay"
            ? { via: "gmail_forwarding" }
            : {}),
    },
    size_estimate: row.raw_size,
    extraction: { status: row.status ?? "pending", failure_code: row.failure_code },
    ...metadata(row),
    ...copyFields(row),
  };
}
/** Present only on collapsed reads: the copy group and how many originals it has. */
function copyFields(row: MailRow): { group_id?: string | null; copies?: number } {
  return row.copies === undefined
    ? {}
    : { group_id: row.copy_group_id ?? null, copies: row.copies };
}
/**
 * What Cloudflare recorded when it received a live mail: the SMTP envelope sender and
 * recipient, and its verdict with the server it took the mail from. For mail Gmail
 * forwarded (provenance.via), all are of that delivery. Null for imported mail.
 */
async function receipt(
  row: MailRow,
  authentication: Promise<MailAuth | null>,
  bimi: Promise<ReturnType<typeof bimiForMcp>>,
  smime: Promise<ReturnType<typeof smimeForMcp>>,
) {
  return {
    envelope_from: row.envelope_from,
    envelope_to: row.envelope_to,
    authentication: await authentication,
    bimi: await bimi,
    smime: await smime,
  };
}
/**
 * The S/MIME record of a mail, live or imported (docs/smime.md). Never rejects: the mail
 * reads without it, and the log gets the error's name only.
 */
function mailSmime(env: MailReadEnvironment, row: MailRow) {
  return readMailSmime(env.MAIL_CATALOG, row.raw_key).catch((error: unknown) => {
    console.error(
      JSON.stringify({
        event: "mail_smime_read_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return null;
  });
}
/** The parts a reader sees: all but the S/MIME signature part fumi checked (ADR 0024). */
function shownParts<T extends { mimeType: string; sha256: string }>(row: MailRow, entries: T[]) {
  return entries.filter((entry) => !isSmimeSignature(entry, row.smime_signature_sha256));
}
/**
 * The active rules' labels, read at most once for all the mail of one request, and only
 * when a mail needs them. Never rejects (`readRuleLabels`).
 */
export function ruleLabelReader(env: DispatchConfigurationSource) {
  let labels: Promise<Map<string, string>> | undefined;
  return () => (labels ??= readRuleLabels(env));
}
export type RuleLabels = ReturnType<typeof ruleLabelReader>;
/**
 * What the routing did with a live mail, as the web client's list says it: no match
 * expression, so `mail:read` sees it. Null for imported mail and while no job exists,
 * or when the record says nothing (`mailOutcome`). Never rejects.
 */
async function routingOutcome(row: RoutingRow, labels: RuleLabels) {
  return row.source_kind === "email_routing" ? recordedOutcome(row, labels) : null;
}
/** The same for any row that `ROUTING_JOINS` joined: a live mail's or an SMS's. */
export async function recordedOutcome(
  row: Parameters<typeof routingRecord>[0],
  labels: RuleLabels,
) {
  const record = routingRecord(row);
  const outcome = record ? mailOutcome(record) : null;
  // The labels are read only for an outcome a rule decided.
  return outcome?.rule ? labelled(outcome, await labels()) : outcome;
}
/**
 * The BIMI record of a live mail (docs/bimi.md); null for imports. Never rejects: the mail
 * reads without it, and the log gets the error's name only.
 */
function mailBimi(env: MailReadEnvironment, row: MailRow) {
  return row.source_kind === "email_routing"
    ? readMailBimi(env.MAIL_CATALOG, row.raw_key).catch((error: unknown) => {
        console.error(
          JSON.stringify({
            event: "mail_bimi_read_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return null;
      })
    : Promise.resolve(null);
}
export async function readMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  format: "full" | "minimal" | "metadata" | "raw" = "full",
  base = "https://fumi.invalid",
  labels: RuleLabels = ruleLabelReader(env),
) {
  requireRead(principal);
  if (format === "minimal" || format === "raw") {
    const data = summary(await mailRow(env, id));
    return format === "minimal"
      ? { ...data, metadata: undefined, metadata_source: undefined }
      : { ...data, raw: { file_uri: resourceUri(base, id, "raw"), inline: false } };
  }
  // Full and metadata also say what the routing did, from the list's columns.
  const row = await sourceRow<RoutingRow>(
    env,
    `SELECT ${MAIL_COLUMNS},${ROUTING_COLUMNS} FROM archive_sources s ${MAIL_JOINS} ${ROUTING_JOINS}`,
    id,
  );
  const data = summary(row);
  // Read beside the body; they never reject.
  const authentication = readMailAuth(env.MAIL_ARCHIVE, row);
  const bimi = mailBimi(env, row).then(bimiForMcp);
  const smime = mailSmime(env, row).then(smimeForMcp);
  const outcome = routingOutcome(row, labels);
  if (format === "metadata")
    return {
      ...data,
      ...(await receipt(row, authentication, bimi, smime)),
      routing_outcome: await outcome,
    };
  const attachmentRows = row.attachments_json
    ? shownParts(row, JSON.parse(row.attachments_json) as Attachment[])
    : [];
  const attachments = attachmentRows.map((a) => ({
    attachment_id: `part_${a.index}`,
    filename: a.filename,
    mime_type: a.mimeType,
    ...textPart(a),
    size: a.size,
    sha256: a.sha256,
    read_attachment_supported: extractionCurrent(row),
  }));
  const conversionRows = extractionCurrent(row)
    ? await attachmentConversionCoverage(env, row.raw_key, id, base)
    : [];
  const attachmentsWithCoverage = attachments.map((a) => ({
    ...a,
    conversion: conversionRows.find((c) => c.attachment_id === a.attachment_id) ?? {
      state: "not_enabled_or_pending",
    },
  }));
  const downloads = extractionCurrent(row)
    ? (await mailDownloads(env, row.raw_key)).map((d) => downloadView(d, id, base, conversionRows))
    : [];
  if (!extractionCurrent(row) || !row.body_json_key)
    return {
      ...data,
      ...(await receipt(row, authentication, bimi, smime)),
      routing_outcome: await outcome,
      attachments: attachmentsWithCoverage,
      downloads,
      content: null,
      content_truncated: false,
    };
  const object = await env.MAIL_ARCHIVE.get(row.body_json_key);
  if (!object) throw new MailReadError("content_unavailable");
  if (object.size > 8 * 1024 * 1024) {
    await object.body.cancel();
    throw new MailReadError("content_unavailable");
  }
  const body = await object.json<{ text: string | null; html: string | null }>();
  const content = {
    text: bodyPreview(body.text),
    html: bodyPreview(body.html),
  };
  const truncated = (body.text?.length ?? 0) > LIMIT || (body.html?.length ?? 0) > LIMIT;
  return {
    ...data,
    ...(await receipt(row, authentication, bimi, smime)),
    routing_outcome: await outcome,
    attachments: attachmentsWithCoverage,
    downloads,
    content,
    content_truncated: truncated,
    ...(truncated ? { extraction_file_uri: resourceUri(base, id, "body") } : {}),
  };
}
/** One selected raster image per MCP response, before base64 encoding. */
export const MCP_IMAGE_BYTES = 4 * 1024 * 1024;

async function attachmentImage(env: MailReadEnvironment, item: Attachment) {
  if (item.size > MCP_IMAGE_BYTES) throw new MailReadError("image_too_large");
  if (!imagePart(item)) throw new MailReadError("image_not_supported");
  const bytes = await readVerified(
    env.MAIL_ARCHIVE,
    item.key,
    item.sha256,
    MCP_IMAGE_BYTES,
    item.size,
  ).catch(() => {
    throw new MailReadError("content_unavailable");
  });
  // The headers and filename are untrusted. Never pass their MIME type to the client decoder.
  const type = imageType(bytes);
  if (!type || !INLINE_TYPES.has(type)) throw new MailReadError("image_not_supported");
  return { image_mime_type: type, image_bytes: bytes };
}

export async function readMailAttachment(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  args: {
    message_id: string;
    attachment_id?: string | undefined;
    filename?: string | undefined;
    include_image?: boolean | undefined;
  },
  base: string,
) {
  requireRead(principal);
  const row = await mailRow(env, args.message_id);
  if (!extractionCurrent(row)) throw new MailReadError("extraction_incomplete");
  const link = linkIndex(args.attachment_id);
  if (link !== null) {
    if (args.include_image) throw new MailReadError("image_not_supported");
    const download = (await mailDownloads(env, row.raw_key, link))[0];
    if (download?.state !== "fetched") throw new MailReadError("attachment_not_found");
    const view = downloadView(
      download,
      args.message_id,
      base,
      await attachmentConversionCoverage(env, row.raw_key, args.message_id, base),
    );
    return {
      message_id: args.message_id,
      attachment_id: view.download_id,
      filename: download.filename,
      mime_type: download.mime_type ?? "application/octet-stream",
      size: download.size,
      sha256: download.sha256,
      file_uri: resourceUri(base, args.message_id, `attachments/${view.download_id}`),
      content_truncated: false,
      conversion: "conversion" in view ? view.conversion : { state: "not_enabled_or_pending" },
      download: { url: download.url, final_url: download.final_url, fetched_at: view.fetched_at },
    };
  }
  const entries = JSON.parse(row.attachments_json ?? "[]") as Attachment[];
  if (!args.attachment_id && !args.filename)
    throw new MailReadError("attachment_selector_required");
  const matches = entries.filter((a) =>
    args.attachment_id ? `part_${a.index}` === args.attachment_id : a.filename === args.filename,
  );
  if (matches.length !== 1)
    throw new MailReadError(matches.length ? "ambiguous_filename" : "attachment_not_found");
  const item = matches[0]!;
  const conversion = (
    await attachmentConversionCoverage(env, row.raw_key, args.message_id, base)
  ).find((c) => c.attachment_id === `part_${item.index}`) ?? { state: "not_enabled_or_pending" };
  return {
    message_id: args.message_id,
    attachment_id: `part_${item.index}`,
    filename: item.filename,
    mime_type: item.mimeType,
    ...textPart(item),
    size: item.size,
    sha256: item.sha256,
    file_uri: resourceUri(base, args.message_id, `attachments/part_${item.index}`),
    ...(args.include_image ? await attachmentImage(env, item) : {}),
    content_truncated: false,
    conversion,
  };
}

async function attachmentConversionCoverage(
  env: MailReadEnvironment,
  rawKey: string,
  id: string,
  base: string,
) {
  const rows = (
    await env.MAIL_CATALOG.prepare(
      `SELECT a.part_index,a.state,a.failure_code,a.representation,a.result_sha256,a.result_size,a.provenance_json FROM attachment_conversions a JOIN mail_extractions e ON e.raw_key=a.raw_key AND e.manifest_key=a.manifest_key AND e.status='complete' WHERE a.raw_key=? ORDER BY a.part_index`,
    )
      .bind(rawKey)
      .all<{
        part_index: number;
        state: string;
        failure_code: string | null;
        representation: string | null;
        result_sha256: string | null;
        result_size: number | null;
        provenance_json: string | null;
      }>()
  ).results;
  return rows.map((row) => ({
    attachment_id: conversionPartId(row.part_index),
    state: row.state,
    failure_code: row.failure_code,
    representation: row.representation,
    ...(row.state === "complete"
      ? {
          sha256: row.result_sha256,
          size: row.result_size,
          file_uri: resourceUri(
            base,
            id,
            `conversions/${conversionPartId(row.part_index)}/${row.result_sha256}`,
          ),
          members: conversionMembers(row.provenance_json).map((member) => ({
            index: member.index,
            filename: member.filename ?? null,
            sha256: member.sha256,
            size: member.size,
            status: member.status,
            file_uri: resourceUri(
              base,
              id,
              `conversions/${conversionPartId(row.part_index)}/${row.result_sha256}/members/${member.index}/${member.sha256}`,
            ),
          })),
        }
      : {}),
  }));
}
/** `link_<n>`: the file downloaded from the mail's link candidate n (ADR 0023), or null. */
export function linkIndex(id: string | undefined): number | null {
  const match = id ? /^link_(0|[1-9][0-9]?)$/.exec(id) : null;
  const index = match ? Number(match[1]) : Number.NaN;
  return index < 64 ? index : null;
}
interface DownloadRow {
  link_index: number;
  url: string;
  state: string;
  outcome: string | null;
  final_url: string | null;
  object_key: string | null;
  sha256: string | null;
  size: number | null;
  mime_type: string | null;
  filename: string | null;
  expires_at: string | null;
  fetched_at: number | null;
}
/** The links a model selected in this mail and what fetching each gave (ADR 0023). */
async function mailDownloads(env: MailReadEnvironment, rawKey: string, index?: number) {
  return (
    await env.MAIL_CATALOG.prepare(
      `SELECT link_index,url,state,outcome,final_url,object_key,sha256,size,mime_type,filename,expires_at,fetched_at FROM mail_link_downloads WHERE raw_key=?${index === undefined ? "" : " AND link_index=?"} ORDER BY link_index`,
    )
      .bind(rawKey, ...(index === undefined ? [] : [index]))
      .all<DownloadRow>()
  ).results;
}
/** A selected link as read_email shows it: the full URL (ADR 0023 decision 7), its state
 * and, once fetched, the stored file and its conversion. */
function downloadView(
  row: DownloadRow,
  id: string,
  base: string,
  conversions: { attachment_id: string }[],
) {
  const downloadId = `link_${row.link_index}`;
  return {
    download_id: downloadId,
    url: row.url,
    state: row.state,
    outcome: row.outcome,
    expires_at: row.expires_at,
    ...(row.state === "fetched"
      ? {
          final_url: row.final_url,
          filename: row.filename,
          mime_type: row.mime_type ?? "application/octet-stream",
          size: row.size,
          sha256: row.sha256,
          fetched_at: row.fetched_at === null ? null : new Date(row.fetched_at).toISOString(),
          file_uri: resourceUri(base, id, `attachments/${downloadId}`),
          conversion: conversions.find((c) => c.attachment_id === downloadId) ?? {
            state: "not_enabled_or_pending",
          },
        }
      : {}),
  };
}
interface ConversionMember {
  index: number;
  filename?: string;
  key: string;
  sha256: string;
  size: number;
  status: string;
}
function conversionMembers(json: string | null): ConversionMember[] {
  return json ? ((JSON.parse(json) as { members?: ConversionMember[] }).members ?? []) : [];
}

export async function readAttachmentConversion(
  request: Request,
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  part: string,
  sha: string,
  member?: { index: number; sha: string },
) {
  requireRead(principal);
  if (request.method !== "GET") throw new MailReadError("method_not_allowed");
  const link = linkIndex(part);
  if (
    (link === null && !/^part_(?:[0-9]|[12][0-9]|3[01])$/.test(part)) ||
    !/^[a-f0-9]{64}$/.test(sha)
  )
    throw new MailReadError("content_unavailable");
  const source = await mailRow(env, id);
  if (!extractionCurrent(source)) throw new MailReadError("content_unavailable");
  const row = await env.MAIL_CATALOG.prepare(
    `SELECT a.result_key,a.result_size,a.source_sha256,a.provenance_json FROM attachment_conversions a JOIN mail_extractions e ON e.raw_key=a.raw_key AND e.manifest_key=a.manifest_key AND e.status='complete' WHERE a.raw_key=? AND a.part_index=? AND a.state='complete' AND a.result_sha256=?`,
  )
    .bind(source.raw_key, link === null ? Number(part.slice(5)) : DOWNLOAD_PART_BASE + link, sha)
    .first<{
      result_key: string;
      result_size: number;
      source_sha256: string;
      provenance_json: string;
    }>();
  // The original is the attachment, or the fetched download, the conversion was made from.
  const original =
    link === null
      ? (JSON.parse(source.attachments_json ?? "[]") as Attachment[]).find(
          (a) => `part_${a.index}` === part,
        )
      : (await mailDownloads(env, source.raw_key, link)).find((d) => d.state === "fetched");
  if (!row || !original || original.sha256 !== row.source_sha256)
    throw new MailReadError("content_unavailable");
  const selected = member
    ? conversionMembers(row.provenance_json).find(
        (entry) => entry.index === member.index && entry.sha256 === member.sha,
      )
    : { key: row.result_key, sha256: sha, size: row.result_size };
  if (!selected) throw new MailReadError("content_unavailable");
  let bytes;
  try {
    bytes = await readVerified(
      env.MAIL_ARCHIVE,
      selected.key,
      selected.sha256,
      // A ZIP member or a decrypted PDF can be as large as its source.
      CONVERSION_LIMITS.sourceBytes,
      selected.size,
    );
  } catch {
    throw new MailReadError("content_unavailable");
  }
  return new Response(bytes, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": "attachment",
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Fumi-Representation": "derived",
      "X-Fumi-Original-SHA256": row.source_sha256,
    },
  });
}

/** The headers of every mail file: saved, never shown, sniffed, cached or run. */
export const DOWNLOAD_HEADERS = {
  "Content-Disposition": "attachment",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
} as const;

/** The stored file of a part_N attachment or a fetched link_N download, or null. */
async function storedFile(env: MailReadEnvironment, row: MailRow, attachmentId: string) {
  const link = linkIndex(attachmentId);
  if (link === null) {
    const entries = JSON.parse(row.attachments_json ?? "[]") as Attachment[];
    return entries.find((a) => `part_${a.index}` === attachmentId) ?? null;
  }
  const download = (await mailDownloads(env, row.raw_key, link))[0];
  // A fetched row always has its key, size and hash.
  return download?.state === "fetched"
    ? {
        key: download.object_key!,
        filename: download.filename,
        mimeType: download.mime_type ?? "application/octet-stream",
        size: download.size!,
        sha256: download.sha256!,
      }
    : null;
}

/** Where the bytes of a part_N attachment or a fetched link_N download are stored. */
export async function readAttachmentFile(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  messageId: string,
  attachmentId: string,
) {
  requireRead(principal);
  const row = await mailRow(env, messageId);
  if (!extractionCurrent(row)) throw new MailReadError("extraction_incomplete");
  const file = await storedFile(env, row, attachmentId);
  if (!file) throw new MailReadError("attachment_not_found");
  return file;
}

export async function readMailResource(
  request: Request,
  env: MailReadEnvironment,
  principal: MailPrincipal,
  messageId: string,
  kind: "raw" | "body" | "text" | "attachment",
  attachmentId?: string,
): Promise<Response> {
  requireRead(principal);
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  const row = await mailRow(env, messageId);
  // The original stays downloadable; derived files only while the extraction is current.
  if (kind !== "raw" && !extractionCurrent(row)) throw new MailReadError("content_unavailable");
  let key: string | null =
    kind === "raw"
      ? row.raw_key
      : kind === "body"
        ? row.body_json_key
        : kind === "text"
          ? row.body_text_key
          : null;
  if (kind === "attachment" && attachmentId)
    key = (await storedFile(env, row, attachmentId))?.key ?? null;
  if (!key) throw new MailReadError("content_unavailable");
  // HEAD needs only the size, so it never opens the object body.
  const body = request.method === "HEAD" ? null : await env.MAIL_ARCHIVE.get(key);
  const object = body ?? (request.method === "HEAD" ? await env.MAIL_ARCHIVE.head(key) : null);
  if (!object) throw new MailReadError("content_unavailable");
  return new Response(body?.body ?? null, {
    headers: {
      ...DOWNLOAD_HEADERS,
      "Content-Type": kind === "body" ? "application/json" : "application/octet-stream",
      "Content-Length": String(object.size),
    },
  });
}

export interface SearchArgs {
  archive_source?: "all" | "gmail" | "email_routing" | "mailbox_export" | undefined;
  query?: string | undefined;
  max_results?: number | undefined;
  next_page_token?: string | undefined;
  label_ids?: string[] | null | undefined;
  expand_copies?: boolean | undefined;
}
interface Cursor {
  /** 2 since fumi-sent mail joined the search; earlier tokens are rejected. */
  version: 2;
  snapshot: number;
  /** mail_identity rowid snapshot; copy groups are fixed for the whole traversal. */
  groups: number;
  /** The largest outbound_operations rowid of this principal when the search started. */
  sent: number;
  /** Order key of the last result: its time as an ISO string ('' for none) and public ID. */
  beforeTime: string;
  beforeId: string;
  query: string;
}
function encodeCursor(cursor: Cursor) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(cursor))));
}
function decodeCursor(value: string): Cursor {
  try {
    const cursor = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        Uint8Array.from(atob(value), (character) => character.charCodeAt(0)),
      ),
    ) as Cursor;
    if (
      cursor.version !== 2 ||
      [cursor.snapshot, cursor.groups, cursor.sent].some(
        (rowid) => !Number.isSafeInteger(rowid) || rowid < 0,
      ) ||
      typeof cursor.beforeTime !== "string" ||
      typeof cursor.beforeId !== "string" ||
      !/^(?:mail|sent)_/.test(cursor.beforeId) ||
      typeof cursor.query !== "string"
    )
      throw new Error();
    return cursor;
  } catch {
    throw new MailReadError("invalid_page_token");
  }
}
/** D1 binds at most 100 parameters per statement. */
const D1_BOUND_PARAMETERS = 100;
/**
 * The most parameters a caller binds besides the parsed filters. search_emails binds at
 * most 32 in its archive collapse (two snapshots, archive source, 20 for labels, two key
 * lists, three for the cursor, three for the walk's last row, limit), 28 in its archive
 * walk (snapshot, archive source twice, 20 for labels, four for the cursor, limit) and 7
 * in its sent statement (principal, snapshot, four for the cursor, limit), and
 * search_mail_content 4 in its sent statement (phrase, principal, cursor, limit) and 3 in
 * its archive statement. Kept at 33 so `MAX_SEARCH_FILTERS` stays 33.
 */
const CALLER_BOUND_PARAMETERS = 33;
/**
 * Each filter binds at most two values: a from:, to: or subject: value with uppercase
 * non-ASCII, in the archive and the sent statement alike, and after: or before: in the
 * archive walk, which also bounds the walk by it, and rfc822msgid: (two forms). in:,
 * is:, outcome: and -outcome: bind none.
 */
export const MAX_SEARCH_FILTERS = Math.floor((D1_BOUND_PARAMETERS - CALLER_BOUND_PARAMETERS) / 2);
/**
 * Joins filters as a balanced AND tree. A flat `a AND b AND c` chain nests one level per
 * filter, and D1 rejects expression trees deeper than 100 next to the callers' own clauses.
 */
function balancedAnd(clauses: string[]): string {
  if (clauses.length === 1) return clauses[0]!;
  const middle = Math.ceil(clauses.length / 2);
  return `(${balancedAnd(clauses.slice(0, middle))} AND ${balancedAnd(clauses.slice(middle))})`;
}
type SearchFilter =
  | { kind: "text"; field: "from" | "to" | "subject"; needles: string[] }
  | { kind: "date"; operator: "after" | "before"; value: string }
  | { kind: "attachment" }
  | { kind: "mailbox"; label: "INBOX" | "SENT" }
  | { kind: "state"; values: readonly SearchState[] }
  | { kind: "outcome"; values: readonly SearchOutcome[]; negated: boolean }
  /** `is:spam` (true) and `-is:spam` (false): the decision's spam flag (ADR 0021). */
  | { kind: "spam"; value: boolean }
  | { kind: "message_id"; ids: string[] };
const MAILBOXES: Record<string, "INBOX" | "SENT"> = { inbox: "INBOX", sent: "SENT" };
/** `in:` is accepted only where sent mail is searched: search_emails, search_email_ids
 * and search_mail_content. */
function parseSearchFilters(query: string, mailbox: boolean): SearchFilter[] {
  if (query.length > 1000) throw new MailReadError("query_too_long");
  const tokens = query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  if (tokens.join(" ").replaceAll(" ", "") !== query.replace(/\s/g, ""))
    throw new MailReadError("unsupported_query");
  if (tokens.length > MAX_SEARCH_FILTERS) throw new MailReadError("query_too_long");
  return tokens.map((token): SearchFilter => {
    // The negated operators: mail whose decision is not marked as spam, and live mail
    // whose routing result is not the one named. Like is:, a value may be quoted and in
    // any case.
    if (/^-is:(?:[Ss][Pp][Aa][Mm]|"[Ss][Pp][Aa][Mm]")$/.test(token))
      return { kind: "spam", value: false };
    const negated = token.startsWith("-outcome:");
    const match = /^(from|to|subject|after|before|has|in|is|outcome|rfc822msgid):(.+)$/.exec(
      negated ? token.slice(1) : token,
    );
    if (!match) throw new MailReadError("unsupported_query");
    const [, operator, raw] = match;
    const value = raw!.replace(/^"(.*)"$/, "$1");
    if (operator === "in") {
      const label =
        mailbox && Object.hasOwn(MAILBOXES, value.toLowerCase())
          ? MAILBOXES[value.toLowerCase()]
          : undefined;
      if (!label) throw new MailReadError("unsupported_query");
      return { kind: "mailbox", label };
    }
    if (operator === "has") {
      if (value !== "attachment") throw new MailReadError("unsupported_query");
      return { kind: "attachment" };
    }
    if (operator === "is") {
      if (value.toLowerCase() === "spam") return { kind: "spam", value: true };
      const values = searchStates(value);
      if (!values) throw new MailReadError("unsupported_query");
      return { kind: "state", values };
    }
    if (operator === "outcome") {
      const values = searchOutcomes(value);
      if (!values) throw new MailReadError("unsupported_query");
      return { kind: "outcome", values, negated };
    }
    if (operator === "rfc822msgid") {
      // Extraction keeps the header as written, normally in angle brackets; match the
      // value as given and in brackets, as Gmail's rfc822msgid: takes either.
      const id = value.replace(/^<(.*)>$/, "$1");
      if (!/^[^\s<>]{1,998}$/.test(id)) throw new MailReadError("unsupported_query");
      return { kind: "message_id", ids: [`<${id}>`, id] };
    }
    if (operator === "after" || operator === "before") {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        Number.isNaN(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value
      )
        throw new MailReadError("invalid_search_date");
      return { kind: "date", operator, value };
    }
    // SQLite LOWER() folds ASCII only, so match non-ASCII as written and, when that
    // differs, also in lowercase (the form earlier versions matched). Neither needle has
    // ASCII uppercase, as the LOWER() column has none.
    const needles = [
      ...new Set([value.replace(/[A-Z]/g, (letter) => letter.toLowerCase()), value.toLowerCase()]),
    ];
    return { kind: "text", field: operator as "from" | "to" | "subject", needles };
  });
}
/** instr() rather than LIKE: D1 rejects LIKE patterns over 50 bytes, and a value has no
 * wildcards to escape. */
const containsAny = (column: string, needles: string[]) =>
  `(${needles.map(() => `instr(${column},?)>0`).join(" OR ")})`;
const gmailLabel = (label: "INBOX" | "SENT") =>
  `(+s.source_kind='gmail' AND EXISTS(SELECT 1 FROM json_each(COALESCE(g.label_ids_json,'[]')) WHERE value='${label}'))`;
/**
 * Imported sent mail that carries no Gmail API label: a Takeout message whose labels
 * include the whole label `Sent` (Takeout writes display names, comma separated, a
 * non-ASCII one RFC 2047 encoded; the owner's exports are English), and a PST item in a
 * top-level sent folder (owner, 2026-12-11 15:32 UTC).
 */
const IMPORTED_SENT_SQL = `(+s.source_kind='gmail' AND EXISTS(SELECT 1 FROM gmail_takeout_labels t
    WHERE t.raw_key=s.raw_key AND instr(','||t.labels||',',',Sent,')>0))
  OR (+s.source_kind='mailbox_export' AND EXISTS(SELECT 1 FROM pst_messages p
    WHERE p.raw_key=s.raw_key AND json_extract(p.folder_json,'$[0]') IN ('Sent Items','送信済みアイテム')))`;
/**
 * The mail state of a live original `s` (ADR 0017): `kept` and `done` are stored rows,
 * `new` is no row on mail received at or after the start time (none while it is unset).
 * Bound values: none.
 */
const stateRow = (alias: string, state: "kept" | "done") =>
  `${alias}.raw_key IN (SELECT raw_key FROM mail_states WHERE state='${state}')`;
const newSql = (alias: string) =>
  `(NOT EXISTS(SELECT 1 FROM mail_states m WHERE m.raw_key=${alias}.raw_key)
    AND ${alias}.received_at>=(SELECT start_at FROM mail_state_start WHERE id=1))`;
const todoSql = (alias: string) => `(${stateRow(alias, "kept")} OR ${newSql(alias)})`;
/**
 * A done original counts as to do while another live copy of the same message (copy
 * grouping, docs/copy-grouping.md) is, so `is:done` and `is:todo` never both list it.
 * Copies are linked as collapsed reads link them: current identity rows written for the
 * catalog's SHA-256 of a present original.
 */
const OTHER_COPY_TODO_SQL = `EXISTS(SELECT 1 FROM mail_identity a
    JOIN mail_identity b ON b.group_id=a.group_id AND b.raw_key<>a.raw_key
      AND b.identity_version='${IDENTITY_VERSION}' AND b.status='complete'
    JOIN archive_sources s2 ON s2.raw_key=b.raw_key AND s2.source_kind='email_routing'
      AND s2.raw_state='present' AND s2.raw_sha256=b.raw_sha256
    WHERE a.raw_key=s.raw_key AND a.identity_version='${IDENTITY_VERSION}' AND a.status='complete'
      AND s.raw_state='present' AND a.raw_sha256=s.raw_sha256 AND ${todoSql("s2")})`;
/** The condition that an item of table or alias `alias` holds `value`, ignoring copies. */
export function itemStateSql(alias: string, value: SearchState | "todo") {
  if (value === "unmarked") return `${listStateSql(alias, "1")} IS NULL`;
  if (value === "new") return newSql(alias);
  if (value === "todo") return todoSql(alias);
  return stateRow(alias, value);
}
function stateSql(values: readonly SearchState[], kind: "mail" | "sms") {
  const any = values
    .map((value) =>
      kind === "mail" && value === "done"
        ? `(${stateRow("s", "done")} AND NOT ${OTHER_COPY_TODO_SQL})`
        : itemStateSql("s", value),
    )
    .join(" OR ");
  return kind === "mail" ? `(+s.source_kind='email_routing' AND (${any}))` : `(${any})`;
}
/** A live original `s` whose routing decision for its current bytes is marked as spam
 * (`routing_dispatch_jobs.spam`, ADR 0021 decision 4). Bound values: none. */
const SPAM_SQL = `(+s.source_kind='email_routing' AND EXISTS(SELECT 1 FROM routing_dispatch_jobs j
    WHERE j.raw_key=s.raw_key AND j.source_sha256=s.raw_sha256 AND j.spam=1))`;
/** Test the routing result once, even for several choices. Only the constants returned
 * by searchOutcomes reach SQL. Missing results count as `none`, so `-outcome:notified`
 * still matches items without a decision. Imported mail never has a live outcome. */
function outcomeSql(filter: Extract<SearchFilter, { kind: "outcome" }>, kind: "mail" | "sms") {
  const values = filter.values.map((value) => `'${value}'`).join(",");
  const match = `COALESCE(${outcomeResultSql("s")},'none') ${filter.negated ? "NOT IN" : "IN"} (${values})`;
  return kind === "mail" ? `(+s.source_kind='email_routing' AND ${match})` : match;
}
/** An SMS row `s` whose routing decision for its bytes is marked as spam. */
const SMS_SPAM_SQL = `EXISTS(SELECT 1 FROM routing_dispatch_jobs j2
    WHERE j2.raw_key=s.raw_key AND j2.source_sha256=s.raw_sha256 AND j2.spam=1)`;
/**
 * The web list's own reading of a query (docs/web-client.md, "One screen"): when every
 * operator of it selects live items by their own records (`is:<state>`, `is:spam`,
 * `outcome:`, `-outcome:`), the list reads it with the clauses the search tools use, over
 * live mail (`s` of `listLiveMail`) and SMS (`s` of `listSmsRows`), so it keeps its order
 * of both and pages both ways. Null for any other query, which the search reads.
 * Bound values: none.
 */
export function listFilterSql(
  query: string,
): { mail: string[]; sms: string[]; showsProcessing: boolean } | null {
  let filters: SearchFilter[];
  try {
    filters = parseSearchFilters(query, false);
  } catch {
    return null;
  }
  const mail: string[] = [];
  const sms: string[] = [];
  let showsProcessing = true;
  for (const filter of filters)
    if (filter.kind === "state") {
      mail.push(stateSql(filter.values, "mail"));
      sms.push(stateSql(filter.values, "sms"));
      if (!filter.values.includes("new")) showsProcessing = false;
    } else if (filter.kind === "outcome") {
      mail.push(outcomeSql(filter, "mail"));
      sms.push(outcomeSql(filter, "sms"));
      const allowsNone = filter.negated
        ? !filter.values.includes("none")
        : filter.values.includes("none") || filter.values.includes("pending");
      if (!allowsNone) showsProcessing = false;
    } else if (filter.kind === "spam" && filter.value) {
      mail.push(SPAM_SQL);
      sms.push(SMS_SPAM_SQL);
      showsProcessing = false;
    } else return null;
  return mail.length === 0
    ? { mail, sms, showsProcessing }
    : { mail: [balancedAnd(mail)], sms: [balancedAnd(sms)], showsProcessing };
}
/** Clauses over archive_sources `s`, mail_extractions `e` and gmail_messages `g`. */
function archiveFilterSql(filters: SearchFilter[]) {
  const clauses: string[] = [];
  const values: (string | number)[] = [];
  for (const filter of filters) {
    if (filter.kind === "mailbox")
      // Live ingress is INBOX; imported Gmail keeps its provider label IDs.
      clauses.push(
        filter.label === "INBOX"
          ? `(+s.source_kind='email_routing' OR ${gmailLabel("INBOX")})`
          : `(${gmailLabel("SENT")} OR ${IMPORTED_SENT_SQL})`,
      );
    else if (filter.kind === "attachment") clauses.push("COALESCE(e.attachment_count,0)>0");
    else if (filter.kind === "state") clauses.push(stateSql(filter.values, "mail"));
    else if (filter.kind === "outcome") clauses.push(outcomeSql(filter, "mail"));
    else if (filter.kind === "spam") clauses.push(filter.value ? SPAM_SQL : `NOT ${SPAM_SQL}`);
    else if (filter.kind === "message_id") {
      // The expression must match the index in migrations/0020_thread_lookup.sql.
      clauses.push(
        `s.raw_key IN (SELECT raw_key FROM mail_extractions WHERE extractor_version='mime-v1' AND ${HEADER_MESSAGE_ID} IN (?,?))`,
      );
      values.push(...filter.ids);
    } else if (filter.kind === "date") {
      clauses.push(`s.received_at ${filter.operator === "after" ? ">=" : "<"} ?`);
      values.push(`${filter.value}T00:00:00.000Z`);
    } else {
      clauses.push(
        containsAny(
          `LOWER(COALESCE(json_extract(e.metadata_json, '$.${filter.field}'),''))`,
          filter.needles,
        ),
      );
      values.push(...filter.needles);
    }
  }
  return { clauses: clauses.length ? [balancedAnd(clauses)] : [], values };
}
/**
 * Clauses over outbound_operations `o`, or null when the filters exclude fumi-sent mail.
 * to: matches To and Cc recipients; Bcc is never searched. An operation whose subject
 * and attachment count are not projected yet matches no subject: or has:attachment.
 */
function sentFilterSql(filters: SearchFilter[]) {
  const clauses: string[] = [];
  const values: (string | number)[] = [];
  for (const filter of filters) {
    if (filter.kind === "mailbox") {
      if (filter.label === "INBOX") return null;
    } else if (filter.kind === "spam") {
      // Sent mail is never spam: is:spam excludes it, -is:spam keeps it.
      if (filter.value) return null;
    } else if (filter.kind === "state" || filter.kind === "outcome" || filter.kind === "message_id")
      // Sent records have no mail state or routing outcome, and their Message-ID is not
      // stored.
      return null;
    else if (filter.kind === "attachment") clauses.push("o.attachment_count>0");
    else if (filter.kind === "date") {
      clauses.push(`o.created_at ${filter.operator === "after" ? ">=" : "<"} ?`);
      values.push(Date.parse(`${filter.value}T00:00:00.000Z`));
    } else {
      clauses.push(
        filter.field === "from"
          ? containsAny("LOWER(o.from_address)", filter.needles)
          : filter.field === "subject"
            ? `(o.subject IS NOT NULL AND ${containsAny("LOWER(o.subject)", filter.needles)})`
            : `EXISTS(SELECT 1 FROM outbound_recipients r WHERE r.operation_id=o.operation_id AND r.kind IN ('to','cc') AND ${containsAny("LOWER(r.address)", filter.needles)})`,
      );
      values.push(...filter.needles);
    }
  }
  return { clauses: clauses.length ? [balancedAnd(clauses)] : [], values };
}
/**
 * Search filters of search_mail_content: clauses over the archive, and over this
 * principal's operations `o`, or null when the filters exclude fumi-sent mail (in:inbox).
 */
export function parseContentSearch(query: string) {
  const filters = parseSearchFilters(query, true);
  return { archive: archiveFilterSql(filters), sent: sentFilterSql(filters) };
}
/**
 * Submission states searched as sent mail: provider acceptance, and the uncertain outcomes
 * that may have reached the provider (a surviving `submitting` claim reads as `unknown`).
 * `prepared` was never submitted and `rejected` was refused by the provider.
 */
export const SENT_STATES = ["accepted", "unknown"];
export const SENT_STATES_SQL = "o.state IN ('accepted','unknown','submitting')";
/** The ISO time of an operation's created_at, so both sources share one order key. */
export const SENT_TIME_SQL =
  "strftime('%Y-%m-%dT%H:%M:%S',o.created_at/1000,'unixepoch')||printf('.%03dZ',o.created_at%1000)";
/**
 * The largest created_at whose ISO time can sort at or before a token time. ISO times of
 * created_at grow with it, so a time toISOString() writes maps to its millisecond, and ''
 * (an archive row without a time) sorts after every send. Any other string gets no bound.
 */
function sentTimeBound(time: string) {
  if (time === "") return -1;
  const milliseconds = Date.parse(time);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === time
    ? milliseconds
    : Number.MAX_SAFE_INTEGER;
}
interface SentRow {
  operation_id: string;
  state: string;
  created_at: number;
  sort_time: string;
  from_address: string;
  subject: string | null;
  recipients_json: string;
}
function sentSummary(row: SentRow, collapsed: boolean) {
  const id = `sent_${row.operation_id}`;
  const recipients = JSON.parse(row.recipients_json) as [string, string][];
  return {
    id,
    thread_id: id,
    label_ids: ["SENT"],
    state: row.state === "submitting" ? "unknown" : row.state,
    operation_id: row.operation_id,
    created_at: row.created_at,
    metadata: {
      subject: row.subject,
      from_address: row.from_address,
      to: recipients.filter(([kind]) => kind === "to").map(([, address]) => address),
      cc: recipients.filter(([kind]) => kind === "cc").map(([, address]) => address),
    },
    // A sent record is never grouped with archived copies (ADR 0004 groups originals).
    ...(collapsed ? { group_id: null, copies: 1 } : {}),
  };
}
async function searchSentMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  filters: { clauses: string[]; values: (string | number)[] },
  snapshot: number,
  cursor: Cursor | null,
  limit: number,
) {
  const clauses = ["o.principal_id=?", "o.rowid<=?", SENT_STATES_SQL, ...filters.clauses];
  const values: (string | number)[] = [principal.id, snapshot, ...filters.values];
  if (cursor) {
    // The bound lets the index start at the token's position instead of scanning every
    // newer send of the principal; the ISO comparison keeps the exact merged order.
    clauses.push(
      `o.created_at<=? AND (${SENT_TIME_SQL}<? OR (${SENT_TIME_SQL}=? AND 'sent_'||o.operation_id<?))`,
    );
    values.push(
      sentTimeBound(cursor.beforeTime),
      cursor.beforeTime,
      cursor.beforeTime,
      cursor.beforeId,
    );
  }
  const [page, unavailable] = await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(
      `SELECT o.operation_id,o.state,o.created_at,${SENT_TIME_SQL} AS sort_time,o.from_address,o.subject,
       (SELECT json_group_array(json_array(r.kind,r.address)) FROM outbound_recipients r
         WHERE r.operation_id=o.operation_id AND r.kind IN ('to','cc')) AS recipients_json
       FROM outbound_operations o WHERE ${clauses.join(" AND ")}
       ORDER BY o.created_at DESC,o.operation_id DESC LIMIT ?`,
    ).bind(...values, limit + 1),
    env.MAIL_CATALOG.prepare(
      `SELECT COUNT(*) AS count FROM outbound_operations o
       WHERE o.principal_id=? AND o.rowid<=? AND ${SENT_STATES_SQL}
       AND (o.attachment_count IS NULL OR o.attachment_count<0)`,
    ).bind(principal.id, snapshot),
  ]);
  return {
    rows: page!.results as SentRow[],
    unavailable: (unavailable!.results[0] as { count: number }).count,
  };
}
/** Walk sizes as multiples of limit + 1. Past the last, one statement collapses everything. */
const WALK_WINDOWS = [4, 32];
interface ArchivePage {
  /** The index the walk follows: the page order, or the page order within one source kind. */
  index: "archive_sources_search_order" | "archive_sources_search_kind_order";
  /** Filters over `s`, `e` and `g`, and their values starting with the archive snapshot. */
  where: string;
  values: (string | number)[];
  /** The walk's source kind and the bounds of the order key that the filters and the
   * cursor imply. */
  range: string[];
  rangeValues: string[];
  /** The cursor condition and its values; empty on the first page. */
  after: string;
  afterValues: string[];
  groups: number;
  expand: boolean;
  limit: number;
  /** Collapse the matching originals at once, without a walk: for filters that select
   * few rows through their own index (a Message-ID, kept mail). */
  direct?: boolean;
}
interface WalkedRow {
  time: string;
  external_id: string;
  raw_key: string;
  group_id: string | null;
}
/**
 * The archive rows of one search page: the first limit + 1 representatives (with expand,
 * originals) after the cursor, newest first, as collapsedSql returns them over every
 * matching original. Collapsing all of them reads the whole archive on every page, so
 * this walks a window of matching originals newest first from the cursor through
 * archive_sources_search_order (with an archive_source, archive_sources_search_kind_order
 * within that kind), then collapses only the walked originals and every
 * original that shares an identity group_id with one, and keeps results no older than
 * the last walked original.
 *
 * The result is the same. A representative after the cursor is itself a matching
 * original, so each one at or above the last walked original was walked. A copy group
 * with a walked member is complete in the collapse: it is either that original alone or
 * the group_id of its identity row, and the group_id lookup ignores version, status and
 * snapshot, so it finds a superset of the members. Its representative and `copies` are
 * therefore the same as over the whole archive. A walk that did not fill its window
 * reached every matching original after the cursor, so no lower bound applies. When a
 * full window yields too few results, a larger one runs.
 */
async function archivePage(env: MailReadEnvironment, page: ArchivePage): Promise<MailRow[]> {
  const collapse = async (walked: WalkedRow[] | null, last: WalkedRow | null) =>
    (
      await env.MAIL_CATALOG.prepare(
        collapsedSql(
          walked
            ? `${page.where} AND s.raw_key IN (SELECT value FROM json_each(?)
    UNION SELECT raw_key FROM mail_identity WHERE group_id IN (SELECT value FROM json_each(?)))`
            : page.where,
          NEWEST_FIRST,
          page.expand,
          {
            after: [
              page.after,
              last
                ? "(COALESCE(s.received_at,'') > ? OR (COALESCE(s.received_at,'') = ? AND s.external_id >= ?))"
                : "",
            ]
              .filter(Boolean)
              .join(" AND "),
          },
        ),
      )
        .bind(
          page.groups,
          ...page.values,
          ...(walked
            ? [
                JSON.stringify(walked.map((row) => row.raw_key)),
                JSON.stringify([
                  ...new Set(
                    walked.flatMap((row) => (row.group_id === null ? [] : [row.group_id])),
                  ),
                ]),
              ]
            : []),
          ...page.afterValues,
          ...(last ? [last.time, last.time, last.external_id] : []),
          page.limit + 1,
        )
        .all<MailRow>()
    ).results;
  const walk = async (window: number) =>
    (
      await env.MAIL_CATALOG.prepare(
        // Without INDEXED BY, a source_kind filter (archive_source, label_ids, in:inbox)
        // makes SQLite read every source of that kind through the primary key and sort.
        `SELECT COALESCE(s.received_at,'') AS time,s.external_id,s.raw_key,i.group_id
         FROM archive_sources s INDEXED BY ${page.index} ${MAIL_JOINS}
         LEFT JOIN mail_identity i ON i.raw_key=s.raw_key
         WHERE ${[page.where, ...page.range, ...(page.after ? [page.after] : [])].join(" AND ")}
         ORDER BY ${NEWEST_FIRST} LIMIT ?`,
      )
        .bind(...page.values, ...page.rangeValues, ...page.afterValues, window)
        .all<WalkedRow>()
    ).results;
  if (page.direct) return collapse(null, null);
  for (const factor of WALK_WINDOWS) {
    const window = factor * (page.limit + 1);
    // oxlint-disable-next-line no-await-in-loop -- A larger walk runs only when the last fell short.
    const walked = await walk(window);
    if (!walked.length) return [];
    const last = walked.length === window ? walked.at(-1)! : null;
    // oxlint-disable-next-line no-await-in-loop -- See the walk above.
    const rows = await collapse(walked, last);
    if (!last || rows.length > page.limit) return rows;
  }
  return collapse(null, null);
}
/** Descending by time, then by public ID; the SQL order of each source agrees with it. */
function newerFirst(a: { time: string; id: string }, b: { time: string; id: string }) {
  if (a.time !== b.time) return a.time < b.time ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}
/**
 * What the routing dispatch recorded for an original: its job, its notification's lane
 * and the owner plugin that took it.
 */
export interface RoutingRecord {
  /** The job: `waiting`, `complete`, `ignored`, `held` or `dead`, and why. */
  state: string;
  job_failure_code: string | null;
  /** The static rule that ended the routing without a notification, when one did. */
  job_rule_id: string | null;
  /** ADR 0017's outcome of the job; null on jobs written before it (`jobOutcome`). */
  job_outcome: string | null;
  /** The spam flag of the decision (ADR 0021 decision 4): 1, 0, or null. */
  job_spam: number | null;
  /** The notification's lane, the rule that sent it and its payload's classification. */
  action_state: string | null;
  action_rule_id: string | null;
  action_category: string | null;
  action_evidence: string | null;
  /** The owner plugin whose lane is `handled`. */
  owner: string | null;
}
/**
 * What the web client shows beside a mail: the preview and verification code of its
 * current extraction, and the routing dispatch's record. Only the classification is
 * read from a lane's payload, never the mail fields it grants. The job counts only when
 * it was decided for the bytes held now. Mail that is not live has none of these rows.
 */
/** The routing dispatch's record of a mail, as `mail:read` may see it (`mailOutcome`). */
export const ROUTING_COLUMNS = `j.state AS job_state,
       j.failure_code AS job_failure_code,j.rule_id AS job_rule_id,j.outcome AS job_outcome,j.spam AS job_spam,
       a.state AS action_state,
       a.rule_id AS action_rule_id,
       json_extract(a.payload_json,'$.classification.category') AS action_category,
       json_extract(a.payload_json,'$.classification.evidenceCode') AS action_evidence,
       (SELECT substr(o.lane,7) FROM routing_dispatch_outbox o WHERE o.raw_key=j.raw_key
         AND o.lane>='owner:' AND o.lane<'owner;' AND o.state='handled' ORDER BY o.lane LIMIT 1) AS owner`;
/**
 * The routing result of the live original `alias` as `mailOutcome` (src/mail-outcome.ts)
 * reads it from `ROUTING_COLUMNS`, so `outcome:` and the list's outcome line agree: a
 * delivered notification, then an owner that handled it, then the job's outcome
 * (`jobOutcome`: the stored column, else its state and code), then its state. NULL with
 * no job for these bytes, or a finished job with neither lane. Bound values: none.
 */
export const outcomeResultSql = (alias: string) => `(SELECT CASE
    WHEN a.state IN ('accepted','handled') THEN 'notified'
    WHEN EXISTS(SELECT 1 FROM routing_dispatch_outbox o WHERE o.raw_key=j.raw_key
      AND o.lane>='owner:' AND o.lane<'owner;' AND o.state='handled') THEN 'owner'
    ELSE CASE CASE WHEN j.outcome IN ('notify','leave','ignore','unknown') THEN j.outcome
        WHEN j.state='ignored' THEN CASE WHEN j.failure_code='static_rule' THEN 'ignore' ELSE 'leave' END
        WHEN j.state='held' THEN 'unknown' END
      WHEN 'leave' THEN 'left' WHEN 'ignore' THEN 'ignored' WHEN 'unknown' THEN 'unknown'
      ELSE CASE WHEN j.state IN ('waiting','held') THEN 'pending'
        WHEN j.state='dead' THEN 'failed' END END END
  FROM routing_dispatch_jobs j
  LEFT JOIN routing_dispatch_outbox a ON a.raw_key=j.raw_key AND a.lane='action'
  WHERE j.raw_key=${alias}.raw_key AND j.source_sha256=${alias}.raw_sha256)`;
/** Joins the routing records of the original `s` (a mail's source or an SMS row). */
export const ROUTING_JOINS = `LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key AND j.source_sha256=s.raw_sha256
     LEFT JOIN routing_dispatch_outbox a ON a.raw_key=j.raw_key AND a.lane='action'`;
/**
 * The mail state of an item `alias` as the list marks it (ADR 0017): its stored decision,
 * `new` when it has none and arrived since the start time, else null. `live` says
 * whether the item can have a state (imported mail cannot).
 */
export const listStateSql = (alias: string, live: string) =>
  `CASE WHEN ${live} THEN COALESCE(
    (SELECT state FROM mail_states ms WHERE ms.raw_key=${alias}.raw_key),
    CASE WHEN COALESCE(${alias}.received_at,'')>=(SELECT start_at FROM mail_state_start WHERE id=1)
      THEN 'new' END) END`;
/**
 * The note of item `alias`. The list shows a kept one's, what is still owed on it; an Undo
 * writes back the one its item had.
 */
export const listNoteSql = (alias: string) =>
  `(SELECT note FROM mail_states ms WHERE ms.raw_key=${alias}.raw_key)`;
const WEB_COLUMNS = `pv.preview AS list_preview,pv.code_value AS list_code_value,
       pv.code_display AS list_code_display,pv.code_expires_at AS list_code_expires_at,
       pv.code_lifetime_stated AS list_code_lifetime_stated,${ROUTING_COLUMNS},${SIGN_IN_LINK_COLUMNS},
       ${listStateSql("s", "s.source_kind='email_routing'")} AS list_state,
       CASE WHEN s.source_kind='email_routing' THEN ${listNoteSql("s")} END AS list_note,
       ${bimiLogoSql("s")} AS list_logo`;
const WEB_JOINS = `LEFT JOIN mail_previews pv ON pv.raw_key=e.raw_key AND pv.manifest_key=e.manifest_key
       AND ${CURRENT_EXTRACTION_SQL}
     ${ROUTING_JOINS}
     ${SIGN_IN_LINK_JOIN}`;
type RoutingRow = MailRow & { job_state: string | null } & Omit<RoutingRecord, "state">;
type WebRow = RoutingRow & {
  list_preview: string | null;
  list_code_value: string | null;
  list_code_display: string | null;
  list_code_expires_at: number | null;
  list_code_lifetime_stated: number | null;
  list_state: "new" | "kept" | "done" | null;
  list_note: string | null;
  list_logo: string | null;
} & SignInLinkRow;
/**
 * The attachments a reader sees as files: the extraction's parts but the body's own
 * text parts and the images the HTML shows from a `Content-ID` without a file name.
 */
function filesOf(row: WebRow) {
  if (!row.attachments_json) return [];
  return shownParts(row, JSON.parse(row.attachments_json) as Attachment[]).filter(
    (entry) =>
      entry.representation !== "mime-body-text-part" &&
      !(entry.filename === null && entry.contentId && entry.mimeType.startsWith("image/")),
  );
}
/** The routing dispatch's record of a mail or an SMS, or null while it has no job. */
export function routingRecord(
  row: { job_state: string | null } & Omit<RoutingRecord, "state">,
): RoutingRecord | null {
  return row.job_state === null
    ? null
    : {
        state: row.job_state,
        job_failure_code: row.job_failure_code,
        job_rule_id: row.job_rule_id,
        job_outcome: row.job_outcome,
        job_spam: row.job_spam,
        action_state: row.action_state,
        action_rule_id: row.action_rule_id,
        action_category: row.action_category,
        action_evidence: row.action_evidence,
        owner: row.owner,
      };
}
/** Names of a mail's files a search row carries; the row shows one line of them. */
const ROW_FILE_NAMES = 5;
function webFields(row: WebRow) {
  const files = filesOf(row);
  return {
    preview: row.list_preview,
    files: files.length,
    file_names: files.slice(0, ROW_FILE_NAMES).map((entry) => entry.filename),
    // Both or neither (a check of `mail_previews`). The web client applies the expiry
    // (docs/verification-codes.md#expiry, `codeView`).
    code:
      row.list_code_value === null || row.list_code_display === null
        ? null
        : {
            value: row.list_code_value,
            display: row.list_code_display,
            expires_at: row.list_code_expires_at,
            stated: row.list_code_lifetime_stated === 1,
          },
    // The one sign-in link the list shows (docs/sign-in-links.md#in-the-web-client).
    sign_in_link: signInLinkView(row),
    routing: routingRecord(row),
    state: row.list_state,
    note: row.list_note,
    logo: row.list_logo && bimiLogoPath(row.list_logo),
    envelope_from: row.envelope_from,
  };
}

const webRow = (row: WebRow) => ({ ...summary(row), ...webFields(row) });

/**
 * A place in the list: the time and ID of a row. The list holds SMS too, and where a
 * mail and an SMS share a time the mail comes first (newest first), so a place at an SMS
 * has no mail ID (`null`): it lies below every mail of its time.
 */
export interface ListPosition {
  time: string;
  id: string | null;
}

/**
 * Live mail whose original is present, has neither a `mail_extractions` row (complete or
 * blocked) nor complete header identity yet, and has no terminal failed `mime-v1` job.
 * Hidden from the main web list while extraction is in progress and surfaced via
 * `processingCount` instead (https://github.com/risu729/fumi/issues/803).
 */
const UNEXTRACTED_LIVE_MAIL_SQL =
  "s.raw_state='present' AND e.raw_key IS NULL AND hi.raw_key IS NULL" +
  " AND NOT EXISTS (SELECT 1 FROM processing_jobs pj WHERE pj.raw_key=s.raw_key AND pj.pipeline_version='mime-v1' AND pj.state='failed')";

/** Maximum newest live rows checked when counting mail currently awaiting MIME extraction. */
const PROCESSING_SCAN_LIMIT = 20;

/**
 * Bounded count of recent live mail currently awaiting MIME extraction (no extraction row,
 * no header identity row, and no terminal failed `mime-v1` job). Walks at most
 * `PROCESSING_SCAN_LIMIT` newest `email_routing` rows so catalog reads stay O(1)
 * (https://github.com/risu729/fumi/issues/803).
 */
export async function countProcessingLiveMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
): Promise<number> {
  requireRead(principal);
  const row = await env.MAIL_CATALOG.prepare(
    `SELECT COUNT(*) AS count FROM (
       SELECT s.raw_key, s.raw_state, s.raw_sha256
       FROM archive_sources s INDEXED BY archive_sources_search_kind_order
       WHERE s.source_kind='email_routing'
       ORDER BY ${NEWEST_FIRST}
       LIMIT ?
     ) s
     WHERE s.raw_state='present'
       AND NOT EXISTS (
         SELECT 1 FROM mail_extractions e
         WHERE e.raw_key=s.raw_key AND e.extractor_version='mime-v1'
       )
       AND NOT EXISTS (
         SELECT 1 FROM mail_identity hi
         WHERE hi.raw_key=s.raw_key AND hi.identity_version='${IDENTITY_VERSION}'
           AND hi.status='complete' AND hi.raw_sha256=s.raw_sha256
       )
       AND NOT EXISTS (
         SELECT 1 FROM processing_jobs pj
         WHERE pj.raw_key=s.raw_key AND pj.pipeline_version='mime-v1' AND pj.state='failed'
       )`,
  )
    .bind(PROCESSING_SCAN_LIMIT)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/**
 * Live mail (`email_routing` originals) newest first, one row per original, for the web
 * client's list. `before` is the time and ID of the last row of the page before.
 *
 * `searchMail` returns the same rows for `archive_source: "email_routing"` with
 * `expand_copies: true`, but looks up every row's copy group first, which reads about
 * a hundred catalog rows for each one returned. This list is read again once a minute
 * and shows no copies, so it walks the index of the page order and, for each row it
 * returns, reads what the list shows beside the mail: the preview and verification code
 * of the current extraction and the routing dispatch's record.
 */
export async function listLiveMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  args: {
    limit: number;
    before: ListPosition | null;
    /**
     * Rows newer than this position instead, the nearest first, read upwards from it;
     * returned newest first as every page is.
     */
    after?: ListPosition | null;
    /** Only mail these clauses select (`listFilterSql`); they bind nothing. */
    where?: string[];
  },
) {
  requireRead(principal);
  const { before } = args;
  const after = args.after ?? null;
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT ${MAIL_COLUMNS},${WEB_COLUMNS}
     FROM archive_sources s INDEXED BY archive_sources_search_kind_order ${MAIL_JOINS}
     ${WEB_JOINS}
     WHERE s.source_kind='email_routing' AND NOT (${UNEXTRACTED_LIVE_MAIL_SQL})${
       // The first bound on the time lets the walk start in the index; the second places
       // it among rows of the same time.
       before
         ? " AND COALESCE(s.received_at,'')<=? AND (COALESCE(s.received_at,'')<? OR s.external_id<?)"
         : after
           ? " AND COALESCE(s.received_at,'')>=? AND (COALESCE(s.received_at,'')>? OR s.external_id>?)"
           : ""
     }${
       // Only the mail the query's filters select; the walk skips the other rows. It
       // reads every live mail below the page when few match; live mail is a few
       // thousand rows, read with a few index lookups each.
       (args.where ?? []).map((clause) => ` AND ${clause}`).join("")
     }
     ORDER BY ${after ? OLDEST_FIRST : NEWEST_FIRST} LIMIT ?`,
  )
    .bind(
      // No external ID is below '', so a place at an SMS (no mail ID) leaves out the mail
      // of its time going down and takes all of it going up.
      ...(before
        ? [before.time, before.time, before.id === null ? "" : externalId(before.id)]
        : after
          ? [after.time, after.time, after.id === null ? "" : externalId(after.id)]
          : []),
      args.limit,
    )
    .all<WebRow>();
  const rows = results.map(webRow);
  return after ? rows.reverse() : rows;
}

/**
 * The list's fields of the given mails, live or imported, for the web client's search
 * results, in one read. An ID that names no mail, or two sources, is left out.
 */
export async function readMailRows(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  ids: string[],
) {
  requireRead(principal);
  // D1 binds at most 100 values to one statement.
  if (ids.length > 50) throw new MailReadError("invalid_limit");
  if (ids.length === 0) return new Map<string, ReturnType<typeof webRow>>();
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT ${MAIL_COLUMNS},${WEB_COLUMNS} FROM archive_sources s ${MAIL_JOINS} ${WEB_JOINS}
     WHERE s.external_id IN (${ids.map(() => "?").join(",")})`,
  )
    .bind(...ids.map(externalId))
    .all<WebRow>();
  const rows = new Map<string, ReturnType<typeof webRow> | null>();
  for (const row of results) {
    const id = inboundMessageId(row.external_id);
    // As sourceRow: never pick one of two sources that share the ID.
    rows.set(id, rows.has(id) ? null : webRow(row));
  }
  return new Map([...rows].flatMap(([id, row]) => (row === null ? [] : [[id, row] as const])));
}
/** Bytes of a body the web client's mail page reads: the text part, or else the HTML. */
export const MAIL_PAGE_LIMITS = {
  textBytes: 256 * 1024,
  htmlBytes: 512 * 1024,
  /** The HTML shown in the mail page's frame: what the extractor keeps of a body part. */
  frameBytes: 4 * 1024 * 1024,
  /** An image part the frame shows in the mail (`cid:`) or the page shows as a preview. */
  inlineBytes: 16 * 1024 * 1024,
  /** A PDF part the page draws with PDF.js: as large as a received mail can be. */
  pdfBytes: 25 * 1024 * 1024,
} as const;

/** Image types the mail's HTML can show from its own parts, with names mail uses for them. */
const INLINE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/pjpeg",
  "image/gif",
  "image/webp",
]);
/** File names of image types fumi shows, for parts declared `application/octet-stream`. */
const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp)$/i;
/**
 * A part fumi can show as an image: declared as PNG, JPEG, GIF or WebP, or as
 * `application/octet-stream` with such a file name, no text part of the body, and not
 * recorded as too large. The route serves it only when its first bytes are such an image.
 */
const imagePart = (entry: Attachment) => {
  // Stored values of another type read as unknown.
  const type = typeof entry.mimeType === "string" ? entry.mimeType.toLowerCase() : "";
  return (
    (INLINE_TYPES.has(type) ||
      (type === "application/octet-stream" &&
        typeof entry.filename === "string" &&
        IMAGE_NAME.test(entry.filename))) &&
    entry.representation !== "mime-body-text-part" &&
    typeof entry.size === "number" &&
    entry.size <= MAIL_PAGE_LIMITS.inlineBytes
  );
};
/** File names of PDFs, for parts declared `application/octet-stream`. */
const PDF_NAME = /\.pdf$/i;
/**
 * A part the page can draw as a PDF: declared as `application/pdf` (or the older
 * `application/x-pdf`), or as `application/octet-stream` with a name ending in `.pdf`, no
 * text part of the body, and not recorded as too large. PDF.js in the browser reads its
 * bytes and draws nothing when they are no PDF.
 */
const pdfPart = (entry: Attachment) => {
  const type = typeof entry.mimeType === "string" ? entry.mimeType.toLowerCase() : "";
  return (
    (type === "application/pdf" ||
      type === "application/x-pdf" ||
      (type === "application/octet-stream" &&
        typeof entry.filename === "string" &&
        PDF_NAME.test(entry.filename))) &&
    entry.representation !== "mime-body-text-part" &&
    typeof entry.size === "number" &&
    entry.size <= MAIL_PAGE_LIMITS.pdfBytes
  );
};
/**
 * A part the mail's HTML can show as an image: one with a Content-ID, declared as PNG,
 * JPEG, GIF or WebP, no text part of the body, and not recorded as too large.
 */
const servableInlinePart = (entry: Attachment) =>
  typeof entry.contentId === "string" &&
  entry.contentId !== "" &&
  // First: it reads `mimeType` only when it is text.
  imagePart(entry) &&
  INLINE_TYPES.has(entry.mimeType.toLowerCase());
/**
 * One mail for the web client's mail page: the list's fields, the attachments' names
 * and the body as text. `body.from` says where the text came from: the mail's text
 * part, or its HTML part read as text when it has no text part. `body` is null while
 * no current extraction exists or its stored part is missing. Body text parts beyond the
 * extractor's budget are kept beside the attachments (`mime-body-text-part`): they are
 * no attachments here, and `body.omitted` counts them.
 */
export async function readMailPage(env: MailReadEnvironment, principal: MailPrincipal, id: string) {
  requireRead(principal);
  const row = await sourceRow<WebRow>(
    env,
    `SELECT ${MAIL_COLUMNS},${WEB_COLUMNS} FROM archive_sources s ${MAIL_JOINS} ${WEB_JOINS}`,
    id,
  );
  const entries = row.attachments_json ? (JSON.parse(row.attachments_json) as Attachment[]) : [];
  const textParts = entries.filter((entry) => entry.representation === "mime-body-text-part");
  const attachments = shownParts(row, entries)
    .filter((entry) => !textParts.includes(entry))
    .map((entry) => ({
      // Only the current extraction's parts can be downloaded.
      index: extractionCurrent(row) ? entry.index : null,
      /** The page can show it as an image (`/inline/<index>`). */
      image: extractionCurrent(row) && imagePart(entry),
      /** The page can draw it as a PDF (`/pdf/<index>`). */
      pdf: extractionCurrent(row) && pdfPart(entry),
      filename: entry.filename,
      mime_type: entry.mimeType,
      size: entry.size,
    }));
  type Body = { text: string; from: "text" | "html"; truncated: boolean; omitted: number };
  let body: Body | null = null;
  if (extractionCurrent(row)) {
    const omitted = textParts.length;
    if (row.body_text_key) {
      const part = await objectPrefix(
        env.MAIL_ARCHIVE,
        row.body_text_key,
        MAIL_PAGE_LIMITS.textBytes,
      );
      body = part && { ...part, from: "text", omitted };
    } else if (row.body_html_key) {
      const part = await objectPrefix(
        env.MAIL_ARCHIVE,
        row.body_html_key,
        MAIL_PAGE_LIMITS.htmlBytes,
      );
      body = part && {
        text: htmlToText(part.text),
        from: "html",
        truncated: part.truncated,
        omitted,
      };
    } else body = { text: "", from: "text", truncated: false, omitted };
  }
  const html = extractionCurrent(row) && row.body_html_key !== null;
  // The looser sign-in links of the mail page, with their warnings.
  const signIn = await readMailSignInCandidates(env, row.raw_key);
  return {
    ...summary(row),
    ...webFields(row),
    attachments,
    body,
    html,
    sign_in: signIn,
    envelope_to: row.envelope_to,
    relayed: row.forward_reason === "gmail_relay",
  };
}

/**
 * Who sent one mail, for the web client's sender details: its header fields, the SMTP
 * envelope sender and Cloudflare's record at receipt (null for imported mail). `relayed`:
 * Gmail forwarded the mail to fumi, so the envelope, the server and the verdict are of
 * that delivery, not the sender's own.
 */
export async function readMailSender(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
) {
  requireRead(principal);
  const row = await mailRow(env, id);
  const [authentication, bimi, smime] = await Promise.all([
    readMailAuth(env.MAIL_ARCHIVE, row),
    mailBimi(env, row),
    mailSmime(env, row),
  ]);
  return {
    ...metadata(row),
    /** fumi received it itself (Email Routing), not from an import. */
    live: row.source_kind === "email_routing",
    envelope_from: row.envelope_from,
    envelope_to: row.envelope_to,
    relayed: row.forward_reason === "gmail_relay",
    authentication,
    bimi,
    smime,
  };
}

/**
 * The reservations a live mail's HTML states about itself (docs/reservations.md), for the
 * mail page. Only when Cloudflare's verdict at receipt authenticated the From domain: the
 * block shows a flight or an event as fumi's own words would, so mail whose sender is not
 * known shows none, and imported mail has no verdict. The caller leaves out spam. A time
 * the mail states in UTC for a place fumi does not know is given in `timeZone`.
 */
export async function readMailReservations(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  timeZone: string,
): Promise<Reservation[]> {
  requireRead(principal);
  const row = await mailRow(env, id);
  if (row.source_kind !== "email_routing" || !extractionCurrent(row) || !row.body_html_key)
    return [];
  const html = await objectPrefix(
    env.MAIL_ARCHIVE,
    row.body_html_key,
    RESERVATION_LIMITS.htmlBytes,
  );
  if (!html || !mayStateReservations(html.text)) return [];
  // The original is read only for the few mails that can state one, and the data of a
  // sender not authenticated is not parsed.
  const original = await env.MAIL_ARCHIVE.get(row.raw_key);
  const sender = original && (await senderAuthentication(original.body));
  return sender?.domain ? extractReservations(html.text, timeZone) : [];
}

/**
 * The object key of the HTML part `readMailHtml` would read, without reading it, and the
 * mail's original: null when the mail has no current extraction or no HTML part. One D1 read, under
 * `mail:read`, for a request that only needs to know which version of the HTML it serves.
 */
export async function readMailHtmlKey(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
): Promise<{ htmlKey: string; rawKey: string } | null> {
  requireRead(principal);
  const row = await mailRow(env, id);
  return extractionCurrent(row) && row.body_html_key
    ? { htmlKey: row.body_html_key, rawKey: row.raw_key }
    : null;
}

/**
 * The HTML part of one mail for the mail page's frame, and its text for when the HTML
 * cannot be cleaned: the text part, or else the HTML read as text. Null while no
 * current extraction exists, the mail has no HTML part or its stored part is missing.
 */
export async function readMailHtml(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  { withImagePartsOnly = false } = {},
) {
  requireRead(principal);
  const row = await mailRow(env, id);
  if (!extractionCurrent(row) || !row.body_html_key) return null;
  const entries = row.attachments_json ? (JSON.parse(row.attachments_json) as Attachment[]) : [];
  /** Image parts by Content-ID without its angle brackets, for `cid:` images. */
  // A Content-ID names the first part that has it, as mail clients resolve it; that
  // part is shown only when it is one fumi serves.
  const inline = new Map(
    [
      ...entries
        .filter((entry) => typeof entry.contentId === "string" && entry.contentId !== "")
        .reduce((parts, entry) => {
          const contentId = entry.contentId!.replace(/^<(.*)>$/s, "$1");
          if (!parts.has(contentId)) parts.set(contentId, entry);
          return parts;
        }, new Map<string, Attachment>()),
    ]
      .filter(([, entry]) => servableInlinePart(entry))
      .map(([contentId, entry]) => [contentId, entry.index] as const),
  );
  // For the parts the frame shows: none to show, nothing to read.
  if (withImagePartsOnly && inline.size === 0) return null;
  const html = await objectPrefix(env.MAIL_ARCHIVE, row.body_html_key, MAIL_PAGE_LIMITS.frameBytes);
  if (html === null) return null;
  return {
    html: html.text,
    /** The HTML part's object key: content-addressed, so a new extraction changes it. */
    htmlKey: row.body_html_key,
    inline,
    text: async () => {
      const part = row.body_text_key
        ? await objectPrefix(env.MAIL_ARCHIVE, row.body_text_key, MAIL_PAGE_LIMITS.textBytes)
        : null;
      return part?.text ?? htmlToText(html.text);
    },
  };
}

/**
 * One image part of a mail, for a `cid:` image in its frame or an attachment's preview on
 * its page: a part `imagePart` accepts, with or without a Content-ID. Null when the mail has
 * no current extraction or no such part, or its stored bytes are missing, of another
 * size or hash than recorded, or slower than 5 s. The caller types them by their bytes.
 */
export async function readMailInline(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  index: number,
) {
  requireRead(principal);
  const row = await mailRow(env, id);
  if (!extractionCurrent(row)) return null;
  const entries = row.attachments_json ? (JSON.parse(row.attachments_json) as Attachment[]) : [];
  const entry = entries.find((candidate) => candidate.index === index);
  if (!entry || !imagePart(entry)) return null;
  try {
    // The stored bytes, only when they are the part's recorded size and hash, read within
    // 5 s once R2 answers.
    const bytes = await readVerified(
      env.MAIL_ARCHIVE,
      entry.key,
      entry.sha256,
      MAIL_PAGE_LIMITS.inlineBytes,
      entry.size,
    );
    return { bytes };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "web_mail_inline_unavailable",
        outcome: error instanceof ConversionBlocked ? error.code : "read_failed",
      }),
    );
    return null;
  }
}

/**
 * One attachment of a mail for the web client to download: the part at `index` of the
 * current extraction, not a body text part. Null when the mail has no current
 * extraction or no such attachment, or its stored object is missing or not the size
 * recorded. `body` is null for `HEAD`, which opens no object body.
 */
export function readMailDownload(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  index: number,
  head: boolean,
) {
  return readMailPart(env, principal, id, index, head, () => true);
}

/**
 * One PDF attachment of a mail for the page to draw with PDF.js: as `readMailDownload`,
 * for a part `pdfPart` accepts only.
 */
export function readMailPdf(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  index: number,
) {
  return readMailPart(env, principal, id, index, false, pdfPart);
}

async function readMailPart(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  index: number,
  head: boolean,
  accept: (entry: Attachment) => boolean,
): Promise<{ filename: string | null; size: number; body: ReadableStream | null } | null> {
  requireRead(principal);
  const row = await mailRow(env, id);
  if (!extractionCurrent(row)) return null;
  const entries = row.attachments_json ? (JSON.parse(row.attachments_json) as Attachment[]) : [];
  const entry = entries.find((candidate) => candidate.index === index);
  if (!entry || entry.representation === "mime-body-text-part" || !accept(entry)) return null;
  if (head) {
    const object = await env.MAIL_ARCHIVE.head(entry.key);
    return object?.size === entry.size
      ? { filename: entry.filename, size: entry.size, body: null }
      : null;
  }
  const object = await env.MAIL_ARCHIVE.get(entry.key);
  if (object === null) return null;
  if (object.size !== entry.size) {
    await object.body.cancel();
    return null;
  }
  return { filename: entry.filename, size: entry.size, body: object.body };
}

export async function searchMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  args: SearchArgs,
) {
  requireRead(principal);
  const source = args.archive_source ?? "all";
  if (!["all", "gmail", "email_routing", "mailbox_export"].includes(source))
    throw new MailReadError("unsupported_archive_source");
  const labels = [...new Set(args.label_ids ?? [])].sort();
  if (labels.length > 10 || labels.some((label) => !/^[A-Za-z0-9_-]{1,128}$/.test(label)))
    throw new MailReadError("unsupported_label");
  const query = args.query ?? "";
  const filters = parseSearchFilters(query, true);
  const parsed = archiveFilterSql(filters);
  // fumi-sent mail is not an archive source, so naming archive sources leaves it out;
  // its only label is SENT.
  const sentFilters =
    args.archive_source === undefined && labels.every((label) => label === "SENT")
      ? sentFilterSql(filters)
      : null;
  const limit = args.max_results ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new MailReadError("invalid_limit");
  const cursor = args.next_page_token ? decodeCursor(args.next_page_token) : null;
  const expand = args.expand_copies ?? false;
  const binding = JSON.stringify([query, args.archive_source ?? null, labels, expand]);
  if (cursor && cursor.query !== binding) throw new MailReadError("page_query_mismatch");
  const snapshots =
    cursor ??
    (await env.MAIL_CATALOG.prepare(
      `SELECT (SELECT COALESCE(MAX(rowid),0) FROM archive_sources) AS snapshot,
       (SELECT COALESCE(MAX(rowid),0) FROM mail_identity) AS groups,
       (SELECT COALESCE(MAX(rowid),0) FROM outbound_operations WHERE principal_id=?) AS sent`,
    )
      // The token is readable by its holder, so the sent snapshot is this principal's latest
      // rowid: it moves only with this principal's own sends, never with other principals'.
      .bind(principal.id)
      .first<{ snapshot: number; groups: number; sent: number }>())!;
  // The unary `+` on source_kind here and in archiveFilterSql keeps SQLite from reading
  // every source of the kind through the primary key instead of the page's own originals.
  const clauses = ["s.rowid<=?", ...parsed.clauses];
  const values: (string | number)[] = [snapshots.snapshot, ...parsed.values];
  if (source !== "all") {
    clauses.push("+s.source_kind=?");
    values.push(source);
  }
  for (const label of labels) {
    clauses.push(
      "((+s.source_kind='email_routing' AND ?='INBOX') OR (+s.source_kind='gmail' AND EXISTS(SELECT 1 FROM json_each(COALESCE(g.label_ids_json,'[]')) WHERE value=?)))",
    );
    values.push(label, label);
  }
  // Bounds of the page order that the filters and the cursor imply, so the walk starts
  // and stops in the index: received_at >= v (or < v) implies the same of the order key.
  const range: string[] = [];
  const rangeValues: string[] = [];
  for (const filter of filters)
    if (filter.kind === "date") {
      range.push(`COALESCE(s.received_at,'') ${filter.operator === "after" ? ">=" : "<"} ?`);
      rangeValues.push(`${filter.value}T00:00:00.000Z`);
    }
  if (cursor) {
    range.push("COALESCE(s.received_at,'')<=?");
    rangeValues.push(cursor.beforeTime);
  }
  // An archive_source walks the order within its kind, so a search of live captures
  // never reads the Gmail copies around and below them. is: and (-)outcome: select live mail
  // only, so they walk the live captures too, and is:new only those since the start time.
  // A range or index for one state cannot constrain a union with another state.
  const states = filters.flatMap((filter) => (filter.kind === "state" ? [filter.values] : []));
  const requiresState = (state: SearchState) =>
    states.some((group) => group.length === 1 && group[0] === state);
  const liveOnly =
    states.length > 0 ||
    filters.some((filter) => filter.kind === "outcome" || (filter.kind === "spam" && filter.value));
  const walkKind = source !== "all" ? source : liveOnly ? "email_routing" : null;
  if (walkKind !== null) {
    range.unshift("s.source_kind=?");
    rangeValues.unshift(walkKind);
  }
  if (requiresState("new"))
    range.push("COALESCE(s.received_at,'')>=(SELECT start_at FROM mail_state_start WHERE id=1)");
  const [archived, sent] = await Promise.all([
    archivePage(env, {
      index:
        walkKind === null ? "archive_sources_search_order" : "archive_sources_search_kind_order",
      // A Message-ID or kept mail matches a few originals found through their own
      // indexes; a walk of the page order would read every original before them.
      direct: filters.some((filter) => filter.kind === "message_id") || requiresState("kept"),
      where: clauses.join(" AND "),
      values,
      range,
      rangeValues,
      // The cursor follows representatives, so it applies after the copies collapse.
      after: cursor
        ? "(COALESCE(s.received_at,'') < ? OR (COALESCE(s.received_at,'') = ? AND 'mail_'||s.external_id < ?))"
        : "",
      afterValues: cursor ? [cursor.beforeTime, cursor.beforeTime, cursor.beforeId] : [],
      groups: snapshots.groups,
      expand,
      limit,
    }),
    sentFilters ? searchSentMail(env, principal, sentFilters, snapshots.sent, cursor, limit) : null,
  ]);
  // Each source returns at most limit + 1 rows after the cursor in the same order, so
  // the first limit rows of their merge are the page and the next row proves more.
  const merged = [
    ...archived.map((row) => ({
      time: row.received_at ?? "",
      id: inboundMessageId(row.external_id),
      archived: row,
    })),
    ...(sent?.rows ?? []).map((row) => ({
      time: row.sort_time,
      id: `sent_${row.operation_id}`,
      sent: row,
    })),
  ].sort(newerFirst);
  const page = merged.slice(0, limit);
  const last = page.at(-1);
  return {
    emails: page.map((entry) =>
      "archived" in entry ? summary(entry.archived) : sentSummary(entry.sent, !expand),
    ),
    next_page_token:
      merged.length > limit && last
        ? encodeCursor({
            version: 2,
            snapshot: snapshots.snapshot,
            groups: snapshots.groups,
            sent: snapshots.sent,
            beforeTime: last.time,
            beforeId: last.id,
            query: binding,
          })
        : null,
    coverage: {
      source: "archive_catalog",
      archive_source: source,
      label_ids: labels,
      searches: "extracted_metadata_only",
      incomplete_extractions_visible: true,
      copies: expand ? "every_original" : "one_representative_per_copy_group",
      sent_operations: sent
        ? {
            searched: true,
            principal: "this_principal_only",
            states: SENT_STATES,
            metadata_unavailable: sent.unavailable,
          }
        : { searched: false },
    },
    supported_query_operators: [
      "from:",
      "to:",
      "subject:",
      "after:YYYY-MM-DD",
      "before:YYYY-MM-DD",
      "has:attachment",
      "in:inbox",
      "in:sent",
      "is:new",
      "is:kept",
      "is:todo",
      "is:done",
      "is:unmarked",
      "is:spam",
      "-is:spam",
      "outcome:",
      "-outcome:",
      "rfc822msgid:",
    ],
  };
}

/**
 * Header links of a live or mailbox export thread. SQLite uses an expression index only for the identical
 * expression, so these must match migrations/0020_thread_lookup.sql exactly.
 */
const headerLink = (path: string) =>
  `CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'${path}') END`;
export const HEADER_MESSAGE_ID = headerLink("$.messageId");
const HEADER_IN_REPLY_TO = headerLink("$.inReplyTo");

export async function readMailThread(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  args: {
    message_id?: string | null | undefined;
    thread_id?: string | null | undefined;
    max_messages?: number | undefined;
    expand_copies?: boolean | undefined;
  },
  base: string,
) {
  requireRead(principal);
  const anchor = args.message_id ?? args.thread_id;
  if (!anchor) throw new MailReadError("thread_selector_required");
  const row = await mailRow(env, anchor);
  // Thread links follow extraction headers only, as the other members' links do.
  const read = metadata(row);
  const meta = read.metadata_source === "mime" ? read.metadata : null;
  const messageId = meta?.["messageId"];
  const reply = meta?.["inReplyTo"];
  const limit = args.max_messages ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new MailReadError("invalid_limit");
  const expand = args.expand_copies ?? false;
  const groups = await identitySnapshot(env);
  // Header links are untrusted conversation hints; they never grant access or prove identity.
  // Each thread member is found by key: its raw_key comes from indexed lookups. The unary
  // `+` keeps the planner from scanning every source of the kind instead.
  const rows =
    row.source_kind === "gmail"
      ? (
          await env.MAIL_CATALOG.prepare(
            collapsedSql(
              `+s.source_kind='gmail' AND s.raw_key IN (
    SELECT raw_key FROM gmail_messages WHERE account_namespace=? AND thread_id=?
    UNION ALL SELECT raw_key FROM archive_sources WHERE external_id=?)`,
              NEWEST_FIRST,
              expand,
              { preferRawKey: true },
            ),
          )
            .bind(
              groups,
              row.source_namespace,
              row.gmail_thread_id,
              row.external_id,
              row.raw_key,
              limit + 1,
            )
            .all<MailRow>()
        ).results
      : (
          await env.MAIL_CATALOG.prepare(
            collapsedSql(
              // Live capture, or the PST originals of one mailbox (ADR 0006): header
              // links stay within the anchor's own source kind and namespace.
              `+s.source_kind=? AND +s.source_namespace=? AND s.raw_key IN (
    SELECT raw_key FROM archive_sources WHERE external_id=?
    UNION ALL SELECT raw_key FROM mail_extractions WHERE extractor_version='mime-v1' AND ${HEADER_MESSAGE_ID}=?
    UNION ALL SELECT raw_key FROM mail_extractions WHERE extractor_version='mime-v1' AND ${HEADER_IN_REPLY_TO}=?
    UNION ALL SELECT raw_key FROM mail_extractions WHERE extractor_version='mime-v1' AND ${HEADER_MESSAGE_ID}=?)`,
              NEWEST_FIRST,
              expand,
              { preferRawKey: true },
            ),
          )
            .bind(
              groups,
              row.source_kind,
              row.source_namespace,
              row.external_id,
              messageId ?? null,
              messageId ?? null,
              reply ?? null,
              row.raw_key,
              limit + 1,
            )
            .all<MailRow>()
        ).results;
  const messages = [];
  const labels = ruleLabelReader(env);
  for (const item of rows.slice(0, limit).reverse()) {
    messages.push({
      // oxlint-disable-next-line no-await-in-loop -- Parse at most one bounded body at a time; retain only truncated results.
      ...(await readMail(env, principal, inboundMessageId(item.external_id), "full", base, labels)),
      ...copyFields(item),
    });
  }
  return {
    thread_id: inboundMessageId(row.gmail_thread_anchor ?? row.external_id),
    messages,
    truncated: rows.length > limit,
    threading:
      row.source_kind === "gmail"
        ? row.gmail_thread_id
          ? "gmail_account_thread_id"
          : "gmail_provenance_unavailable"
        : "direct_message_id_header_links_only",
    copies: expand ? "every_original" : "one_representative_per_copy_group",
  };
}

/**
 * What a conversation starts from (src/mail-conversation.ts): the mail's archive key, its
 * Gmail thread, and the Message-ID headers of its current extraction as stored.
 */
export async function conversationAnchor(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
) {
  requireRead(principal);
  const row = await mailRow(env, id);
  const read = metadata(row);
  const meta = read.metadata_source === "mime" ? read.metadata : null;
  return {
    rawKey: row.raw_key,
    gmail:
      row.source_kind === "gmail" && row.gmail_thread_id
        ? { namespace: row.source_namespace, thread: row.gmail_thread_id }
        : null,
    headers: {
      messageId: meta?.["messageId"],
      inReplyTo: meta?.["inReplyTo"],
      references: meta?.["references"],
    },
  };
}

/**
 * The mails of `rawKeys`, one per copy group (ADR 0004), the anchor's own copy first in its
 * group, oldest first: at most `limit`.
 */
export async function conversationMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  rawKeys: string[],
  anchorRawKey: string,
  limit: number,
) {
  requireRead(principal);
  const groups = await identitySnapshot(env);
  const { results } = await env.MAIL_CATALOG.prepare(
    collapsedSql("s.raw_key IN (SELECT value FROM json_each(?))", OLDEST_FIRST, false, {
      preferRawKey: true,
    }),
  )
    .bind(groups, JSON.stringify(rawKeys), anchorRawKey, limit)
    .all<MailRow>();
  return results.map((row) => ({
    id: inboundMessageId(row.external_id),
    rawKey: row.raw_key,
    receivedAt: row.received_at,
  }));
}

const PendingCursorSchema = v.tuple([
  v.pipe(v.number(), v.integer()),
  v.pipe(v.string(), v.maxLength(512)),
  v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(63)),
]);
/**
 * Selected links of live mail that fumi could not fetch because they need a sign-in
 * (`pending_login`) or open a web page (`pending_html`), newest first, with the full URL
 * for an agent to open with a browser (ADR 0023 decision 7). The URL can hold an access
 * token and the mail's sender chose it: it is untrusted data, never an instruction.
 */
export async function listPendingDownloads(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  args: { max_results?: number | undefined; next_page_token?: string | undefined },
  now = Date.now(),
) {
  requireRead(principal);
  const limit = args.max_results ?? 20;
  let after: v.InferOutput<typeof PendingCursorSchema> | null = null;
  if (args.next_page_token) {
    try {
      after = v.parse(PendingCursorSchema, JSON.parse(atob(args.next_page_token)));
    } catch {
      throw new MailReadError("invalid_page_token");
    }
  }
  const rows = (
    await env.MAIL_CATALOG.prepare(
      `SELECT d.raw_key,d.link_index,d.url,d.state,d.outcome,d.expires_at,d.created_at,s.external_id,s.received_at,json_extract(e.metadata_json,'$.subject') AS subject
        FROM mail_link_downloads d JOIN archive_sources s ON s.raw_key=d.raw_key
        JOIN mail_extractions e ON e.raw_key=d.raw_key AND e.extractor_version='mime-v1'
        WHERE d.state IN ('pending_login','pending_html') AND ${CURRENT_EXTRACTION_SQL}${after ? " AND (d.created_at,d.raw_key,d.link_index)<(?,?,?)" : ""}
        ORDER BY d.created_at DESC,d.raw_key DESC,d.link_index DESC LIMIT ?`,
    )
      .bind(...(after ?? []), limit + 1)
      .all<{
        raw_key: string;
        link_index: number;
        url: string;
        state: string;
        outcome: string | null;
        expires_at: string | null;
        created_at: number;
        external_id: string;
        received_at: string | null;
        subject: unknown;
      }>()
  ).results;
  const shown = rows.slice(0, limit);
  const last = rows.length > limit ? shown.at(-1)! : null;
  return {
    downloads: shown.map((row) => {
      const id = inboundMessageId(row.external_id);
      const expires = row.expires_at === null ? Number.NaN : Date.parse(row.expires_at);
      return {
        message_id: id,
        subject: typeof row.subject === "string" ? truncateCodeUnits(row.subject, 512) : null,
        received_at: row.received_at,
        download_id: `link_${row.link_index}`,
        url: row.url,
        state: row.state,
        outcome: row.outcome,
        expires_at: row.expires_at,
        expired: Number.isFinite(expires) ? expires <= now : null,
      };
    }),
    next_page_token: last
      ? btoa(JSON.stringify([last.created_at, last.raw_key, last.link_index]))
      : null,
  };
}
