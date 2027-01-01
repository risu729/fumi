// The catalog's row of a stored mail: its columns and joins, how copies of one message collapse,
// and the fields every read of it returns.
import { decodeWords } from "postal-mime";
import { CURRENT_IDENTITY_SQL, IDENTITY_VERSION } from "../catalog/mail-identity.ts";
import { isSmimeSignature, smimeSignatureSql } from "../security/smime-view.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import {
  CURRENT_EXTRACTION_SQL,
  inboundMessageId,
  MAIL_SOURCE_SQL,
  type MailSourceKind,
  type MailReadEnvironment,
} from "../shared/mail-record.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";

export interface MailRow {
  source_kind: MailSourceKind;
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

export interface Attachment {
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
export function textPart(a: Attachment) {
  return a.representation === "mime-body-text-part"
    ? { body_text_part: true, charset: a.charset ?? null }
    : {};
}

export const MAIL_COLUMNS = `s.external_id,s.raw_key,s.received_at,s.raw_size,s.source_kind,s.source_namespace,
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

export const MAIL_JOINS = `LEFT JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.extractor_version='mime-v1'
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

export function collapsedSql(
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

export const NEWEST_FIRST = "COALESCE(s.received_at,'') DESC,s.external_id DESC";

export const OLDEST_FIRST = "COALESCE(s.received_at,'') ASC,s.external_id ASC";

/** Identity rows at or below this rowid group; the snapshot keeps pages consistent. */
export async function identitySnapshot(env: MailReadEnvironment) {
  return (await env.MAIL_CATALOG.prepare(
    "SELECT COALESCE(MAX(rowid),0) AS maximum FROM mail_identity",
  ).first<{ maximum: number }>())!.maximum;
}

export function requireRead(principal: MailPrincipal) {
  if (!hasScope(principal, "mail:read")) throw new MailReadError("forbidden");
}

export function externalId(id: string) {
  if (!/^mail_[a-zA-Z0-9-]{1,128}$/.test(id)) throw new MailReadError("invalid_message_id");
  return id.slice(5);
}

// The catalog key is (source_kind, source_namespace, external_id). Message IDs carry only
// the external ID, so never pick an arbitrary source when corrupt data shares one.
export async function sourceRow<T>(env: MailReadEnvironment, sql: string, id: string) {
  const rows = (
    await env.MAIL_CATALOG.prepare(`${sql} WHERE s.external_id=? AND ${MAIL_SOURCE_SQL} LIMIT 2`)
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

export const mailRow = (env: MailReadEnvironment, id: string) =>
  sourceRow<MailRow>(env, SELECT_MAIL, id);

/** Derived content is available only while it was extracted from the present original. */
export const extractionCurrent = (row: MailRow) => row.extraction_current === 1;

/** Extraction metadata, or else the header fields of the identity row: a mail whose
 * extraction is pending, blocked or failed still shows its subject and sender
 * (ADR 0007). The header subject has its encoded words decoded here. */
export function mailMetadata(row: MailRow): {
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

export function mailSummary(row: MailRow) {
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
    ...mailMetadata(row),
    ...copyFields(row),
  };
}

/** Present only on collapsed reads: the copy group and how many originals it has. */
export function copyFields(row: MailRow): { group_id?: string | null; copies?: number } {
  return row.copies === undefined
    ? {}
    : { group_id: row.copy_group_id ?? null, copies: row.copies };
}

/** The parts a reader sees: all but the S/MIME signature part fumi checked (ADR 0024). */
export function shownParts<T extends { mimeType: string; sha256: string }>(
  row: MailRow,
  entries: T[],
) {
  return entries.filter((entry) => !isSmimeSignature(entry, row.smime_signature_sha256));
}

/**
 * Header links of a live or mailbox export thread. SQLite uses an expression index only for the identical
 * expression, so these must match migrations/0020_thread_lookup.sql exactly.
 */
const headerLink = (path: string) =>
  `CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'${path}') END`;

export const HEADER_MESSAGE_ID = headerLink("$.messageId");

export const HEADER_IN_REPLY_TO = headerLink("$.inReplyTo");
