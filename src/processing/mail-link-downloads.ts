// Files a new live mail links to, chosen by a model and downloaded at receipt (ADR 0023,
// docs/link-downloads.md part C). Two kinds of Workflow step use this: `select` asks the
// model once and records the chosen links, and `download` fetches one of them and stores
// the file in R2. The D1 rows make a retried step skip what it did: the model is never
// asked twice for one mail, and a link is fetched at most once.
//
// Only a live mail received moments ago is handled, like remote images (ADR 0019): a
// retry, repair or re-extraction of an older mail, or an import, never fetches its links,
// which may have expired or been used. Spam, and mail that routing ignored, is never sent
// to the model or fetched (src/mail/remote-image-gate.ts). URLs never enter Workflow step
// state or logs.
import { extractLinkCandidates } from "../extraction/link-extraction.ts";
import { fetchLinkFile, type LinkFetchOutcome, safeFilename } from "../extraction/link-fetch.ts";
import { isClaudeRefusal, type ClaudeEnvironment } from "../shared/claude-credential.ts";
import { htmlLabels, LINK_SELECTION_MODEL, selectLinkDownloads } from "./link-selection.ts";
import { CONVERSION_LIMITS } from "../extraction/attachment-conversion-limits.ts";
import { isNativeSearchTextMime, resolveAttachmentMime } from "../extraction/attachment-mime.ts";
import { CURRENT_EXTRACTION_SQL, type MailReadEnvironment } from "../shared/mail-record.ts";
import { objectPrefix } from "../shared/object-prefix.ts";
import { mayFetchAtReceipt } from "../mail/remote-image-gate.ts";

export const LINK_TRANSFER_LIMITS = {
  /** One link's whole redirect chain and body.
   * From: 25 MiB at 3.5 Mbit/s. The largest of 5 files had 13 MB (2027-01-02). */
  timeoutMs: 60_000,
} as const;

export const LINK_DOWNLOAD_LIMITS = {
  /** Handled only this soon after receipt; later runs of the Workflow do nothing.
   * Choice: ADR 0023 wants it at receipt, as a link may expire or tell its sender of a later
   * visit. Half an hour outlasts a short outage. */
  maxAgeMs: 30 * 60_000,
  /** Bytes of a body part read for extraction.
   * Choice: the links of a mail stand in its first megabyte; only its images make it larger. */
  partBytes: 1024 * 1024,
  /** One file. From: conversion's source limit, so every download can be converted. */
  fileBytes: CONVERSION_LIMITS.sourceBytes,
  /** A claim older than this is another attempt's that stopped.
   * From: `timeoutMs` and 30 s to store the file. */
  claimStaleMs: LINK_TRANSFER_LIMITS.timeoutMs + 30_000,
} as const;

export type LinkDownloadEnvironment = MailReadEnvironment & ClaudeEnvironment;

/** Where a downloaded file is stored: under the mail's original, by content. */
export function downloadObjectKey(rawKey: string, sha256: string): string {
  return `mail-downloads/${rawKey}/${sha256}`;
}

interface Source {
  external_id: string;
  received_at: string | null;
  subject: string | null;
  body_text_key: string | null;
  body_html_key: string | null;
}

async function liveSource(env: MailReadEnvironment, rawKey: string): Promise<Source | null> {
  return env.MAIL_CATALOG.prepare(`SELECT s.external_id,s.received_at,
        json_extract(e.metadata_json,'$.subject') AS subject,e.body_text_key,e.body_html_key
      FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
      WHERE s.raw_key=? AND s.source_kind='email_routing' AND e.extractor_version='mime-v1'
        AND e.status='complete' AND ${CURRENT_EXTRACTION_SQL} AND e.raw_sha256=s.raw_sha256`)
    .bind(rawKey)
    .first<Source>();
}

