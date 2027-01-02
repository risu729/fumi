/**
 * The list preview and verification code of each live mail, for the owner's web client
 * ([ADR 0011](../../docs/adr/0011-verification-codes-in-the-web-client.md),
 * [verification codes](../../docs/verification-codes.md)). One `mail_previews` row per
 * live (`email_routing`) original, built from its current MIME extraction.
 *
 * Only the row's status leaves this module: the preview and the code never enter
 * Workflow step state or logs.
 */
import { codeExpiresAt } from "../extraction/code-expiry.ts";
import { DEFAULT_LIFETIME_MINUTES } from "../extraction/expiry.ts";
import { readSignIn } from "../extraction/sign-in-reading.ts";
import type { SignInReading } from "../extraction/sign-in-reading.ts";
import { objectPrefix } from "../shared/object-prefix.ts";
import { CURRENT_EXTRACTION_SQL } from "../shared/mail-record.ts";
import { previewText } from "../shared/preview-text.ts";
import { closeScan, FULL_SCAN, openScan, type ScanWindow } from "../shared/scan-schedule.ts";
import { type PreviewedSms, smsPreviewStatement } from "../sms/sms-preview.ts";
import {
  VERIFICATION_CODE_BODY_CHARACTERS,
  VERIFICATION_CODE_VERSION,
} from "../extraction/verification-code.ts";

interface PreviewEnvironment {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
}

export const PREVIEW_LIMITS = {
  /** Characters of the list preview. Choice: a row shows one or two lines. */
  characters: 160,
  /** Bytes read from the start of a text part.
   * From: the extractor reads at most twice its 3,500 characters in UTF-16 units before
   * normalizing, and a UTF-16 unit takes at most 3 bytes of UTF-8. */
  textBytes: VERIFICATION_CODE_BODY_CHARACTERS * 2 * 3,
  /** Bytes read from the start of an HTML part.
   * From: the largest HTML part that the classifier reads. It refuses a larger one; the preview
   * reads its beginning. */
  htmlBytes: 512 * 1024,
  /** Rows whose patterns are out of date are rebuilt only for mail of the last days.
   * Choice: a code is of no use after minutes, and the rest of the row stays the same. */
  rebuildMs: 7 * 24 * 60 * 60 * 1000,
  /** Rows a scheduled pass builds.
   * Choice: one R2 read and one write each, some seconds in all. A task goes on after 15 s. */
  fill: 50,
} as const;
/**
 * Live mail before this time gets no row from the scheduled fill: the owner approved
 * the backfill of live mail since 2026-11-11 (2026-12-11 03:34 UTC). The Workflow step
 * still builds a row for any live mail it processes.
 */
export const PREVIEW_FILL_FROM = "2026-11-11T00:00:00.000Z";

interface PreviewSource {
  raw_key: string;
  manifest_key: string;
  body_text_key: string | null;
  body_html_key: string | null;
  subject: string | null;
  received_at: string | null;
}

const SOURCE_COLUMNS = `e.raw_key,e.manifest_key,e.body_text_key,e.body_html_key,
  json_extract(e.metadata_json,'$.subject') AS subject,s.received_at`;
/**
 * Driven from `archive_sources`, so a query reads email_routing sources through their
 * rowid window or kind index and never the extractions of imported mail.
 */
const SOURCE_JOIN = `FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
  LEFT JOIN mail_previews p ON p.raw_key=e.raw_key`;
/** Its name and columns are fixed by migration 0076 (src/mail/mail-list-rows.ts names it too). */
const KIND_INDEX = "archive_sources_search_kind_order";
const CURRENT_MIME_SQL = `e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL}`;
const LIVE_SQL = `s.source_kind='email_routing' AND ${CURRENT_MIME_SQL}`;

/** What fumi reads at the start of the part a reader sees first: the text part, or the HTML
 * of mail without one. Null when the part is missing. */
