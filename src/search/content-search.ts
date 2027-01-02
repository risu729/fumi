import { NonRetryableError } from "cloudflare:workflows";
import * as v from "valibot";
import { freshMailListItems } from "../mail/mail-list-items.ts";
import { parseContentSearch } from "./query-parser.ts";
import {
  CURRENT_EXTRACTION_SQL,
  SMS_MANIFEST,
  type MailReadEnvironment,
} from "../shared/mail-record.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { decodePageToken, encodePageToken } from "../shared/page-token.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";
import { pairBoundary, truncateCodeUnits } from "../shared/utf16.ts";
import { conversionPartId, DOWNLOAD_PART_BASE } from "../extraction/conversion-part.ts";
import {
  isNativeSearchTextMime,
  isNonDocumentMime,
  resolveAttachmentMime,
} from "../extraction/attachment-mime.ts";
import {
  bodyChunks,
  chunks,
  HTML_TEXT,
  insertChunk,
  InvalidSearchSource,
  UnsupportedEncoding,
  verifiedText,
  type Chunk,
} from "./search-text.ts";
import { CURRENT_IDENTITY_SQL } from "../catalog/mail-identity.ts";
import { closeScan, FULL_SCAN, openScan } from "../shared/scan-schedule.ts";
import { searchSentBodies, sentBodyCoverage, type SentChunkRow } from "./sent-body-search.ts";

/**
 * What the index holds of a message, and how. A new version rebuilds the entry of every
 * message (`repairContentSearch`); until then the old entry is searched.
 * text-v3: HTML bodies, and chunk IDs by time (#802).
 */
const VERSION = "text-v3";
interface Extraction {
  raw_key: string;
  received_at: string | null;
  manifest_key: string;
  body_text_key: string | null;
  body_html_key: string | null;
  attachments_json: string;
}
interface Part {
  index: number;
  mimeType: string;
  filename?: string | null;
  key: string;
  size: number;
  sha256: string;
}
interface FetchedDownload {
  link_index: number;
  object_key: string;
  sha256: string;
  size: number;
  mime_type: string | null;
  filename: string | null;
}
interface Conversion {
  part_index: number;
  state: string;
  failure_code: string | null;
  result_key: string | null;
  result_sha256: string | null;
  source_key: string;
  source_sha256: string;
  source_size: number;
  representation: string | null;
  policy_hash: string;
}