/** Why a mail is not handled now: received too long ago, or spam, ignored or not decided. */
async function receiptRefusal(
  env: MailReadEnvironment,
  source: Source,
  now: number,
): Promise<"late" | "held" | null> {
  const received = Date.parse(source.received_at ?? "");
  if (!Number.isFinite(received) || now - received > LINK_DOWNLOAD_LIMITS.maxAgeMs) return "late";
  return (await mayFetchAtReceipt(env, `mail_${source.external_id}`)) ? null : "held";
}

async function part(bucket: R2Bucket, key: string | null) {
  if (!key) return null;
  return (await objectPrefix(bucket, key, LINK_DOWNLOAD_LIMITS.partBytes))?.text ?? null;
}

/** Selection failures that may pass: thrown so the step retries, never recorded. */
const TRANSIENT_SELECTION: ReadonlySet<string> = new Set([
  "config_unavailable",
  "config_changed",
  "model_http_error",
  "model_timeout",
  "model_invalid_or_unavailable",
]);
/** Recorded failures that ended before any model was called. */
const NO_MODEL_CALL: ReadonlySet<string> = new Set([
  "invalid_config",
  "model_not_configured",
  "invalid_input",
]);

/** The mail's selected links not settled yet, by candidate index. */
async function pendingIndexes(env: MailReadEnvironment, rawKey: string): Promise<number[]> {
  const rows = await env.MAIL_CATALOG.prepare(
    "SELECT link_index FROM mail_link_downloads WHERE raw_key=? AND state IN ('pending','fetching') ORDER BY link_index",
  )
    .bind(rawKey)
    .all<{ link_index: number }>();
  return rows.results.map((row) => row.link_index);
}

/**
 * Ask the model which links of a new live mail download a file, once per mail, and
 * record the choice. Returns the candidate indexes still to download, or a status saying
 * why there are none: `skipped` (not a current live mail), `late`, `held` (spam,
 * ignored or not decided), or the selection's own status (`no_candidates`, `selection_disabled`…).
 * Indexes only: URLs stay in D1.
 */
export async function selectMailLinks(
  env: LinkDownloadEnvironment,
  rawKey: string,
  options: { now?: number } = {},
): Promise<{ status: string; indexes: number[] }> {
  const now = options.now ?? Date.now();
  const recorded = await env.MAIL_CATALOG.prepare(
    "SELECT status FROM mail_link_selections WHERE raw_key=?",
  )
    .bind(rawKey)
    .first<{ status: string }>();
  // A retried step, or a second run of the Workflow, does not ask again.
  if (recorded) return { status: recorded.status, indexes: await pendingIndexes(env, rawKey) };
  const source = await liveSource(env, rawKey);
  if (!source) return { status: "skipped", indexes: [] };
  const refusal = await receiptRefusal(env, source, now);
  if (refusal) return { status: refusal, indexes: [] };
  const [text, html] = await Promise.all([
    part(env.MAIL_ARCHIVE, source.body_text_key),
    part(env.MAIL_ARCHIVE, source.body_html_key),
  ]);
  const extraction = extractLinkCandidates({ text, html });
  if (extraction.candidates.length === 0) return { status: "no_candidates", indexes: [] };
  const labels = htmlLabels(html, new Set(extraction.candidates.map((entry) => entry.url)));
  const started = Date.now();
  const result = await selectLinkDownloads(
    env,
    { subject: source.subject, text, html, labels, extraction, receivedAt: source.received_at },
    { now: () => now },
  );
  const elapsed = Date.now() - started;
  // A failure that may pass throws, so the Workflow step retries it; nothing is recorded
  // until an answer, or a failure that would repeat, comes back.
  if (!result.ok && (TRANSIENT_SELECTION.has(result.code) || isClaudeRefusal(result.code)))
    throw new Error(result.code);
  // The policy refusing every candidate, or the switch being off, calls no model and is
  // not recorded, so turning the switch on later still selects for a mail in its window.
  if (
    !result.ok &&
    ["no_candidates", "selection_disabled", "selection_not_configured"].includes(result.code)
  )
    return { status: result.code, indexes: [] };
  const selected = result.ok ? result.selected : [];
  const expiresAt = result.ok ? result.expiresAt : null;
  const called = result.ok || !NO_MODEL_CALL.has(result.code);
  const statements = [
    env.MAIL_CATALOG.prepare(
      "INSERT OR IGNORE INTO mail_link_selections(raw_key,status,model,candidates,selected,expires_at,elapsed_ms,created_at) VALUES(?,?,?,?,?,?,?,?)",
    ).bind(
      rawKey,
      result.ok ? "selected" : result.code,
      called ? LINK_SELECTION_MODEL : null,
      extraction.candidates.length,
      selected.length,
      expiresAt,
      called ? elapsed : null,
      now,
    ),
    // Only when this run's selection row was the one stored: a concurrent run that
    // stored its own answer first keeps its links, and two answers never merge.
    ...selected.map((entry) =>
      env.MAIL_CATALOG.prepare(
        `INSERT OR IGNORE INTO mail_link_downloads(raw_key,link_index,url,state,expires_at,created_at)
          SELECT ?,?,?,'pending',?,? WHERE EXISTS(SELECT 1 FROM mail_link_selections
            WHERE raw_key=? AND created_at=? AND elapsed_ms=? AND selected=?)`,
      ).bind(rawKey, entry.index, entry.url, expiresAt, now, rawKey, now, elapsed, selected.length),
    ),
  ];
  await env.MAIL_CATALOG.batch(statements);
  return {
    status: result.ok ? "selected" : result.code,
    indexes: await pendingIndexes(env, rawKey),
  };
}

