/**
 * Reply links for the conversation on the web client's mail page
 * ([web client: conversation](../../docs/web-client.md#conversation)): one
 * `mail_reply_links` row per Message-ID a mail names in its In-Reply-To or References
 * header, and the Message-ID each fumi-sent reply answers.
 *
 * Header values are untrusted claims by the sender. A link only says which mail claims
 * to answer which; it never grants access or proves identity.
 */
import { CURRENT_EXTRACTION_SQL } from "../shared/mail-record.ts";
import { closeScan, FULL_SCAN, openScan } from "../shared/scan-schedule.ts";

interface LinkEnvironment {
  MAIL_CATALOG: D1Database;
}

/** Parse version of the stored links; a higher one makes the next pass parse every mail again. */
export const REPLY_LINK_VERSION = 1;
/** IDs kept per mail: every In-Reply-To ID, then the References root and newest IDs. */
export const REPLY_LINK_IDS = 21;
/** Bytes of one Message-ID, as RFC 5322 bounds a header line. */
const MESSAGE_ID_BYTES = 998;
/** Mails a scheduled pass parses. Only three header strings (at most 4 KiB each) of each are read. */
export const REPLY_LINK_FILL_LIMIT = 500;
/** Bytes of the JSON bound to one write statement; a larger pass is split. */
const WRITE_BYTES = 256 * 1024;

const encoder = new TextEncoder();

/** Message IDs in a stored, untrusted header value; no whitespace or other controls. */
export function messageIds(value: unknown): string[] {
  return typeof value === "string" ? (value.match(/<[^\s<>\p{Cc}]+@[^\s<>\p{Cc}]+>/gu) ?? []) : [];
}

/**
 * The IDs a mail names as earlier mail: all In-Reply-To IDs (a Zendesk reply names two),
 * then the References IDs from the newest back, keeping the root, at most
 * REPLY_LINK_IDS. The mail's own Message-ID and over-long IDs are left out.
 */
export function replyLinkIds(metadata: {
  messageId?: unknown;
  inReplyTo?: unknown;
  references?: unknown;
}): string[] {
  const own = messageIds(metadata.messageId)[0];
  const usable = (id: string) => id !== own && encoder.encode(id).byteLength <= MESSAGE_ID_BYTES;
  const ids = new Set(messageIds(metadata.inReplyTo).filter(usable));
  const references = messageIds(metadata.references).filter(usable);
  if (references.length && ids.size < REPLY_LINK_IDS) ids.add(references[0]!);
  for (const id of references.slice(1).reverse()) {
    if (ids.size >= REPLY_LINK_IDS) break;
    ids.add(id);
  }
  return [...ids].slice(0, REPLY_LINK_IDS);
}

const header = (path: string) =>
  `CASE WHEN json_valid(e.metadata_json) THEN json_extract(e.metadata_json,'${path}') END`;

interface LinkSource {
  raw_key: string;
  manifest_key: string;
  message_id: unknown;
  in_reply_to: unknown;
  references_value: unknown;
}

/**
 * Writes the links of parsed mails in three statements per chunk: the old links go,
 * the new ones and the extraction they came from are stored, each only while that
 * extraction is still current.
 */