/** Bounded rebuild from immutable MIME derivatives; never fetches message URLs. */
export async function indexMailContent(
  env: MailReadEnvironment,
  source: Extraction,
  expectedInstanceId?: string,
) {
  const entries: Chunk[] = [];
  const omitted: string[] = [];
  const stored = async (key: string) => {
    const sha256 = key.split("/").at(-1)!;
    return { sha256, text: await verifiedText(env.MAIL_ARCHIVE, key, sha256, 6 * 1024 * 1024) };
  };
  const plain = source.body_text_key ? await stored(source.body_text_key) : null;
  const body = await bodyChunks(
    plain,
    source.body_html_key ? () => stored(source.body_html_key!) : null,
  );
  entries.push(...body.entries);
  omitted.push(...body.omitted);
  const attachments = JSON.parse(source.attachments_json) as Part[];
  const [conversions, fetchedDownloads] = await Promise.all([
    env.MAIL_CATALOG.prepare(
      "SELECT part_index,state,failure_code,result_key,result_sha256,source_key,source_sha256,source_size,representation,policy_hash FROM attachment_conversions WHERE raw_key=? AND manifest_key=? ORDER BY part_index",
    )
      .bind(source.raw_key, source.manifest_key)
      .all<Conversion>()
      .then((result) => result.results),
    env.MAIL_CATALOG.prepare(
      "SELECT link_index,object_key,sha256,size,mime_type,filename FROM mail_link_downloads WHERE raw_key=? AND state='fetched' ORDER BY link_index",
    )
      .bind(source.raw_key)
      .all<FetchedDownload>()
      .then((result) => result.results),
  ]);
  const conversionSnapshot = JSON.stringify(
    conversions.map((c) => [c.part_index, c.state, c.result_sha256, c.policy_hash]),
  );
  const downloadSnapshot = JSON.stringify(fetchedDownloads.map((d) => [d.link_index, d.sha256]));
  let selected = 0;
  let derivedSelected = 0;
  let derivedCharacters = 0;
  // A converted attachment or downloaded file (ADR 0023): its text joins the index
  // within one budget of four derivatives and 64,000 characters.
  const indexConverted = async (
    id: string,
    originalSha256: string,
    converted: Conversion | undefined,
  ) => {
    if (converted?.state === "complete" && converted.result_key && converted.result_sha256) {
      if (["local_zip_manifest", "local_decrypted_pdf"].includes(converted.representation ?? "")) {
        omitted.push(`${id}:derivative_available_without_searchable_text`);
        return;
      }
      if (derivedSelected >= 4 || derivedCharacters >= 64000) {
        omitted.push(`${id}:derivative_search_count_or_character_limit`);
        return;
      }
      const text = await verifiedText(
        env.MAIL_ARCHIVE,
        converted.result_key,
        converted.result_sha256,
        256 * 1024,
      );
      const projected = truncateCodeUnits(text, 64000 - derivedCharacters);
      entries.push(
        ...chunks(projected, `converted_${id.replace(/^part_/u, "")}`, converted.result_sha256).map(
          (chunk) => ({
            ...chunk,
            original_sha256: originalSha256,
            representation: converted.representation ?? "derived_text",
            source_part: id,
          }),
        ),
      );
      derivedSelected++;
      derivedCharacters += projected.length;
      if (projected.length < text.length) {
        omitted.push(`${id}:derivative_search_truncated`);
        // A cut moved back to keep a surrogate pair whole still spends the whole budget.
        derivedCharacters = 64000;
      }
    } else
      omitted.push(
        `${id}:${converted?.failure_code ?? converted?.state ?? "conversion_not_enabled_or_pending"}`,
      );
  };
  const indexNativeText = async (
    id: string,
    objectKey: string,
    sha256: string,
    size: number,
    withSourcePart: boolean,
  ) => {
    if (size > 64 * 1024 || selected >= 8) {
      omitted.push(`${id}:size_or_count_limit`);
      return;
    }
    let text: string;
    try {
      text = await verifiedText(env.MAIL_ARCHIVE, objectKey, sha256, 64 * 1024);
    } catch (error) {
      if (!(error instanceof UnsupportedEncoding)) throw error;
      omitted.push(`${id}:unsupported_encoding`);
      return;
    }
    selected += 1;
    entries.push(
      ...chunks(truncateCodeUnits(text, 16_000), id, sha256).map((chunk) =>
        withSourcePart ? { ...chunk, source_part: id } : chunk,
      ),
    );
    if (text.length > 16_000) omitted.push(`${id}:truncated`);
  };
  for (const part of attachments) {
    const effectiveMime = resolveAttachmentMime(part.mimeType, part.filename);
    if (isNativeSearchTextMime(effectiveMime)) {
      // oxlint-disable-next-line no-await-in-loop -- Keep attachment reads sequential and bounded.
      await indexNativeText(`part_${part.index}`, part.key, part.sha256, part.size, false);
      continue;
    }
    if (isNonDocumentMime(effectiveMime)) continue;
    // oxlint-disable-next-line no-await-in-loop -- At most four immutable, bounded derivative objects per message.
    await indexConverted(
      `part_${part.index}`,
      part.sha256,
      conversions.find((c) => c.part_index === part.index && c.source_sha256 === part.sha256),
    );
  }
  const nativeDownloadParts = new Set<number>();
  for (const download of fetchedDownloads) {
    const effectiveMime = resolveAttachmentMime(download.mime_type, download.filename);
    if (!isNativeSearchTextMime(effectiveMime)) continue;
    const partIndex = DOWNLOAD_PART_BASE + download.link_index;
    nativeDownloadParts.add(partIndex);
    // oxlint-disable-next-line no-await-in-loop -- Keep reads sequential and bounded.
    await indexNativeText(
      conversionPartId(partIndex),
      download.object_key,
      download.sha256,
      download.size,
      true,
    );
  }
  for (const download of conversions.filter((c) => c.part_index >= DOWNLOAD_PART_BASE)) {
    if (nativeDownloadParts.has(download.part_index)) continue;
    const id = conversionPartId(download.part_index);
    // Legacy fallback: a plain-text download row blocked before #811 still indexes directly.
    if (download.state === "blocked" && download.failure_code === "native_text_indexed") {
      // oxlint-disable-next-line no-await-in-loop -- Keep reads sequential and bounded.
      await indexNativeText(
        id,
        download.source_key,
        download.source_sha256,
        download.source_size,
        true,
      );
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- Same bounded budget as attachments.
    await indexConverted(id, download.source_sha256, download);
  }
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const attempt = processingFence(expectedInstanceId);
  // Only a current extraction is published: its original is still present and unchanged.
  const guard = `EXISTS (SELECT 1 FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key WHERE e.raw_key=? AND e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL} AND e.manifest_key=?${attempt.sql}) AND (SELECT json_group_array(json_array(part_index,state,result_sha256,policy_hash)) FROM (SELECT part_index,state,result_sha256,policy_hash FROM attachment_conversions WHERE raw_key=? AND manifest_key=? ORDER BY part_index))=? AND (SELECT json_group_array(json_array(link_index,sha256)) FROM (SELECT link_index,sha256 FROM mail_link_downloads WHERE raw_key=? AND state='fetched' ORDER BY link_index))=?`;
  const guardValues = [
    source.raw_key,
    source.manifest_key,
    ...attempt.bindings,
    source.raw_key,
    source.manifest_key,
    conversionSnapshot,
    source.raw_key,
    downloadSnapshot,
  ];
  const coverage = JSON.stringify({
    version: VERSION,
    omitted,
    chunks: entries.length,
    conversions: conversions.map((c) => ({
      part: conversionPartId(c.part_index),
      state: c.state,
      failure_code: c.failure_code,
      representation: c.representation,
    })),
  });
  // Every mutation uses the same extraction fence. D1 batches commit atomically.
  const results = await db.batch([
    db
      .prepare(`DELETE FROM mail_search_chunks WHERE raw_key=? AND ${guard}`)
      .bind(source.raw_key, ...guardValues),
    ...entries.map((entry) =>
      insertChunk(db, source.raw_key, Date.parse(source.received_at ?? ""), entry, {
        sql: guard,
        values: guardValues,
      }),
    ),
    db
      .prepare(`INSERT INTO mail_search_documents(raw_key,manifest_key,status,coverage_json,next_attempt_at) SELECT ?,?,'ready',?,0 WHERE ${guard}
      ON CONFLICT(raw_key) DO UPDATE SET manifest_key=excluded.manifest_key,status='ready',coverage_json=excluded.coverage_json,next_attempt_at=0`)
      .bind(source.raw_key, source.manifest_key, coverage, ...guardValues),
  ]);
  return (results.at(-1)?.meta.changes ?? 0) > 0;
}

const PROJECTION_COLUMNS =
  "e.raw_key,s.received_at,e.manifest_key,e.body_text_key,e.body_html_key,e.attachments_json";

function processingFence(expectedInstanceId?: string) {
  return expectedInstanceId === undefined
    ? { sql: "", bindings: [] }
    : {
        sql: ` AND e.instance_id=? AND EXISTS (SELECT 1 FROM processing_jobs j JOIN archive_sources s ON s.raw_key=j.raw_key WHERE j.raw_key=e.raw_key AND j.pipeline_version='mime-v1' AND j.instance_id=? AND j.state='complete' AND s.raw_state='present')`,
        bindings: [expectedInstanceId, expectedInstanceId],
      };
}

/** A searched entry `d` that an older version wrote. */
const OUTDATED_SQL = (d: string) =>
  `(${d}.status='ready' AND json_extract(${d}.coverage_json,'$.version') IS NOT '${VERSION}')`;

/** Has the mail tried again in five minutes. An entry of an older version stays searched. */
async function deferContentIndex(
  env: MailReadEnvironment,
  source: Extraction,
  now: number,
  expectedInstanceId?: string,
) {
  const attempt = processingFence(expectedInstanceId);
  await env.MAIL_CATALOG.prepare(`INSERT INTO mail_search_documents(raw_key,manifest_key,status,coverage_json,next_attempt_at)
    SELECT ?,?,'retry','{}',? WHERE EXISTS (SELECT 1 FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key WHERE e.raw_key=? AND ${CURRENT_EXTRACTION_SQL} AND e.manifest_key=?${attempt.sql})
    ON CONFLICT(raw_key) DO UPDATE SET next_attempt_at=excluded.next_attempt_at
    WHERE mail_search_documents.manifest_key=excluded.manifest_key
      AND (mail_search_documents.status='retry' OR ${OUTDATED_SQL("mail_search_documents")})`)
    .bind(
      source.raw_key,
      source.manifest_key,
      now + 300_000,
      source.raw_key,
      source.manifest_key,
      ...attempt.bindings,
    )
    .run();
}

/** One local projection after MIME completion; paid processing remains separate. */
export async function indexContentSearchSource(
  env: MailReadEnvironment,
  rawKey: string,
  /** The processing attempt whose extraction it is; without one, the current extraction's. */
  expectedInstanceId?: string,
  now = Date.now(),
) {
  const attempt = processingFence(expectedInstanceId);
  const source =
    await env.MAIL_CATALOG.prepare(`SELECT ${PROJECTION_COLUMNS},d.status='ready' AND d.manifest_key=e.manifest_key AND NOT ${OUTDATED_SQL("d")} AS indexed
    FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key LEFT JOIN mail_search_documents d ON d.raw_key=e.raw_key
    WHERE e.raw_key=? AND e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL}${attempt.sql}`)
      .bind(rawKey, ...attempt.bindings)
      .first<Extraction & { indexed: 0 | 1 | null }>();
  if (!source) return { status: "skipped" };
  if (source.indexed) return { status: "ready" };
  try {
    return {
      status: (await indexMailContent(env, source, expectedInstanceId)) ? "ready" : "skipped",
    };
  } catch (error) {
    await deferContentIndex(env, source, now, expectedInstanceId);
    // The deferred row is kept; Workflow retries of the same object cannot help.
    if (error instanceof InvalidSearchSource)
      throw new NonRetryableError("Content indexing unavailable");
    // oxlint-disable-next-line preserve-caught-error -- Causes can contain mail and SQL parameters.
    throw new Error("Content indexing unavailable");
  }
}

/** The messages that one run of the repair reads, one after the other. */
export const REPAIR_LIMIT = 50;
/** Messages without a projection of this version, but for one that failed just now. */
const MISSING_PROJECTION_SQL = `${CURRENT_EXTRACTION_SQL} AND (d.raw_key IS NULL OR d.manifest_key!=e.manifest_key OR (${OUTDATED_SQL("d")} AND d.next_attempt_at<=?))`;
/** The same, and messages with a projection retry due. */
const PROJECTION_WORK_SQL = `${CURRENT_EXTRACTION_SQL} AND (d.raw_key IS NULL OR d.manifest_key!=e.manifest_key OR ((d.status='retry' OR ${OUTDATED_SQL("d")}) AND d.next_attempt_at<=?))`;
/** Whether the message of a row is searched already, by the entry of an older version. */
const SEARCHED_SQL = "COALESCE(d.status='ready' AND d.manifest_key=e.manifest_key,0)";
// What no search finds goes first, so that a new version cannot hold it up. Then the newest
// first: while a new version is filled in, what it has is the newest mail.
const PROJECTION_ORDER = `ORDER BY ${SEARCHED_SQL},CASE s.source_kind WHEN 'email_routing' THEN 0 ELSE 1 END,COALESCE(d.next_attempt_at,0),s.received_at DESC,e.raw_key LIMIT ?`;

/**
 * The MIME Workflow indexes each message itself; this pass repairs what it missed. A
 * scheduled run reads the messages whose projection a trigger removed
 * (`mail_search_pending`) and the retries that are due; a full pass (scan-schedule.ts)
 * first looks for messages without a projection across the whole catalog.
 */
export async function repairContentSearch(
  env: MailReadEnvironment,
  now = Date.now(),
  scheduled = false,
  limit = REPAIR_LIMIT,
) {
  const db = env.MAIL_CATALOG;
  let rows: Extraction[];
  // Whether this run reads all that its full pass found, and there was no more to find.
  let complete = true;
  const window = scheduled ? await openScan(db, "content_search", VERSION, now) : FULL_SCAN;
  if (!scheduled) {
    rows = (
      await db
        .prepare(`SELECT ${PROJECTION_COLUMNS}
    FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
    LEFT JOIN mail_search_documents d ON d.raw_key=e.raw_key
    WHERE ${PROJECTION_WORK_SQL} ${PROJECTION_ORDER}`)
        .bind(now, limit)
        .all<Extraction>()
    ).results;
  } else {
    // Due retries are left to the indexed query below, so they cannot keep a full pass
    // from ever coming back below its limit.
    const found = window.full
      ? (
          await db
            .prepare(`SELECT ${PROJECTION_COLUMNS},${SEARCHED_SQL} AS searched
    FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
    LEFT JOIN mail_search_documents d ON d.raw_key=e.raw_key
    WHERE ${MISSING_PROJECTION_SQL} ${PROJECTION_ORDER}`)
            .bind(now, limit)
            .all<Extraction & { searched: 0 | 1 }>()
        ).results
      : [];
    complete = found.length < limit;
    const unsearched = found.filter((row) => !row.searched);
    const outdated = found.filter((row) => row.searched);
    rows = unsearched;
    const left = limit - unsearched.length;
    if (left > 0) {
      const chosen = new Set(found.map((row) => row.raw_key));
      const due = (
        await db
          .prepare(`SELECT DISTINCT ${PROJECTION_COLUMNS}
    FROM (SELECT raw_key FROM mail_search_pending
      UNION ALL SELECT raw_key FROM mail_search_documents WHERE status='retry' AND next_attempt_at<=?) c
    CROSS JOIN mail_extractions e ON e.raw_key=c.raw_key CROSS JOIN archive_sources s ON s.raw_key=e.raw_key
    LEFT JOIN mail_search_documents d ON d.raw_key=e.raw_key
    WHERE ${PROJECTION_WORK_SQL} ${PROJECTION_ORDER}`)
          .bind(now, now, limit)
          .all<Extraction>()
      ).results;
      const retries = due.filter((row) => !chosen.has(row.raw_key));
      // Half of it is kept for the older entries, also when many retries keep failing.
      const kept = Math.min(outdated.length, Math.floor(left / 2));
      rows.push(...retries.slice(0, left - kept));
      const older = outdated.slice(0, limit - rows.length);
      rows.push(...older);
      complete &&= older.length === outdated.length;
    }
  }
  let indexed = 0;
  let deferred = 0;
  for (const row of rows) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Bound decoded mail memory to one message.
      if (await indexMailContent(env, row)) indexed += 1;
      else {
        // The extraction or conversion changed after this pass read it, and its trigger
        // removed the projection. Nothing was published, and the next pass selects the
        // source again while its extraction stays complete.
        deferred += 1;
        // oxlint-disable-next-line no-await-in-loop -- Keep the source visible to the next cheap pass.
        await env.MAIL_CATALOG.prepare(
          "INSERT OR IGNORE INTO mail_search_pending(raw_key) VALUES(?)",
        )
          .bind(row.raw_key)
          .run();
      }
    } catch {
      deferred += 1;
      // oxlint-disable-next-line no-await-in-loop -- Persist a fixed retry outcome before continuing.
      await deferContentIndex(env, row, now);
    }
  }
  if (scheduled) {
    // A pending message with a current projection, a recorded retry or no current
    // extraction needs nothing from this list.
    await env.MAIL_CATALOG.prepare(`DELETE FROM mail_search_pending WHERE NOT EXISTS (
      SELECT 1 FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN mail_search_documents d ON d.raw_key=e.raw_key
      WHERE e.raw_key=mail_search_pending.raw_key AND ${CURRENT_EXTRACTION_SQL}
      AND (d.raw_key IS NULL OR d.manifest_key!=e.manifest_key))`).run();
    if (window.full && complete) await closeScan(db, "content_search", VERSION, window, now);
  }
  await repairSearchCoverage(db, now, scheduled);
  return { indexed, deferred };
}

