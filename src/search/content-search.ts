import { SEARCH_LIMITS } from "./search-limits.ts";
import { CONVERSION_LIMITS } from "../extraction/attachment-conversion-limits.ts";
import { NonRetryableError } from "cloudflare:workflows";
import * as v from "valibot";
import { freshMailListItems } from "../mail/mail-list-items.ts";
import { parseContentSearch } from "./query-parser.ts";
import {
  CURRENT_EXTRACTION_SQL,
  SENT_MANIFEST,
  SENT_STATES,
  SENT_STATES_SQL,
  SMS_MANIFEST,
  type MailReadEnvironment,
} from "../shared/mail-record.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { PAGE_LIMITS, decodePageToken, encodePageToken } from "../shared/page-token.ts";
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
  INDEX_VERSION,
  InvalidSearchSource,
  OUTDATED_SQL,
  publishEntry,
  UnsupportedEncoding,
  verifiedText,
  type Chunk,
} from "./search-text.ts";
import { CURRENT_IDENTITY_SQL } from "../catalog/mail-identity.ts";
import { closeScan, FULL_SCAN, openScan } from "../shared/scan-schedule.ts";
import { repairSentBodies } from "./sent-body-search.ts";

export const CONTENT_INDEX_LIMITS = {
  /** The messages that one run of the repair reads, one after the other.
   * Choice: each reads a body and up to twelve files. A run that is full is followed by another. */
  repair: 50,
  /** How long until a message that could not be indexed is tried again.
   * Choice: R2 or D1 is back by then; the hourly sweep does it. */
  againMs: 5 * 60_000,
  /** How often a scheduled run compares the coverage counts with the tables.
   * Choice: once a day, as it reads every extraction and should never find them wrong. */
  coverageCheckMs: 24 * 60 * 60 * 1000,
  /** A body as it is stored.
   * From: above what the extractor keeps of one (`MIME_LIMITS.decodedBodyBytes`, 4 MiB). */
  bodyBytes: 6 * 1024 * 1024,
  /** Plain-text attachments of one message that are indexed.
   * Choice: more of them are logs or source files. */
  textFiles: 8,
  /** Bytes of such a file. Choice: a larger one is data, not text that one searches for. */
  textFileBytes: 64 * 1024,
  /** Characters of it that are indexed. Choice: five chunks. */
  textFileCharacters: 16_000,
  /** Converted attachments and downloaded files of one message that are indexed (ADR 0023).
   * Choice: a mail has one or two documents. */
  converted: 4,
  /** Characters of all of them together.
   * From: with the body's `bodyCharacters` and eight files of text, some 90 chunks. */
  convertedCharacters: 64_000,
} as const;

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
    return {
      sha256,
      text: await verifiedText(env.MAIL_ARCHIVE, key, sha256, CONTENT_INDEX_LIMITS.bodyBytes),
    };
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
      if (
        derivedSelected >= CONTENT_INDEX_LIMITS.converted ||
        derivedCharacters >= CONTENT_INDEX_LIMITS.convertedCharacters
      ) {
        omitted.push(`${id}:derivative_search_count_or_character_limit`);
        return;
      }
      const text = await verifiedText(
        env.MAIL_ARCHIVE,
        converted.result_key,
        converted.result_sha256,
        CONVERSION_LIMITS.outputBytes,
      );
      const projected = truncateCodeUnits(
        text,
        CONTENT_INDEX_LIMITS.convertedCharacters - derivedCharacters,
      );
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
        derivedCharacters = CONTENT_INDEX_LIMITS.convertedCharacters;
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
    if (size > CONTENT_INDEX_LIMITS.textFileBytes || selected >= CONTENT_INDEX_LIMITS.textFiles) {
      omitted.push(`${id}:size_or_count_limit`);
      return;
    }
    let text: string;
    try {
      text = await verifiedText(
        env.MAIL_ARCHIVE,
        objectKey,
        sha256,
        CONTENT_INDEX_LIMITS.textFileBytes,
      );
    } catch (error) {
      if (!(error instanceof UnsupportedEncoding)) throw error;
      omitted.push(`${id}:unsupported_encoding`);
      return;
    }
    selected += 1;
    entries.push(
      ...chunks(truncateCodeUnits(text, CONTENT_INDEX_LIMITS.textFileCharacters), id, sha256).map(
        (chunk) => (withSourcePart ? { ...chunk, source_part: id } : chunk),
      ),
    );
    if (text.length > CONTENT_INDEX_LIMITS.textFileCharacters) omitted.push(`${id}:truncated`);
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
  return await publishEntry(
    db,
    {
      rawKey: source.raw_key,
      time: Date.parse(source.received_at ?? ""),
      manifestKey: source.manifest_key,
    },
    entries,
    {
      omitted,
      conversions: conversions.map((c) => ({
        part: conversionPartId(c.part_index),
        state: c.state,
        failure_code: c.failure_code,
        representation: c.representation,
      })),
    },
    { sql: guard, values: guardValues },
  );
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
      now + CONTENT_INDEX_LIMITS.againMs,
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
 * The MIME Workflow indexes each message itself, and a send its own; this pass repairs what
 * they missed. Sends go first: they are few, and a query of their own finds them all. A
 * scheduled run reads the messages whose projection a trigger removed
 * (`mail_search_pending`) and the retries that are due; a full pass (scan-schedule.ts)
 * first looks for messages without a projection across the whole catalog.
 */