async function write(
  db: D1Database,
  rows: { raw_key: string; manifest_key: string; ids: string[] }[],
  now: number,
) {
  const current = `EXISTS (SELECT 1 FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
    WHERE s.raw_key=json_extract(j.value,'$[0]') AND e.manifest_key=json_extract(j.value,'$[1]')
      AND e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL})`;
  const chunks: (typeof rows)[] = [];
  let chunk: typeof rows = [];
  let size = 0;
  // Sized by the links JSON, which repeats both keys for every ID: a pass of 500 mails
  // naming 21 IDs of up to 998 bytes would bind about 10 MB, and D1 refuses a bound
  // string over 2 MB.
  for (const row of rows) {
    const keys = encoder.encode(JSON.stringify([row.raw_key, row.manifest_key])).byteLength;
    const bytes = row.ids.reduce(
      (sum, id) => sum + keys + encoder.encode(JSON.stringify(id)).byteLength,
      keys,
    );
    if (chunk.length && size + bytes > WRITE_BYTES) {
      chunks.push(chunk);
      chunk = [];
      size = 0;
    }
    chunk.push(row);
    size += bytes;
  }
  if (chunk.length) chunks.push(chunk);
  for (const part of chunks) {
    const sources = JSON.stringify(part.map((row) => [row.raw_key, row.manifest_key]));
    const links = JSON.stringify(
      part.flatMap((row) => row.ids.map((id) => [row.raw_key, row.manifest_key, id])),
    );
    // oxlint-disable-next-line no-await-in-loop -- One bounded batch at a time.
    await db.batch([
      db
        .prepare(
          `DELETE FROM mail_reply_links WHERE raw_key IN (SELECT json_extract(j.value,'$[0]') FROM json_each(?) j WHERE ${current})`,
        )
        .bind(sources),
      db
        .prepare(
          `INSERT OR IGNORE INTO mail_reply_links(raw_key,message_id)
          SELECT json_extract(j.value,'$[0]'),json_extract(j.value,'$[2]') FROM json_each(?) j WHERE ${current}`,
        )
        .bind(links),
      db
        .prepare(
          `INSERT INTO mail_reply_link_sources(raw_key,manifest_key,version,updated_at)
          SELECT json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]'),?,? FROM json_each(?) j WHERE ${current}
          ON CONFLICT(raw_key) DO UPDATE SET manifest_key=excluded.manifest_key,
            version=excluded.version,updated_at=excluded.updated_at`,
        )
        .bind(REPLY_LINK_VERSION, now, sources),
    ]);
  }
}

function parse(row: LinkSource) {
  return {
    raw_key: row.raw_key,
    manifest_key: row.manifest_key,
    ids: replyLinkIds({
      messageId: row.message_id,
      inReplyTo: row.in_reply_to,
      references: row.references_value,
    }),
  };
}

/** Mails whose links are missing, were parsed from another extraction or by an older version. */
const SOURCE_SQL = `SELECT e.raw_key,e.manifest_key,${header("$.messageId")} AS message_id,
    ${header("$.inReplyTo")} AS in_reply_to,${header("$.references")} AS references_value
  FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
    LEFT JOIN mail_reply_link_sources r ON r.raw_key=s.raw_key
  WHERE e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL}
    AND (r.raw_key IS NULL OR r.manifest_key!=e.manifest_key OR r.version<?)`;

/**
 * The Workflow step after extraction: parses the links of one mail, so a new reply is
 * found from its parent without waiting for the next full scheduled pass (a cheap pass
 * can move past a source whose extraction was not complete yet).
 */
export async function buildMailReplyLinks(env: LinkEnvironment, rawKey: string, now = Date.now()) {
  const row = await env.MAIL_CATALOG.prepare(`${SOURCE_SQL} AND s.raw_key=?`)
    .bind(REPLY_LINK_VERSION, rawKey)
    .first<LinkSource>();
  if (!row) return { status: "current" };
  const parsed = parse(row);
  await write(env.MAIL_CATALOG, [parsed], now);
  return { status: "linked", links: parsed.ids.length };
}

/**
 * Scheduled fill: parses the reply headers of every mail (any source) whose links are
 * missing, were parsed from another extraction or by an older version. A full pass
 * (scan-schedule.ts) reads all sources; between full passes only sources added since the
 * last clean pass. At most `limit` mails a run, oldest source first.
 */
export async function repairMailReplyLinks(
  env: LinkEnvironment,
  now = Date.now(),
  scheduled = false,
  limit = REPLY_LINK_FILL_LIMIT,
) {
  const db = env.MAIL_CATALOG;
  const fingerprint = `v${REPLY_LINK_VERSION}`;
  const window = scheduled ? await openScan(db, "mail_reply_links", fingerprint, now) : FULL_SCAN;
  const rows = (
    await db
      .prepare(`${SOURCE_SQL} AND s.rowid>? AND s.rowid<=? ORDER BY s.rowid LIMIT ?`)
      .bind(REPLY_LINK_VERSION, window.after, window.through, limit)
      .all<LinkSource>()
  ).results;
  const parsed = rows.map(parse);
  await write(db, parsed, now);
  if (scheduled && rows.length < limit)
    await closeScan(db, "mail_reply_links", fingerprint, window, now);
  return {
    selected: rows.length,
    linked: parsed.filter((row) => row.ids.length).length,
    links: parsed.reduce((sum, row) => sum + row.ids.length, 0),
    full: window.full,
  };
}