async function storedReading(
  bucket: R2Bucket,
  source: PreviewSource,
): Promise<SignInReading | null> {
  const html = source.body_text_key ? null : source.body_html_key;
  const key = source.body_text_key ?? html;
  const part =
    key &&
    (await objectPrefix(bucket, key, html ? PREVIEW_LIMITS.htmlBytes : PREVIEW_LIMITS.textBytes));
  if (key && !part) return null;
  const start = part ? part.text : "";
  return readSignIn({
    channel: "mail",
    subject: source.subject ?? "",
    text: html ? null : start,
    html: html ? start : null,
    complete: false,
  });
}

async function build(
  env: PreviewEnvironment,
  source: PreviewSource,
  now: number,
  known?: SignInReading,
) {
  const reading = known ?? (await storedReading(env.MAIL_ARCHIVE, source));
  const text = reading && reading.text;
  // A missing body object is a lasting outcome, stored as a row without a preview so
  // that no pass selects it again until the extraction or the patterns change.
  const code = reading && reading.code;
  // Receipt plus the lifetime the mail states, or plus 30 minutes.
  const received = Date.parse(source.received_at ?? "");
  const receivedAt = Number.isFinite(received) ? received : now;
  const stated =
    code === null || text === null ? null : codeExpiresAt(source.subject ?? "", text, receivedAt);
  const expiresAt =
    code === null ? null : (stated ?? receivedAt + DEFAULT_LIFETIME_MINUTES * 60_000);
  // Written only while the extraction it was built from is still current.
  const saved = await env.MAIL_CATALOG.prepare(`INSERT INTO mail_previews
    (raw_key,manifest_key,extractor_version,preview,code_value,code_display,code_expires_at,
      code_lifetime_stated,updated_at)
    SELECT ?,?,?,?,?,?,?,?,? FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
    WHERE s.raw_key=? AND e.manifest_key=? AND ${LIVE_SQL}
    ON CONFLICT(raw_key) DO UPDATE SET manifest_key=excluded.manifest_key,
      extractor_version=excluded.extractor_version,preview=excluded.preview,
      code_value=excluded.code_value,code_display=excluded.code_display,
      code_expires_at=excluded.code_expires_at,code_lifetime_stated=excluded.code_lifetime_stated,
      updated_at=excluded.updated_at
    WHERE mail_previews.manifest_key!=excluded.manifest_key
      OR mail_previews.extractor_version<excluded.extractor_version`)
    .bind(
      source.raw_key,
      source.manifest_key,
      VERIFICATION_CODE_VERSION,
      text === null ? null : previewText(text, PREVIEW_LIMITS.characters),
      code?.value ?? null,
      code?.display ?? null,
      expiresAt,
      code === null ? null : stated === null ? 0 : 1,
      now,
      source.raw_key,
      source.manifest_key,
    )
    .run();
  // No change: the row was already current, or the extraction changed meanwhile and
  // its own Workflow step or the next full pass builds the row.
  if (saved.meta.changes === 0) return "unchanged";
  return text === null ? "missing" : "built";
}

/** The Workflow step beside routing, also run at receipt, which has the `reading` of the mail
 * in memory: builds the row of one live mail.
 * `changed` is false when this call wrote nothing, as when the row was current. */
export async function buildMailPreview(
  env: PreviewEnvironment,
  rawKey: string,
  now = Date.now(),
  reading?: SignInReading,
): Promise<{ status: string; changed: boolean }> {
  const source = await env.MAIL_CATALOG.prepare(`SELECT ${SOURCE_COLUMNS},
      p.manifest_key AS preview_manifest,p.extractor_version AS preview_version
    ${SOURCE_JOIN} WHERE s.raw_key=? AND ${LIVE_SQL}`)
    .bind(rawKey)
    .first<PreviewSource & { preview_manifest: string | null; preview_version: number | null }>();
  if (!source) return { status: "skipped", changed: false };
  if (
    source.preview_manifest === source.manifest_key &&
    (source.preview_version ?? 0) >= VERIFICATION_CODE_VERSION
  )
    return { status: "current", changed: false };
  const status = await build(env, source, now, reading);
  return { status, changed: status !== "unchanged" };
}