export async function repairContentSearch(
  env: MailReadEnvironment,
  now = Date.now(),
  scheduled = false,
  most: number = CONTENT_INDEX_LIMITS.repair,
) {
  const db = env.MAIL_CATALOG;
  const sends = await repairSentBodies(env, most);
  // None are left for mail when the sends fill the run; its full pass then stays open.
  const limit = most - sends.indexed - sends.deferred;
  let rows: Extraction[];
  // Whether this run reads all that its full pass found, and there was no more to find.
  let complete = true;
  const window = scheduled ? await openScan(db, "content_search", INDEX_VERSION, now) : FULL_SCAN;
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
  let { indexed, deferred } = sends;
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
    if (window.full && complete) await closeScan(db, "content_search", INDEX_VERSION, window, now);
  }
  await repairSearchCoverage(db, now, scheduled);
  return { indexed, deferred };
}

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
    await closeScan(
      db,
      "content_search_coverage",
      "",
      window,
      now,
      CONTENT_INDEX_LIMITS.coverageCheckMs,
    );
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
const EXCERPT_LIMITS = {
  /** Characters before and after the phrase. Choice: a sentence or two on each side. */
  aroundCharacters: 150,
  /** Characters of the index's own excerpt, which stands in when the phrase is not found as
   * written. Choice: the index gives at most 48 trigrams, so this is never reached. */
  fallbackCharacters: 1000,
} as const;
function excerpt(text: string, query: string, fallback: string) {
  const at = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu").exec(text)?.index ?? -1;
  if (at < 0) return truncateCodeUnits(fallback, EXCERPT_LIMITS.fallbackCharacters);
  const start = pairBoundary(text, Math.max(0, at - EXCERPT_LIMITS.aroundCharacters));
  const end = pairBoundary(
    text,
    Math.min(text.length, at + query.length + EXCERPT_LIMITS.aroundCharacters),
  );
  return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
/**
 * A continuation token: every match below this chunk ID is still to come. Before version 3, sent
 * mail had an index and a phase of its own, so those tokens do not continue.
 */
const pageTokenSchema = v.strictObject({
  version: v.literal(3),
  before: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  query: v.string(),
  filter: v.string(),
});
type PageToken = v.InferOutput<typeof pageTokenSchema>;
function readPageToken(token: string, query: string, filter: string) {
  const value =
    token.length > PAGE_LIMITS.tokenCharacters ? null : decodePageToken(token, pageTokenSchema);
  if (!value || value.query !== query || value.filter !== filter)
    throw new MailReadError("invalid_page_token");
  return value.before;
}
interface ChunkRow {
  id: number;
  /** Null for a send, which has these instead. */
  source_kind: string | null;
  external_id: string | null;
  operation_id: string | null;
  input_hash: string | null;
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
/** What a citation links to: one file of a message, by its public ID. */
const fileUri = (base: string, messageId: string, path: string) =>
  new URL(`/api/mail/${encodeURIComponent(messageId)}/${path}`, base).href;
/** The body that a chunk was read from, whose bytes its hash is of. */
const bodyFile = (row: ChunkRow) => (row.representation === HTML_TEXT ? "html" : "text");

function match(row: ChunkRow, query: string, base: string) {
  const coverage = JSON.parse(row.coverage_json) as Record<string, unknown>;
  const found = excerpt(row.text, query, row.excerpt);
  if (row.operation_id !== null) {
    const id = `sent_${row.operation_id}`;
    const body = fileUri(base, id, bodyFile(row));
    return {
      message_id: id,
      // A sent record is never grouped with archived copies (ADR 0004).
      group_id: null,
      excerpt: found,
      citation: {
        part: row.part,
        chunk: row.ordinal,
        sha256: row.sha256,
        representation: row.representation ?? "original_text",
        original_sha256: row.sha256,
        file_uri: body,
        original_file_uri: body,
        input_sha256: row.input_hash,
        record_uri: fileUri(base, id, "body"),
      },
      coverage,
    };
  }
  if (row.source_kind === "sms")
    return {
      message_id: `sms_${row.external_id}`,
      group_id: null,
      excerpt: found,
      // An SMS has no download: read_messages returns its text, and this hash of its original.
      citation: {
        part: row.part,
        chunk: row.ordinal,
        representation: "original_text",
        raw_sha256: row.sha256,
      },
      coverage,
    };
  const id = `mail_${row.external_id}`;
  const file = (path: string) => fileUri(base, id, path);
  const body = bodyFile(row);
  return {
    message_id: id,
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
  if (
    [...query].length < SEARCH_LIMITS.phraseLeast ||
    query.length > SEARCH_LIMITS.phraseMost ||
    [...query].some((c) => c.charCodeAt(0) < 32)
  )
    throw new MailReadError("invalid_content_query");
  const limit = input.max_results ?? PAGE_LIMITS.defaultRows;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMITS.rows)
    throw new MailReadError("invalid_limit");
  const filter = input.filters ?? "";
  const before = input.next_page_token
    ? readPageToken(input.next_page_token, query, filter)
    : Number.MAX_SAFE_INTEGER;
  // ?1 is the phrase, ?2 the chunk ID that the page starts below, then the filters, the limit.
  const parsed = parseContentSearch(filter, 3);
  const sent = options.sent === false ? null : parsed.sent;
  const sms = options.sms !== false;
  if (parsed.onlySms && !sms) throw new MailReadError("unsupported_query");
  if (parsed.items) await freshMailListItems(env);
  // Mail is searched through its current extraction. An SMS has none: triggers keep its
  // entry with its `sms_messages` row (migration 0090). A send has its operation.
  const received = `e.raw_key IS NOT NULL${sms ? ` OR (s.source_kind='sms' AND s.raw_state='present' AND d.manifest_key='${SMS_MANIFEST}')` : ""}`;
  const kinds = [
    [`(${received})`, ...parsed.archive],
    ...(sent ? [[SENT_STATES_SQL, ...sent]] : []),
  ];
  // The FTS rowid is the chunk ID (content_rowid='id', set by the insert trigger). Ordering
  // and bounding on it lets FTS5 return matches in descending order and stop at LIMIT,
  // instead of sorting every match; results and cursors are those of the chunk ID.
  const rows = (
    await env.MAIL_CATALOG.prepare(`SELECT c.id,s.source_kind,s.external_id,${sent ? "o.operation_id,o.input_hash" : "NULL AS operation_id,NULL AS input_hash"},
    c.part,c.ordinal,c.sha256,c.text,c.original_sha256,c.representation,c.source_part,
    snippet(mail_search_fts,0,'','','…',48) AS excerpt,d.coverage_json,i.group_id
    FROM mail_search_fts JOIN mail_search_chunks c ON c.id=mail_search_fts.rowid
    JOIN mail_search_documents d ON d.raw_key=c.raw_key AND d.status='ready'
    ${sent ? `LEFT JOIN outbound_operations o ON o.input_key=c.raw_key AND d.manifest_key='${SENT_MANIFEST}'` : ""}
    LEFT JOIN archive_sources s ON s.raw_key=c.raw_key
    LEFT JOIN mail_extractions e ON e.raw_key=c.raw_key AND e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL} AND e.manifest_key=d.manifest_key
    LEFT JOIN gmail_messages g ON g.raw_key=s.raw_key AND s.source_kind='gmail'
    LEFT JOIN sms_messages sm ON sm.raw_key=s.raw_key AND s.source_kind='sms'
    LEFT JOIN mail_identity i ON i.raw_key=c.raw_key AND ${CURRENT_IDENTITY_SQL} AND i.status='complete' AND i.raw_sha256=s.raw_sha256
    WHERE mail_search_fts MATCH ?1 AND mail_search_fts.rowid<?2
    AND (${kinds.map((clauses) => `(${clauses.join(" AND ")})`).join(" OR ")})
    ORDER BY mail_search_fts.rowid DESC LIMIT ?${parsed.values.length + 3}`)
      .bind(`"${query.replaceAll('"', '""')}"`, before, ...parsed.values, limit + 1)
      .all<ChunkRow>()
  ).results;
  const page = rows.slice(0, limit);
  // Copies of one message index the same chunks. Within this page only, keep the first
  // match of each chunk per copy group (ADR 0004); later pages are not deduplicated.
  const seen = new Set<string>();
  const shown = page.filter((row) => {
    if (input.expand_copies || row.group_id === null) return true;
    const key = JSON.stringify([row.group_id, row.part, row.ordinal, row.sha256]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const coverage = await env.MAIL_CATALOG.prepare(
    "SELECT extracted AS extracted_messages,indexed AS indexed_messages FROM mail_search_coverage_totals WHERE id=1",
  ).first();
  return {
    matches: shown.map((row) => match(row, query, base)),
    next_page_token:
      rows.length > limit
        ? encodePageToken({
            version: 3,
            before: page.at(-1)!.id,
            query,
            filter,
          } satisfies PageToken)
        : null,
    coverage: {
      version: INDEX_VERSION,
      ...coverage,
      searches: "bounded_body_text_utf8_attachments_and_completed_derivatives",
      // The counts above are of mail, received and sent; every stored SMS is indexed.
      sms_searched: sms,
      pending_and_unsupported_content_excluded: true,
      semantic_search: false,
      duplicate_copies_omitted: page.length - shown.length,
      sent_operations: sent ? { searched: true, states: SENT_STATES } : { searched: false },
    },
  };
}