const COVERAGE_CHECK_INTERVAL = 24 * 60 * 60 * 1000;

/**
 * Triggers keep the coverage counts right (migration 0081), so this check should never
 * find them wrong. It reads every extraction, so a scheduled run makes it once a day.
 */
async function repairSearchCoverage(db: D1Database, now: number, scheduled: boolean) {
  const window = scheduled ? await openScan(db, "content_search_coverage", "", now) : FULL_SCAN;
  if (!window.full) return;
  if (await reconcileSearchCoverage(db))
    console.warn(JSON.stringify({ event: "content_search_coverage", status: "corrected" }));
  if (scheduled)
    await closeScan(db, "content_search_coverage", "", window, now, COVERAGE_CHECK_INTERVAL);
}

/** Sets the counts to what the tables say, and returns whether they were wrong. */
async function reconcileSearchCoverage(db: D1Database) {
  const results = await db.batch([
    db.prepare(`DELETE FROM mail_search_coverage WHERE indexed IS NOT
      (SELECT v.indexed FROM mail_search_current v WHERE v.raw_key=mail_search_coverage.raw_key)`),
    db.prepare(`INSERT INTO mail_search_coverage(raw_key,indexed) SELECT raw_key,indexed FROM mail_search_current v
      WHERE NOT EXISTS (SELECT 1 FROM mail_search_coverage c WHERE c.raw_key=v.raw_key)`),
    db.prepare(`INSERT INTO mail_search_coverage_totals(id,extracted,indexed)
      SELECT 1,COUNT(*),COALESCE(SUM(indexed),0) FROM mail_search_coverage WHERE true
      ON CONFLICT(id) DO UPDATE SET extracted=excluded.extracted,indexed=excluded.indexed
      WHERE extracted!=excluded.extracted OR indexed!=excluded.indexed`),
  ]);
  return results.some((result) => result.meta.changes > 0);
}