/** The same for SMS, whose text is in D1, so that one batch writes them all. */
async function fillSmsPreviews(db: D1Database, window: ScanWindow, now: number) {
  // The index or the rowid window, as the query of mail chooses.
  const source = window.full ? `archive_sources s INDEXED BY ${KIND_INDEX}` : "archive_sources s";
  const { results } = await db
    .prepare(`SELECT m.raw_key,m.body,m.received_at FROM ${source}
      CROSS JOIN sms_messages m ON m.raw_key=s.raw_key
      LEFT JOIN mail_previews p ON p.raw_key=m.raw_key
    WHERE ${window.full ? "" : "+"}s.source_kind='sms' AND s.rowid>? AND s.rowid<=?
      AND (p.raw_key IS NULL OR (p.extractor_version<? AND s.received_at>=?))
    ORDER BY s.received_at DESC LIMIT ?`)
    .bind(
      window.after,
      window.through,
      VERIFICATION_CODE_VERSION,
      new Date(now - PREVIEW_LIMITS.rebuildMs).toISOString(),
      PREVIEW_LIMITS.fill,
    )
    .all<PreviewedSms>();
  if (results.length === 0) return { selected: 0, built: 0 };
  const written = await db.batch(results.map((sms) => smsPreviewStatement(db, sms, now)));
  return {
    selected: results.length,
    built: written.reduce((count, { meta }) => count + Math.min(meta.changes, 1), 0),
  };
}

/**
 * Scheduled fill: rows missing since PREVIEW_FILL_FROM, rows built from another
 * extraction, and rows of the last 7 days built by older patterns; those of SMS too. A full pass
 * (scan-schedule.ts) reads all live mail and SMS; between full passes only sources added since
 * the last clean pass. Newest mail first, at most PREVIEW_LIMITS.fill rows a run.
 */
export async function repairMailPreviews(
  env: PreviewEnvironment,
  now = Date.now(),
  scheduled = false,
) {
  const db = env.MAIL_CATALOG;
  // `+sms`: the first pass that reads SMS reads all of them.
  const fingerprint = `v${VERIFICATION_CODE_VERSION}+sms`;
  const window = scheduled ? await openScan(db, "mail_previews", fingerprint, now) : FULL_SCAN;
  // A full pass walks the email_routing sources through the kind index (named, since
  // with planner statistics SQLite prefers the rowid bounds and reads every source); a
  // cheap pass walks only its rowid window ("+" keeps SQLite off the kind index there).
  const from = window.full
    ? SOURCE_JOIN.replace("archive_sources s", `archive_sources s INDEXED BY ${KIND_INDEX}`)
    : SOURCE_JOIN;
  const live = window.full ? LIVE_SQL : `+s.source_kind='email_routing' AND ${CURRENT_MIME_SQL}`;
  const rows = (
    await db
      .prepare(`SELECT ${SOURCE_COLUMNS} ${from}
    WHERE ${live} AND s.rowid>? AND s.rowid<=?
      AND ((p.raw_key IS NULL AND s.received_at>=?) OR p.manifest_key!=e.manifest_key
        OR (p.extractor_version<? AND s.received_at>=?))
    ORDER BY s.received_at DESC LIMIT ?`)
      .bind(
        window.after,
        window.through,
        PREVIEW_FILL_FROM,
        VERIFICATION_CODE_VERSION,
        new Date(now - PREVIEW_LIMITS.rebuildMs).toISOString(),
        PREVIEW_LIMITS.fill,
      )
      .all<PreviewSource>()
  ).results;
  let built = 0;
  let missing = 0;
  let deferred = 0;
  for (const row of rows) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Bound decoded mail memory to one message.
      const status = await build(env, row, now);
      if (status === "built") built += 1;
      if (status === "missing") missing += 1;
    } catch {
      // A transient read or write error: the scan stays open, so the next run tries again.
      deferred += 1;
    }
  }
  const sms = await fillSmsPreviews(db, window, now);
  if (scheduled && Math.max(rows.length, sms.selected) < PREVIEW_LIMITS.fill && deferred === 0)
    await closeScan(db, "mail_previews", fingerprint, window, now);
  return { selected: rows.length, built, missing, deferred, sms: sms.built, full: window.full };
}