/** The state a fetch outcome leaves a link in. */
function outcomeState(outcome: LinkFetchOutcome): string {
  if (outcome === "pending_login" || outcome === "pending_html") return outcome;
  if (outcome === "blocked_action_url" || outcome === "blocked_destination") return "blocked";
  return "failed";
}

/** The last segment of a URL's path, decoded, as a file name; null when it has none. */
function urlFilename(url: string): string | null {
  let segment: string;
  try {
    segment = new URL(url).pathname.split("/").at(-1) ?? "";
    segment = decodeURIComponent(segment);
  } catch {
    return null;
  }
  return safeFilename(segment);
}

/** Close a link that will not be fetched, unless an attempt already settled it. */
async function settle(
  env: MailReadEnvironment,
  rawKey: string,
  index: number,
  outcome: string,
  now: number,
): Promise<void> {
  await env.MAIL_CATALOG.prepare(
    "UPDATE mail_link_downloads SET state='failed',outcome=?,fetched_at=? WHERE raw_key=? AND link_index=? AND state IN ('pending','fetching')",
  )
    .bind(outcome, now, rawKey, index)
    .run();
}

/** Record that a link's step failed for good (`step_error`), so it does not stay open. */
export async function abandonMailLink(
  env: MailReadEnvironment,
  rawKey: string,
  index: number,
): Promise<void> {
  await settle(env, rawKey, index, "step_error", Date.now());
}

/**
 * Download one selected link of a mail, store the file and record the outcome. The link
 * is claimed first (`fetching`), so a second attempt or a concurrent run does not fetch
 * it again while the claim is fresh; a fresh claim held by another attempt throws, so
 * the step retries after it. A mail no longer in its window closes the link as `late`
 * or `held`. Returns the state only: a Workflow step's result is kept, and URLs must
 * not be.
 */