interface SearchInput {
  query: string;
  filters?: string | undefined;
  max_results?: number | undefined;
  next_page_token?: string | undefined;
  expand_copies?: boolean | undefined;
}
function excerpt(text: string, query: string, fallback: string) {
  const at = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu").exec(text)?.index ?? -1;
  if (at < 0) return truncateCodeUnits(fallback, 1000);
  const start = pairBoundary(text, Math.max(0, at - 150));
  const end = pairBoundary(text, Math.min(text.length, at + query.length + 150));
  return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
/**
 * A continuation token. Sent and archive chunk IDs are separate sequences, so a
 * traversal returns every sent match, newest chunk first, then every archive match;
 * `before` is the chunk ID in the index of `phase`. Tokens without `version` were issued
 * before sent mail joined content search and continue as archive-phase tokens (owner
 * decision, 2026-11-24).
 */
const tokenFields = {
  before: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  query: v.string(),
  filter: v.string(),
};
const pageTokenSchema = v.union([
  v.strictObject({
    version: v.literal(2),
    phase: v.picklist(["sent", "archive"]),
    ...tokenFields,
  }),
  v.pipe(
    v.strictObject(tokenFields),
    v.transform((token) => ({ ...token, version: 2 as const, phase: "archive" as const })),
  ),
]);
type PageToken = v.InferOutput<typeof pageTokenSchema>;
const FIRST = Number.MAX_SAFE_INTEGER;
function readPageToken(token: string, query: string, filter: string, sent: boolean) {
  const value = token.length > 8192 ? null : decodePageToken(token, pageTokenSchema);
  if (
    !value ||
    (value.phase === "sent" && !sent) ||
    value.query !== query ||
    value.filter !== filter
  )
    throw new MailReadError("invalid_page_token");
  return { phase: value.phase, before: value.before };
}
function writePageToken(token: Omit<PageToken, "version">) {
  return encodePageToken({ version: 2, ...token } satisfies PageToken);
}
interface ArchiveChunkRow {
  id: number;
  source_kind: string;
  external_id: string;
  part: string;
  ordinal: number;
  sha256: string;
  original_sha256: string | null;
  representation: string | null;
  source_part: string | null;
  text: string;
  excerpt: string;
  coverage_json: string;
  group_id: string | null;
}
function archiveMatch(row: ArchiveChunkRow, query: string, base: string) {
  const coverage = JSON.parse(row.coverage_json) as Record<string, unknown>;
  const found = excerpt(row.text, query, row.excerpt);
  if (row.source_kind === "sms")
    return {
      message_id: `sms_${row.external_id}`,
      group_id: null,
      excerpt: found,
      // An SMS has no download: read_sms returns its text, and this hash of its original.
      citation: {
        part: row.part,
        chunk: row.ordinal,
        representation: "original_text",
        raw_sha256: row.sha256,
      },
      coverage,
    };
  const file = (path: string) =>
    new URL(`/api/mail/mail_${encodeURIComponent(row.external_id)}/${path}`, base).href;
  // What the chunk was read from, whose bytes its hash is of.
  const body = row.representation === HTML_TEXT ? "html" : "text";
  return {
    message_id: `mail_${row.external_id}`,
    group_id: row.group_id,
    excerpt: found,
    citation: {
      part: row.part,
      chunk: row.ordinal,
      sha256: row.sha256,
      representation: row.representation ?? "original_text",
      original_sha256: row.original_sha256 ?? row.sha256,
      original_file_uri: file(
        row.part === "body" ? body : `attachments/${row.source_part ?? row.part}`,
      ),
      file_uri: file(
        row.part.startsWith("converted_")
          ? `conversions/${row.source_part}/${row.sha256}`
          : row.part === "body"
            ? body
            : `attachments/${row.part}`,
      ),
    },
    coverage,
  };
}
export async function searchMailContent(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  input: SearchInput,
  base: string,
  /** `sent: false` leaves out mail fumi sent and `sms: false` SMS, for a caller that cannot
   * show them. */
  options: { sent?: boolean; sms?: boolean } = {},
) {
  if (!hasScope(principal, "mail:read")) throw new MailReadError("forbidden");
  const query = input.query.trim();
  if ([...query].length < 3 || query.length > 200 || [...query].some((c) => c.charCodeAt(0) < 32))
    throw new MailReadError("invalid_content_query");
  const limit = input.max_results ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new MailReadError("invalid_limit");
  const filter = input.filters ?? "";
  const parsed = parseContentSearch(filter);
  const sentFilter = options.sent === false ? null : parsed.sent;
  const sms = options.sms !== false;
  const position = input.next_page_token
    ? readPageToken(input.next_page_token, query, filter, sentFilter !== null)
    : { phase: sentFilter ? "sent" : "archive", before: FIRST };
  const phrase = `"${query.replaceAll('"', '""')}"`;
  let next: Omit<PageToken, "version" | "query" | "filter"> | null = null;
  let sent: SentChunkRow[] = [];
  if (position.phase === "sent") {
    const rows = await searchSentBodies(
      env.MAIL_CATALOG,
      phrase,
      sentFilter!,
      position.before,
      limit + 1,
    );
    sent = rows.slice(0, limit);
    if (rows.length > limit) next = { phase: "sent", before: sent.at(-1)!.id };
  }
  // The rest of the page comes from the archive, from its first match once the sent
  // phase is done. A page full of sent matches still asks for one archive match, so a
  // token is issued only while matches remain.
  let archived: ArchiveChunkRow[] = [];
  if (!next) {
    const remaining = limit - sent.length;
    const before = position.phase === "archive" ? position.before : FIRST;
    if (parsed.archive.items) await freshMailListItems(env);
    // The FTS rowid is the chunk ID (content_rowid='id', set by the insert trigger). Ordering
    // and bounding on it lets FTS5 return matches in descending order and stop at LIMIT,
    // instead of sorting every match; results and cursors are those of the chunk ID.
    // Mail is searched through its current extraction. An SMS has none: triggers keep its
    // entry with its `sms_messages` row (migration 0090).
    const indexed = sms
      ? [
          `(e.raw_key IS NOT NULL OR (s.source_kind='sms' AND s.raw_state='present' AND d.manifest_key='${SMS_MANIFEST}'))`,
        ]
      : [];
    const rows = (
      await env.MAIL_CATALOG.prepare(`SELECT c.id,s.source_kind,s.external_id,c.part,c.ordinal,c.sha256,c.text,c.original_sha256,c.representation,c.source_part,
    snippet(mail_search_fts,0,'','','…',48) AS excerpt,d.coverage_json,i.group_id
    FROM mail_search_fts JOIN mail_search_chunks c ON c.id=mail_search_fts.rowid
    JOIN mail_search_documents d ON d.raw_key=c.raw_key AND d.status='ready'
    JOIN archive_sources s ON s.raw_key=c.raw_key
    ${sms ? "LEFT " : ""}JOIN mail_extractions e ON e.raw_key=c.raw_key AND e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL} AND e.manifest_key=d.manifest_key
    LEFT JOIN gmail_messages g ON g.raw_key=s.raw_key AND s.source_kind='gmail'
    LEFT JOIN mail_identity i ON i.raw_key=c.raw_key AND ${CURRENT_IDENTITY_SQL} AND i.status='complete' AND i.raw_sha256=s.raw_sha256
    WHERE mail_search_fts MATCH ? AND mail_search_fts.rowid<?${[...indexed, ...parsed.archive.clauses].map((clause) => ` AND ${clause}`).join("")}
    ORDER BY mail_search_fts.rowid DESC LIMIT ?`)
        .bind(phrase, before, ...parsed.archive.values, remaining + 1)
        .all<ArchiveChunkRow>()
    ).results;
    archived = rows.slice(0, remaining);
    if (rows.length > remaining) next = { phase: "archive", before: archived.at(-1)?.id ?? FIRST };
  }
  // Copies of one message index the same chunks. Within this page only, keep the first
  // match of each chunk per copy group (ADR 0004); later pages are not deduplicated.
  const seen = new Set<string>();
  const shown = archived.filter((row) => {
    if (input.expand_copies || row.group_id === null) return true;
    const key = JSON.stringify([row.group_id, row.part, row.ordinal, row.sha256]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const [coverage, sentCoverage] = await Promise.all([
    env.MAIL_CATALOG.prepare(
      "SELECT extracted AS extracted_messages,indexed AS indexed_messages FROM mail_search_coverage_totals WHERE id=1",
    ).first(),
    sentFilter ? sentBodyCoverage(env.MAIL_CATALOG) : { searched: false },
  ]);
  return {
    matches: [
      ...sent.map((row) => {
        const id = `sent_${encodeURIComponent(row.operation_id)}`;
        const text = new URL(`/api/mail/${id}/text`, base).href;
        return {
          message_id: `sent_${row.operation_id}`,
          // A sent record is never grouped with archived copies (ADR 0004).
          group_id: null,
          excerpt: excerpt(row.text, query, row.excerpt),
          citation: {
            part: row.part,
            chunk: row.ordinal,
            sha256: row.sha256,
            representation: "original_text",
            original_sha256: row.sha256,
            file_uri: text,
            original_file_uri: text,
            input_sha256: row.input_hash,
            record_uri: new URL(`/api/mail/${id}/body`, base).href,
          },
          coverage: JSON.parse(row.body_search_json) as Record<string, unknown>,
        };
      }),
      ...shown.map((row) => archiveMatch(row, query, base)),
    ],
    next_page_token: next ? writePageToken({ ...next, query, filter }) : null,
    coverage: {
      version: VERSION,
      ...coverage,
      searches: "bounded_body_text_utf8_attachments_and_completed_derivatives",
      // The counts above are of mail; every stored SMS is indexed.
      sms_searched: sms,
      pending_and_unsupported_content_excluded: true,
      semantic_search: false,
      duplicate_copies_omitted: archived.length - shown.length,
      sent_operations: sentCoverage,
    },
  };
}