export async function downloadMailLink(
  env: LinkDownloadEnvironment,
  rawKey: string,
  index: number,
  options: { now?: () => number; fetch?: typeof fetch } = {},
): Promise<{ state: string }> {
  const now = options.now ?? Date.now;
  const open = await env.MAIL_CATALOG.prepare(
    "SELECT state,fetched_at FROM mail_link_downloads WHERE raw_key=? AND link_index=?",
  )
    .bind(rawKey, index)
    .first<{ state: string; fetched_at: number | null }>();
  if (!open) return { state: "skipped" };
  if (open.state !== "pending" && open.state !== "fetching") return { state: open.state };
  const source = await liveSource(env, rawKey);
  // Checked again for each link: a resumed or retried instance may run past the window.
  const refusal = source ? await receiptRefusal(env, source, now()) : "skipped";
  if (refusal) {
    await settle(env, rawKey, index, refusal, now());
    return { state: "failed" };
  }
  const claimedAt = now();
  const claim = await env.MAIL_CATALOG.prepare(
    `UPDATE mail_link_downloads SET state='fetching',fetched_at=?
      WHERE raw_key=? AND link_index=?
        AND (state='pending' OR (state='fetching' AND fetched_at<?)) RETURNING url`,
  )
    .bind(claimedAt, rawKey, index, claimedAt - LINK_DOWNLOAD_LIMITS.claimStaleMs)
    .first<{ url: string }>();
  if (!claim) {
    const current = await env.MAIL_CATALOG.prepare(
      "SELECT state FROM mail_link_downloads WHERE raw_key=? AND link_index=?",
    )
      .bind(rawKey, index)
      .first<{ state: string }>();
    if (current?.state === "fetching") throw new Error("link_claimed");
    return { state: current?.state ?? "skipped" };
  }
  const mine = "raw_key=? AND link_index=? AND state='fetching' AND fetched_at=?";
  const result = await fetchLinkFile(claim.url, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    now,
    limits: { maxBytes: LINK_DOWNLOAD_LIMITS.fileBytes, timeoutMs: LINK_TRANSFER_LIMITS.timeoutMs },
  });
  if (!result.ok) {
    const state = outcomeState(result.outcome);
    await env.MAIL_CATALOG.prepare(
      `UPDATE mail_link_downloads SET state=?,outcome=?,fetched_at=? WHERE ${mine}`,
    )
      .bind(state, result.outcome, now(), rawKey, index, claimedAt)
      .run();
    return { state };
  }
  const { provenance } = result;
  const key = downloadObjectKey(rawKey, provenance.sha256);
  await env.MAIL_ARCHIVE.put(key, result.bytes, {
    sha256: provenance.sha256,
    ...(provenance.mimeType ? { httpMetadata: { contentType: provenance.mimeType } } : {}),
  });
  const filename = provenance.filename ?? urlFilename(provenance.finalUrl);
  const nativeText = isNativeSearchTextMime(resolveAttachmentMime(provenance.mimeType, filename));
  const fetchedAt = now();
  const statements = [
    env.MAIL_CATALOG.prepare(
      `UPDATE mail_link_downloads SET state='fetched',outcome=NULL,final_url=?,object_key=?,sha256=?,size=?,mime_type=?,filename=?,fetched_at=? WHERE ${mine}`,
    ).bind(
      provenance.finalUrl,
      key,
      provenance.sha256,
      provenance.size,
      provenance.mimeType,
      filename,
      fetchedAt,
      rawKey,
      index,
      claimedAt,
    ),
  ];
  if (nativeText) {
    // Plain-text/Markdown downloads skip attachment_conversions and are indexed natively
    // by content-search; invalidate existing search rows atomically in the same batch so
    // a retry or crash cannot leave the mail permanently indexed without this download.
    const saved =
      "EXISTS(SELECT 1 FROM mail_link_downloads WHERE raw_key=? AND link_index=? AND state='fetched' AND fetched_at=? AND sha256=?)";
    statements.push(
      env.MAIL_CATALOG.prepare(`DELETE FROM mail_search_chunks WHERE raw_key=? AND ${saved}`).bind(
        rawKey,
        rawKey,
        index,
        fetchedAt,
        provenance.sha256,
      ),
      env.MAIL_CATALOG.prepare(
        `DELETE FROM mail_search_documents WHERE raw_key=? AND ${saved}`,
      ).bind(rawKey, rawKey, index, fetchedAt, provenance.sha256),
    );
  }
  await env.MAIL_CATALOG.batch(statements);
  return { state: "fetched" };
}
