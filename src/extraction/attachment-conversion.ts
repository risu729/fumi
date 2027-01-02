import { CURRENT_EXTRACTION_SQL, type MailReadEnvironment } from "../shared/mail-record.ts";
import * as v from "valibot";
import { CONVERSION_LIMITS, PASSWORD_LIMITS } from "./attachment-conversion-limits.ts";
import {
  ConversionBlocked,
  digest,
  readVerified,
  saveConversionObject,
  conversionText,
} from "./attachment-conversion-io.ts";
import {
  assessPdfMarkdownQuality,
  collectOcr,
  convertDocument,
  convertZip,
  documentFormat,
  extractPdfMarkdown,
  itemKey,
  ocrFormat,
  remoteId,
  verifyOcr,
  type ConversionBindings,
  type PdfOcrFallbackReason,
  record,
} from "./attachment-conversion-backends.ts";
import { probePdfEncryption, unlockPdf } from "./attachment-conversion-pdf.ts";
import { convertRfc822 } from "./attachment-conversion-rfc822.ts";
import { archiveCandidate } from "../catalog/archive-key.ts";
import { DOWNLOAD_PART_BASE } from "./conversion-part.ts";
import {
  excludedConversionSql,
  isExcludedConversionMime,
  isNativeSearchTextMime,
  resolveAttachmentMime,
} from "./attachment-mime.ts";
import { safeErrorSummary, safeRawKeyContext } from "../shared/error-summary.ts";
import libpdfPackage from "@libpdf/core/package.json" with { type: "json" };

declare global {
  namespace Cloudflare {
    interface Env {
      ATTACHMENT_CONVERSION_CONFIG?: string;
      ATTACHMENT_PASSWORDS?: string;
      ATTACHMENT_OCR?: AiSearchInstance;
      PDF_LOADER?: WorkerLoader;
    }
  }
}
export interface AttachmentConversionEnvironment extends MailReadEnvironment, ConversionBindings {
  ATTACHMENT_CONVERSION_CONFIG?: string;
  ATTACHMENT_PASSWORDS?: string;
  resolveAttachmentPasswords?: AttachmentPasswordResolver;
  PDF_LOADER?: WorkerLoader;
}
export type AttachmentPasswordResolver = (input: {
  rawKey: string;
  attachmentSha256: string;
  limit: 8;
}) => Promise<readonly string[]>;
export const AttachmentConversionConfigSchema = v.strictObject({
  version: v.literal(1),
  enabled: v.literal(true),
  revision: v.pipe(v.string(), v.regex(/^[\w-]{1,64}$/)),
  // A cap on paid calls per policy; absent for live mail, which is converted in full
  // (ADR 0022).
  maxCalls: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000))),
  documents: v.boolean(),
  ocr: v.boolean(),
  zip: v.boolean(),
  pdf: v.optional(v.boolean(), false),
  // Without an allowlist, live mail received before this time is not discovered: new
  // live mail only (ADR 0022), so turning conversion on does not convert the backlog.
  liveSince: v.optional(v.pipe(v.string(), v.isoTimestamp())),
  sourceRawKeys: v.optional(
    v.pipe(
      v.array(
        v.pipe(
          v.string(),
          v.check((key) => {
            const candidate = archiveCandidate(key);
            return candidate !== null && key === `${candidate.prefix}/raw.eml`;
          }),
        ),
      ),
      v.minLength(1),
      v.maxLength(10),
      v.check((keys) => new Set(keys).size === keys.length),
    ),
  ),
});
type Config = v.InferOutput<typeof AttachmentConversionConfigSchema>;
function sourceScope(cfg: Config, column = "raw_key") {
  return cfg.sourceRawKeys
    ? {
        sql: `${column} IN (${cfg.sourceRawKeys.map(() => "?").join(",")})`,
        values: cfg.sourceRawKeys,
      }
    : { sql: "1", values: [] };
}
const PasswordCandidates = v.pipe(
  v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(PASSWORD_LIMITS.characters))),
  v.maxLength(PASSWORD_LIMITS.candidates),
);
const PasswordSchema = v.record(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)), PasswordCandidates);
interface Part {
  index: number;
  key: string;
  sha256: string;
  size: number;
  mimeType: string;
  filename?: string | null;
}
interface Row {
  raw_key: string;
  part_index: number;
  manifest_key: string;
  mime_sha256: string;
  source_key: string;
  source_sha256: string;
  source_size: number;
  source_mime: string;
  source_filename: string | null;
  policy_hash: string;
  state: string;
  remote_item_id: string | null;
  lease_token: string | null;
  updated_at: number;
  password_checks: number;
  preprocessing_json: string | null;
}
interface PaidAttempt {
  call_id: string;
  created_at: number;
  state: string;
  receipt_json: string | null;
}
const AttemptReceiptSchema = v.object({
  remote_item_id: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
  preprocessing_json: v.optional(v.pipe(v.string(), v.maxLength(65536))),
  failure_code: v.optional(v.pipe(v.string(), v.regex(/^[a-z_]{1,64}$/))),
  result: v.optional(
    v.object({
      key: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
      sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
      size: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(2 * 1024 * 1024)),
      representation: v.picklist(["managed_document_text", "managed_ocr_indexed_text"]),
      provenance_json: v.pipe(v.string(), v.maxLength(65536)),
    }),
  ),
});
type AttemptReceipt = v.InferOutput<typeof AttemptReceiptSchema>;
function attemptReceipt(attempt: PaidAttempt): AttemptReceipt {
  try {
    return v.parse(
      AttemptReceiptSchema,
      attempt.receipt_json ? (JSON.parse(attempt.receipt_json) as unknown) : {},
    );
  } catch {
    throw new ConversionBlocked("invalid_attempt_receipt");
  }
}
// Only a current extraction (its original still present and unchanged) is processed or listed.
const attachmentFence = `EXISTS(SELECT 1 FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key,json_each(e.attachments_json) p WHERE e.raw_key=attachment_conversions.raw_key AND ${CURRENT_EXTRACTION_SQL} AND e.raw_sha256=attachment_conversions.mime_sha256 AND e.manifest_key=attachment_conversions.manifest_key AND json_extract(p.value,'$.index')=attachment_conversions.part_index AND json_extract(p.value,'$.key')=attachment_conversions.source_key AND json_extract(p.value,'$.sha256')=attachment_conversions.source_sha256 AND json_extract(p.value,'$.size')=attachment_conversions.source_size AND json_extract(p.value,'$.mimeType')=attachment_conversions.source_mime)`;
// A download's file is immutable once fetched; its hash and object stand for its content.
const downloadFence = `EXISTS(SELECT 1 FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key JOIN mail_link_downloads d ON d.raw_key=e.raw_key WHERE e.raw_key=attachment_conversions.raw_key AND ${CURRENT_EXTRACTION_SQL} AND e.raw_sha256=attachment_conversions.mime_sha256 AND e.manifest_key=attachment_conversions.manifest_key AND attachment_conversions.part_index>=${DOWNLOAD_PART_BASE} AND d.link_index=attachment_conversions.part_index-${DOWNLOAD_PART_BASE} AND d.state='fetched' AND d.object_key=attachment_conversions.source_key AND d.sha256=attachment_conversions.source_sha256 AND d.size=attachment_conversions.source_size)`;
/** The part is still the current extraction's attachment, or its fetched download. */
const sourceFence = `(${attachmentFence} OR ${downloadFence})`;
/** Internal read-only projection for other trusted indexers; grants no HTTP/mail authority. */
export async function listSearchableAttachmentDerivatives(
  env: Pick<MailReadEnvironment, "MAIL_CATALOG">,
  rawKey: string,
) {
  return (
    await env.MAIL_CATALOG.prepare(
      `SELECT part_index,manifest_key,source_sha256,result_key,result_sha256,result_size,representation,policy_hash FROM attachment_conversions WHERE raw_key=? AND state='complete' AND representation IN ('managed_document_text','managed_ocr_indexed_text','local_zip_text','local_rfc822_text') AND ${sourceFence} ORDER BY part_index LIMIT ${CONVERSION_LIMITS.mailParts}`,
    )
      .bind(rawKey)
      .all<{
        part_index: number;
        manifest_key: string;
        source_sha256: string;
        result_key: string;
        result_sha256: string;
        result_size: number;
        representation: string;
        policy_hash: string;
      }>()
  ).results;
}
function config(env: AttachmentConversionEnvironment): Config | null {
  if (!env.ATTACHMENT_CONVERSION_CONFIG) return null;
  // Parser messages can quote private configuration, so only the fixed code leaves here.
  let value: unknown;
  try {
    value = JSON.parse(env.ATTACHMENT_CONVERSION_CONFIG);
  } catch {
    throw new ConversionBlocked("invalid_conversion_config");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ConversionBlocked("invalid_conversion_config");
  if ((value as Record<string, unknown>)["enabled"] === false) return null;
  const parsed = v.safeParse(AttachmentConversionConfigSchema, value);
  if (!parsed.success) throw new ConversionBlocked("invalid_conversion_config");
  return parsed.output;
}
function passwords(env: AttachmentConversionEnvironment, sha: string): string[] {
  if (!env.ATTACHMENT_PASSWORDS) return [];
  if (env.ATTACHMENT_PASSWORDS.length > PASSWORD_LIMITS.dictionaryCharacters)
    throw new ConversionBlocked("invalid_password_config");
  let value: unknown;
  try {
    value = JSON.parse(env.ATTACHMENT_PASSWORDS);
  } catch {
    // A parser message can quote candidate text.
    throw new ConversionBlocked("invalid_password_config");
  }
  const all = v.safeParse(PasswordSchema, value);
  if (!all.success) throw new ConversionBlocked("invalid_password_config");
  return all.output[sha] ?? [];
}
async function candidates(env: AttachmentConversionEnvironment, row: Row) {
  const manual = passwords(env, row.source_sha256);
  const resolved = env.resolveAttachmentPasswords
    ? await boundedRpc(() =>
        env.resolveAttachmentPasswords!({
          rawKey: row.raw_key,
          attachmentSha256: row.source_sha256,
          limit: PASSWORD_LIMITS.candidates,
        }),
      )
    : [];
  const checked = v.safeParse(PasswordCandidates, resolved);
  if (!checked.success) throw new ConversionBlocked("invalid_password_candidates");
  return [...new Set([...manual, ...checked.output])].slice(0, PASSWORD_LIMITS.candidates);
}
export async function boundedRpc<T>(request: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("conversion_timeout")), CONVERSION_LIMITS.rpcMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
async function discover(
  env: AttachmentConversionEnvironment,
  cfg: Config,
  policy: string,
  now: number,
  rawKey?: string,
) {
  const scope = sourceScope(cfg, "e.raw_key");
  // Without an operator's exact allowlist, only live mail is converted (ADR 0022).
  const live = cfg.sourceRawKeys
    ? ""
    : ` AND s.source_kind='email_routing'${cfg.liveSince ? " AND s.received_at>=?" : ""}`;
  const since = !cfg.sourceRawKeys && cfg.liveSince ? [new Date(cfg.liveSince).toISOString()] : [];
  const one = rawKey === undefined ? "" : " AND e.raw_key=?";
  const excludedPart = excludedConversionSql(
    "json_extract(p.value,'$.mimeType')",
    "json_extract(p.value,'$.filename')",
  );
  const rows = (
    await env.MAIL_CATALOG.prepare(
      `SELECT e.raw_key,e.manifest_key,e.raw_sha256 AS mime_sha256,e.attachments_json FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key WHERE ${CURRENT_EXTRACTION_SQL}${live}${one} AND EXISTS(SELECT 1 FROM json_each(e.attachments_json) p WHERE NOT ${excludedPart} AND NOT EXISTS(SELECT 1 FROM attachment_conversions a WHERE a.raw_key=e.raw_key AND a.part_index=json_extract(p.value,'$.index') AND a.manifest_key=e.manifest_key AND a.mime_sha256=e.raw_sha256 AND a.policy_hash=?)) AND ${scope.sql} ORDER BY e.raw_key LIMIT ${CONVERSION_LIMITS.mails}`,
    )
      .bind(...since, ...(rawKey === undefined ? [] : [rawKey]), policy, ...scope.values)
      .all<{
        raw_key: string;
        manifest_key: string;
        mime_sha256: string;
        attachments_json: string;
      }>()
  ).results;
  for (const row of rows) {
    const parts = JSON.parse(row.attachments_json) as Part[];
    if (
      !Array.isArray(parts) ||
      parts.length > CONVERSION_LIMITS.mailParts ||
      parts.some(
        (p) =>
          !Number.isInteger(p.index) ||
          p.index < 0 ||
          p.index >= CONVERSION_LIMITS.mailParts ||
          typeof p.key !== "string" ||
          !/^[a-f0-9]{64}$/.test(p.sha256) ||
          !Number.isSafeInteger(p.size) ||
          p.size < 0 ||
          typeof p.mimeType !== "string",
      )
    )
      continue;
    const eligible = parts.filter(
      (part) => !isExcludedConversionMime(resolveAttachmentMime(part.mimeType, part.filename)),
    );
    if (eligible.length === 0) continue;
    // oxlint-disable-next-line no-await-in-loop -- One bounded metadata page per run, no attachment buffers held.
    await env.MAIL_CATALOG.batch(
      eligible.map((part) =>
        upsert(env, {
          rawKey: row.raw_key,
          partIndex: part.index,
          manifestKey: row.manifest_key,
          mimeSha256: row.mime_sha256,
          key: part.key,
          sha256: part.sha256,
          size: part.size,
          // Keep declared mimeType in source_mime so attachmentFence matches attachments_json;
          // processRow resolves aliases and extension fallbacks via resolveAttachmentMime().
          mime: part.mimeType,
          policy,
          now,
        }),
      ),
    );
  }
  await discoverDownloads(env, cfg, policy, now, rawKey);
}
/** Queue a part for conversion, or reset it when its source or the policy changed. */
function upsert(
  env: AttachmentConversionEnvironment,
  part: {
    rawKey: string;
    partIndex: number;
    manifestKey: string;
    mimeSha256: string;
    key: string;
    sha256: string;
    size: number;
    mime: string;
    policy: string;
    now: number;
  },
) {
  return env.MAIL_CATALOG.prepare(
    `INSERT INTO attachment_conversions(raw_key,part_index,manifest_key,mime_sha256,source_key,source_sha256,source_size,source_mime,policy_hash,state,updated_at) SELECT ?,?,?,?,?,?,?,?,?,'pending',? WHERE EXISTS(SELECT 1 FROM mail_extractions WHERE raw_key=? AND status='complete' AND manifest_key=?) ON CONFLICT(raw_key,part_index) DO UPDATE SET manifest_key=excluded.manifest_key,mime_sha256=excluded.mime_sha256,source_key=excluded.source_key,source_sha256=excluded.source_sha256,source_size=excluded.source_size,source_mime=excluded.source_mime,policy_hash=excluded.policy_hash,state='pending',attempt_identity=NULL,failure_code=NULL,representation=NULL,result_key=NULL,result_sha256=NULL,result_size=NULL,provenance_json=NULL,preprocessing_json=NULL,remote_item_id=NULL,password_checks=0,lease_token=NULL,lease_until=0,next_attempt_at=0,updated_at=excluded.updated_at WHERE attachment_conversions.policy_hash!=excluded.policy_hash OR attachment_conversions.manifest_key!=excluded.manifest_key OR attachment_conversions.source_sha256!=excluded.source_sha256 OR attachment_conversions.mime_sha256!=excluded.mime_sha256`,
  ).bind(
    part.rawKey,
    part.partIndex,
    part.manifestKey,
    part.mimeSha256,
    part.key,
    part.sha256,
    part.size,
    part.mime,
    part.policy,
    part.now,
    part.rawKey,
    part.manifestKey,
  );
}
/**
 * The fetched downloads of live mail (ADR 0023) with no conversion for this policy yet,
 * at most 16 per run: as many as one mail can have.
 */
async function discoverDownloads(
  env: AttachmentConversionEnvironment,
  cfg: Config,
  policy: string,
  now: number,
  rawKey?: string,
) {
  const scope = sourceScope(cfg, "e.raw_key");
  const live = cfg.sourceRawKeys
    ? ""
    : ` AND s.source_kind='email_routing'${cfg.liveSince ? " AND s.received_at>=?" : ""}`;
  const since = !cfg.sourceRawKeys && cfg.liveSince ? [new Date(cfg.liveSince).toISOString()] : [];
  const one = rawKey === undefined ? "" : " AND d.raw_key=?";
  const excludedDownload = excludedConversionSql("d.mime_type", "d.filename");
  const rows = (
    await env.MAIL_CATALOG.prepare(
      `SELECT d.raw_key,d.link_index,d.object_key,d.sha256,d.size,d.mime_type,d.filename,e.manifest_key,e.raw_sha256 AS mime_sha256 FROM mail_link_downloads d JOIN mail_extractions e ON e.raw_key=d.raw_key JOIN archive_sources s ON s.raw_key=e.raw_key WHERE d.state='fetched' AND e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL}${live}${one} AND NOT ${excludedDownload} AND NOT EXISTS(SELECT 1 FROM attachment_conversions a WHERE a.raw_key=d.raw_key AND a.part_index=${DOWNLOAD_PART_BASE}+d.link_index AND a.manifest_key=e.manifest_key AND a.mime_sha256=e.raw_sha256 AND a.source_sha256=d.sha256 AND a.policy_hash=?) AND ${scope.sql} ORDER BY d.raw_key,d.link_index LIMIT ${CONVERSION_LIMITS.downloads}`,
    )
      .bind(...since, ...(rawKey === undefined ? [] : [rawKey]), policy, ...scope.values)
      .all<{
        raw_key: string;
        link_index: number;
        object_key: string;
        sha256: string;
        size: number;
        mime_type: string | null;
        filename: string | null;
        manifest_key: string;
        mime_sha256: string;
      }>()
  ).results;
  const eligible = rows
    .map((row) => ({ row, mime: resolveAttachmentMime(row.mime_type, row.filename) }))
    .filter(({ mime }) => !isExcludedConversionMime(mime));
  if (eligible.length === 0) return;
  await env.MAIL_CATALOG.batch(
    eligible.map(({ row, mime }) =>
      upsert(env, {
        rawKey: row.raw_key,
        partIndex: DOWNLOAD_PART_BASE + row.link_index,
        manifestKey: row.manifest_key,
        mimeSha256: row.mime_sha256,
        key: row.object_key,
        sha256: row.sha256,
        size: row.size,
        mime,
        policy,
        now,
      }),
    ),
  );
}
export { resolveAttachmentMime };
// Conditions an operator or a later message can fix defer a paid submission instead of discarding it.
const submissionWaitCodes = [
  "password_required",
  "password_rejected",
  "backend_disabled",
  "invalid_password_config",
];
async function processRow(
  env: AttachmentConversionEnvironment,
  cfg: Config,
  row: Row,
  token: string,
  now: number,
  runToken: string,
) {
  if (cfg.sourceRawKeys && !cfg.sourceRawKeys.includes(row.raw_key)) return;
  const db = env.MAIL_CATALOG;
  const scope = sourceScope(cfg);
  const owned = `raw_key=? AND part_index=? AND policy_hash=? AND lease_token=? AND ${scope.sql} AND ${sourceFence} AND EXISTS(SELECT 1 FROM attachment_conversion_control WHERE id=1 AND token=?)`;
  const values = [row.raw_key, row.part_index, row.policy_hash, token, ...scope.values, runToken];
  const update = (sql: string, ...args: (string | number | null)[]) =>
    db
      .prepare(`UPDATE attachment_conversions SET ${sql} WHERE ${owned}`)
      .bind(...args, ...values)
      .run();
  const mime = resolveAttachmentMime(row.source_mime, row.source_filename);
  const identity = await digest(
    new TextEncoder().encode(
      JSON.stringify([
        row.raw_key,
        row.mime_sha256,
        row.part_index,
        row.source_sha256,
        row.source_size,
        mime,
        row.policy_hash,
      ]),
    ),
  );
  const findAttempt = () =>
    db
      .prepare(
        "SELECT call_id,created_at,state,receipt_json FROM attachment_conversion_calls WHERE source_identity=?",
      )
      .bind(identity)
      .first<PaidAttempt>();
  let attempt: PaidAttempt | null = null;
  let receipt: AttemptReceipt = {};
  // Record a reserved RPC's outcome even if MIME invalidated its projection while it ran.
  // Only the separately fenced projection publishes that receipt as readable content.
  const saveAttempt = async (state: string, next: AttemptReceipt) => {
    if (!attempt) return true;
    const serialized = JSON.stringify(v.parse(AttemptReceiptSchema, next));
    const result = await db
      .prepare(
        `UPDATE attachment_conversion_calls SET state=?,receipt_json=? WHERE call_id=? AND source_identity=? AND state!='complete' AND (?!='unknown' OR state!='submitted')`,
      )
      .bind(state, serialized, attempt.call_id, identity, state)
      .run();
    if (result.meta.changes) {
      attempt.state = state;
      attempt.receipt_json = serialized;
      receipt = next;
    }
    return Boolean(result.meta.changes);
  };
  const restore = async (previous: PaidAttempt) => {
    const known = attemptReceipt(previous);
    if (previous.state === "complete" && known.result) {
      const provenance = JSON.stringify({
        ...record(JSON.parse(known.result.provenance_json)),
        raw_mime_sha256: row.mime_sha256,
        original: {
          key: row.source_key,
          sha256: row.source_sha256,
          size: row.source_size,
          mime_type: row.source_mime,
        },
      });
      await update(
        "state='complete',failure_code=NULL,representation=?,result_key=?,result_sha256=?,result_size=?,provenance_json=?,preprocessing_json=?,lease_token=NULL,lease_until=0,next_attempt_at=0,updated_at=?",
        known.result.representation,
        known.result.key,
        known.result.sha256,
        known.result.size,
        provenance,
        known.preprocessing_json ?? null,
        now,
      );
    } else if (previous.state === "submitted" && known.remote_item_id) {
      await update(
        "state='submitted',failure_code=NULL,remote_item_id=?,preprocessing_json=?,lease_token=NULL,lease_until=0,next_attempt_at=?,updated_at=?",
        known.remote_item_id,
        known.preprocessing_json ?? null,
        now,
        previous.created_at,
      );
    } else {
      await update(
        "state=?,failure_code=?,lease_token=NULL,lease_until=0,next_attempt_at=0,updated_at=?",
        previous.state === "blocked" ? "blocked" : "unknown",
        previous.state === "blocked"
          ? (known.failure_code ?? "conversion_blocked")
          : "provider_outcome_unknown",
        now,
      );
    }
  };
  // Called only for an item known to be encrypted. A round is counted once the lookup returns,
  // before any candidate is tried, so a lookup failure is an ordinary transient retry while a
  // crash during decryption still uses a round. At most eight rounds per policy.
  const lookupPasswords = async () => {
    if (row.password_checks >= PASSWORD_LIMITS.candidates)
      throw new ConversionBlocked("password_attempt_budget");
    const found = await candidates(env, row);
    const counted = await update("password_checks=password_checks+1");
    if (!counted.meta.changes) throw new Error("conversion_fence_lost");
    return found;
  };
  let remoteStarted = false;
  let submissionExpired = false;
  try {
    await update("attempt_identity=?", identity);
    attempt = await findAttempt();
    if (attempt) {
      receipt = attemptReceipt(attempt);
      if (
        row.state !== "submitted" ||
        attempt.state !== "submitted" ||
        receipt.remote_item_id !== row.remote_item_id
      ) {
        await restore(attempt);
        return;
      }
    }
    // Applied after a poll, so a pause in scheduled runs cannot discard a finished paid item.
    submissionExpired =
      row.state === "submitted" && now - row.updated_at > CONVERSION_LIMITS.submittedMs;
    if (row.source_size > CONVERSION_LIMITS.sourceBytes) throw new ConversionBlocked("source_size");
    const zip = mime === "application/zip";
    const rfc822 = mime === "message/rfc822";
    const pdf = mime === "application/pdf";
    const ocr = Boolean(ocrFormat(mime));
    if (!zip && !rfc822 && !ocr && !documentFormat(mime))
      throw new ConversionBlocked(
        isNativeSearchTextMime(mime) ? "native_text_indexed" : "unsupported_format",
      );
    const pdfCanRun =
      (cfg.documents && Boolean(env.AI)) ||
      (cfg.ocr && Boolean(env.ATTACHMENT_OCR)) ||
      (cfg.pdf && Boolean(env.PDF_LOADER));
    if (
      pdf
        ? !pdfCanRun
        : !rfc822 &&
          (zip ? !cfg.zip : ocr ? !cfg.ocr || !env.ATTACHMENT_OCR : !cfg.documents || !env.AI)
    )
      throw new ConversionBlocked("backend_disabled");
    // What the path can take, checked before reading: a ZIP or message/rfc822 is handled
    // locally, a PDF tries synchronous AI.toMarkdown() first (unlocking via PDF_LOADER on
    // failure) and falls back to OCR only when needed, raster images go to OCR, and other
    // documents go to AI.toMarkdown().
    const cap = zip
      ? CONVERSION_LIMITS.sourceBytes
      : rfc822
        ? CONVERSION_LIMITS.rfc822Bytes
        : ocr
          ? pdf
            ? CONVERSION_LIMITS.ocrPdfBytes
            : CONVERSION_LIMITS.ocrImageBytes
          : CONVERSION_LIMITS.documentBytes;
    if (row.state !== "submitted" && row.source_size > cap)
      throw new ConversionBlocked("source_size");
    let output;
    let preprocessing: Record<string, unknown> =
      row.state === "submitted" && row.preprocessing_json
        ? (JSON.parse(row.preprocessing_json) as Record<string, unknown>)
        : {};
    let secrets: readonly string[] = [];
    if (row.state === "submitted") {
      if (!env.ATTACHMENT_OCR) throw new ConversionBlocked("backend_disabled");
      if (!row.remote_item_id) throw new ConversionBlocked("invalid_provider_response");
      output = await boundedRpc(() =>
        collectOcr(env.ATTACHMENT_OCR!, row.remote_item_id!, itemKey(row.source_sha256, mime)),
      );
      if (!output) {
        if (submissionExpired) throw new ConversionBlocked("ocr_processing_timeout");
        await update(
          "lease_token=NULL,lease_until=0,next_attempt_at=?",
          now + CONVERSION_LIMITS.againMs,
        );
        return;
      }
      if (preprocessing["encrypted_pdf"] === true) {
        if (!cfg.pdf) throw new ConversionBlocked("encrypted_pdf");
        // Like a missing OCR binding, a missing loader defers the paid item instead of discarding it.
        if (!env.PDF_LOADER) throw new ConversionBlocked("backend_disabled");
        const original = await readVerified(
          env.MAIL_ARCHIVE,
          row.source_key,
          row.source_sha256,
          CONVERSION_LIMITS.sourceBytes,
          row.source_size,
        );
        // Re-resolving the password that already unlocked this upload is not a new guess, so it
        // uses no round: a password found in the last round must not discard the paid result.
        // The 24-hour submission limit bounds these hourly waits instead.
        secrets = await candidates(env, row);
        await unlockPdf(env.PDF_LOADER, original, secrets);
        output.bytes = conversionText(new TextDecoder().decode(output.bytes), secrets);
      }
    } else {
      let bytes = await readVerified(
        env.MAIL_ARCHIVE,
        row.source_key,
        row.source_sha256,
        CONVERSION_LIMITS.sourceBytes,
        row.source_size,
      );
      if (pdf) {
        const isTransientMarkdownError = (error: unknown) => {
          if (error instanceof Error && error.message === "conversion_timeout") return true;
          const summary = safeErrorSummary(error);
          return (
            summary.httpStatus === 429 ||
            (summary.httpStatus !== undefined &&
              summary.httpStatus >= 500 &&
              summary.httpStatus <= 599)
          );
        };
        const tryUnlockPdf = async () => {
          if (!cfg.pdf) return false;
          if (!env.PDF_LOADER) throw new ConversionBlocked("backend_disabled");
          const probe = await probePdfEncryption(env.PDF_LOADER, bytes);
          if (probe.status === "unlocked_empty_password") {
            const saved = await saveConversionObject(env.MAIL_ARCHIVE, probe.bytes, "pdf");
            preprocessing = {
              ...preprocessing,
              owner_password_removed: true,
              service: `libpdf-${libpdfPackage.version}-isolated`,
              reported_pages: probe.pages,
              object_number_bound: probe.objects,
              members: [{ index: 0, ...saved, status: "decrypted_pdf" }],
            };
            await update("preprocessing_json=?", JSON.stringify(preprocessing));
            bytes = probe.bytes;
            return true;
          }
          if (probe.status !== "encrypted") return false;
          secrets = await lookupPasswords();
          const clear = await unlockPdf(env.PDF_LOADER, bytes, secrets);
          const saved = await saveConversionObject(env.MAIL_ARCHIVE, clear.bytes, "pdf");
          preprocessing = {
            ...preprocessing,
            encrypted_pdf: true,
            service: `libpdf-${libpdfPackage.version}-isolated`,
            reported_pages: clear.pages,
            object_number_bound: clear.objects,
            members: [{ index: 0, ...saved, status: "decrypted_pdf" }],
          };
          await update("preprocessing_json=?", JSON.stringify(preprocessing));
          bytes = clear.bytes;
          return true;
        };
        const tryPdfMarkdown = async (pdfBytes: Uint8Array, sha: string) => {
          try {
            const extracted = await boundedRpc(() => extractPdfMarkdown(env.AI!, pdfBytes, sha));
            return { ok: true as const, ...extracted };
          } catch (error) {
            // Never silently spill transient Workers AI outages/timeouts into paid OCR
            // or permanently degrade unlocked PDFs to unindexed local_decrypted_pdf.
            if (isTransientMarkdownError(error)) throw error;
            return { ok: false as const, error };
          }
        };
        const toMarkdownOutput = (text: string, format: string) => ({
          bytes: conversionText(text, secrets),
          representation: "managed_document_text",
          provenance: {
            service: "workers-ai-toMarkdown",
            format,
            embedded_images: false,
            pdf_stage: "toMarkdown",
          },
        });
        let fallbackReason: PdfOcrFallbackReason | null = null;
        if (cfg.documents && env.AI) {
          const first = await tryPdfMarkdown(bytes, row.source_sha256);
          const firstQuality = first.ok ? assessPdfMarkdownQuality(first.text, bytes.length) : null;
          if (first.ok && firstQuality === null) {
            output = toMarkdownOutput(first.text, first.format);
          } else {
            // Probe encryption in the isolated child Worker when AI.toMarkdown() fails or
            // yields empty/minimal text (some providers return empty output on encrypted PDFs).
            const unlocked =
              !first.ok || firstQuality === "empty_or_minimal_text" ? await tryUnlockPdf() : false;
            if (unlocked) {
              const clearSha = await digest(bytes);
              const second = await tryPdfMarkdown(bytes, clearSha);
              const secondQuality = second.ok
                ? assessPdfMarkdownQuality(second.text, bytes.length)
                : null;
              if (second.ok && secondQuality === null) {
                output = toMarkdownOutput(second.text, second.format);
              } else {
                fallbackReason = second.ok ? secondQuality! : "toMarkdown_failed";
                if (!cfg.ocr || !env.ATTACHMENT_OCR)
                  output = {
                    bytes,
                    representation: "local_decrypted_pdf",
                    provenance: preprocessing,
                  };
              }
            } else {
              fallbackReason = first.ok ? firstQuality! : "toMarkdown_failed";
              if (!cfg.ocr || !env.ATTACHMENT_OCR) {
                if (!first.ok) throw first.error;
                throw new ConversionBlocked("backend_disabled");
              }
            }
          }
        } else {
          const unlocked = await tryUnlockPdf();
          if (unlocked && (!cfg.ocr || !env.ATTACHMENT_OCR)) {
            output = { bytes, representation: "local_decrypted_pdf", provenance: preprocessing };
          } else {
            fallbackReason = "documents_disabled";
          }
        }
        if (!output) {
          if (!cfg.ocr || !env.ATTACHMENT_OCR) throw new ConversionBlocked("backend_disabled");
          preprocessing = { ...preprocessing, pdf_fallback_reason: fallbackReason };
        }
      }
      if (!output) {
        if (zip) {
          output = await convertZip(env.MAIL_ARCHIVE, bytes, lookupPasswords);
        } else if (rfc822) {
          output = await convertRfc822(bytes);
        } else {
          if (bytes.length > cap) throw new ConversionBlocked("source_size");
          if (ocr) await boundedRpc(() => verifyOcr(env.ATTACHMENT_OCR!));
          const reservation = await db.batch([
            db
              .prepare(
                `INSERT INTO attachment_conversion_calls(call_id,source_identity,policy_hash,created_at,state) SELECT ?,?,?,?,'reserved' WHERE (SELECT COUNT(*) FROM attachment_conversion_calls WHERE policy_hash=?)<? AND EXISTS(SELECT 1 FROM attachment_conversions WHERE ${owned}) AND EXISTS(SELECT 1 FROM attachment_conversion_control WHERE id=1 AND token=? AND lease_until>?) ON CONFLICT(source_identity) DO NOTHING`,
              )
              .bind(
                token,
                identity,
                row.policy_hash,
                now,
                row.policy_hash,
                cfg.maxCalls ?? Number.MAX_SAFE_INTEGER,
                ...values,
                runToken,
                Math.max(now, Date.now()),
              ),
            db
              .prepare(
                `UPDATE attachment_conversions SET state='running',updated_at=? WHERE ${owned} AND EXISTS(SELECT 1 FROM attachment_conversion_calls WHERE call_id=?)`,
              )
              .bind(now, ...values, token),
          ]);
          if (!reservation[0]!.meta.changes) {
            attempt = await findAttempt();
            if (attempt) {
              await restore(attempt);
              return;
            }
            // Without a cap, a refused reservation means the run lost its lease: the
            // part waits for the next run instead of being blocked.
            if (cfg.maxCalls === undefined) throw new Error("conversion_lease_lost");
            throw new ConversionBlocked("call_budget_exhausted");
          }
          attempt = { call_id: token, created_at: now, state: "reserved", receipt_json: null };
          remoteStarted = true;
          if (ocr) {
            const key = itemKey(row.source_sha256, mime);
            const result = await boundedRpc(() =>
              env.ATTACHMENT_OCR!.items.upload(key, new Blob([bytes], { type: mime })),
            );
            const id = remoteId(result, key);
            await saveAttempt("submitted", {
              remote_item_id: id,
              preprocessing_json: JSON.stringify(preprocessing),
            });
            await update(
              "state='submitted',remote_item_id=?,preprocessing_json=?,lease_token=NULL,lease_until=0,next_attempt_at=?,updated_at=?",
              id,
              Object.keys(preprocessing).length ? JSON.stringify(preprocessing) : null,
              now + CONVERSION_LIMITS.againMs,
              now,
            );
            return;
          }
          output = await boundedRpc(() => convertDocument(env.AI!, bytes, mime, row.source_sha256));
        }
      }
    }
    const saved = await saveConversionObject(
      env.MAIL_ARCHIVE,
      output.bytes,
      output.representation === "local_decrypted_pdf" ? "pdf" : "text",
    );
    const provenance = JSON.stringify({
      version: 1,
      raw_mime_sha256: row.mime_sha256,
      original: {
        key: row.source_key,
        sha256: row.source_sha256,
        size: row.source_size,
        mime_type: row.source_mime,
      },
      derived: { ...saved, representation: output.representation },
      ...output.provenance,
      preprocessing,
      ...(preprocessing["members"] ? { members: preprocessing["members"] } : {}),
    });
    if (attempt) {
      const committed = await saveAttempt(
        "complete",
        v.parse(AttemptReceiptSchema, {
          ...receipt,
          preprocessing_json: JSON.stringify(preprocessing),
          result: { ...saved, representation: output.representation, provenance_json: provenance },
        }),
      );
      if (!committed) {
        const current = await findAttempt();
        if (current) {
          await restore(current);
          return;
        }
      }
    }
    await update(
      "state='complete',failure_code=NULL,representation=?,result_key=?,result_sha256=?,result_size=?,provenance_json=?,lease_token=NULL,lease_until=0,updated_at=?",
      output.representation,
      saved.key,
      saved.sha256,
      saved.size,
      provenance,
      now,
    );
  } catch (caught) {
    // After 24 hours, a submission that still cannot complete stops waiting.
    const error =
      submissionExpired &&
      !(caught instanceof ConversionBlocked && !submissionWaitCodes.includes(caught.code))
        ? new ConversionBlocked("ocr_processing_timeout")
        : caught;
    const blocked = error instanceof ConversionBlocked;
    const submissionWait =
      row.state === "submitted" && blocked && submissionWaitCodes.includes(error.code);
    if (attempt && remoteStarted)
      await saveAttempt(blocked ? "blocked" : "unknown", {
        ...receipt,
        ...(blocked ? { failure_code: error.code } : {}),
      });
    else if (
      attempt &&
      row.state === "submitted" &&
      blocked &&
      !submissionWait &&
      !(await saveAttempt("blocked", { ...receipt, failure_code: error.code }))
    ) {
      // A receipt that already holds the result (e.g. a failed row write after its commit) wins.
      const current = await findAttempt();
      if (current) {
        await restore(current);
        return;
      }
    }
    // Provider exception text is deliberately discarded: it may echo document/password data.
    // Emit only sanitized diagnostic metadata for unexpected/transient failures (#816).
    const nextState = submissionWait
      ? "submitted"
      : blocked
        ? "blocked"
        : remoteStarted
          ? "unknown"
          : row.state === "submitted"
            ? "submitted"
            : "pending";
    const failureCode = blocked
      ? error.code
      : remoteStarted
        ? "provider_outcome_unknown"
        : "temporarily_unavailable";
    if (!blocked) {
      console.error(
        JSON.stringify({
          event: "attachment_conversion_item",
          state: nextState,
          failureCode,
          ...safeRawKeyContext(row.raw_key),
          ...safeErrorSummary(caught),
        }),
      );
    }
    await update(
      "state=?,failure_code=?,lease_token=NULL,lease_until=0,next_attempt_at=?,updated_at=?",
      nextState,
      failureCode,
      now +
        // A broken private dictionary does not change the policy hash, so its blocked items
        // are rechecked hourly like a missing password instead of waiting for a new policy.
        (blocked &&
        (["password_required", "password_rejected"].includes(error.code) ||
          (error.code === "invalid_password_config" && !submissionWait))
          ? CONVERSION_LIMITS.passwordAgainMs
          : CONVERSION_LIMITS.againMs),
      row.state === "submitted" ? row.updated_at : now,
    );
  }
}
const policyHash = (cfg: Config) => digest(new TextEncoder().encode(JSON.stringify(cfg)));
/** The parts that a run may take once they are due. */
const OPEN_SQL = `(state IN ('pending','submitted') OR (state='blocked' AND failure_code IN ('password_required','password_rejected','invalid_password_config')) OR (state='unknown' AND EXISTS(SELECT 1 FROM attachment_conversion_calls c WHERE c.source_identity=attachment_conversions.attempt_identity AND c.state IN ('submitted','complete','blocked'))))`;

/** When a part of the mail may be tried again; null when none is open. What the provider still
 * works on may be collected at any time. */
export async function conversionRetryAt(
  env: AttachmentConversionEnvironment,
  rawKey: string,
): Promise<number | null> {
  const cfg = config(env);
  if (!cfg) return null;
  return env.MAIL_CATALOG.withSession("first-primary")
    .prepare(
      `SELECT MIN(CASE state WHEN 'submitted' THEN 0 ELSE next_attempt_at END) AS due
        FROM attachment_conversions WHERE raw_key=? AND policy_hash=? AND ${OPEN_SQL}`,
    )
    .bind(rawKey, await policyHash(cfg))
    .first<number>("due");
}

/** Bounded scheduled repair; the caller must provide private opt-in before any provider calls. */
export async function repairAttachmentConversions(
  env: AttachmentConversionEnvironment,
  now = Date.now(),
) {
  const result = await run(env, now, { limit: CONVERSION_LIMITS.repair });
  return result.enabled
    ? { enabled: true, processed: result.processed, ...(result.busy && { busy: true }) }
    : { enabled: false, processed: 0 };
}

/** Another run holds the conversion lease; the receipt step retries later. */
export class ConversionBusy extends Error {
  constructor() {
    super("conversion_busy");
  }
}

/**
 * Convert one new live mail's attachments and downloaded files in its enrichment workflow
 * (ADR 0022, ADR 0023): discover its parts, convert the due ones and collect finished
 * OCR items whenever it is asked. `submitted` counts OCR items still processing, for a
 * task to collect later. Throws ConversionBusy while another run holds the lease.
 */
export async function convertMailAttachments(
  env: AttachmentConversionEnvironment,
  rawKey: string,
  now = Date.now(),
  limit: number = CONVERSION_LIMITS.mailParts,
) {
  // Only a live mail with attachments or fetched downloads takes the shared lease.
  const live = await env.MAIL_CATALOG.withSession("first-primary")
    .prepare(
      "SELECT 1 FROM archive_sources s JOIN mail_extractions e ON e.raw_key=s.raw_key WHERE s.raw_key=? AND s.source_kind='email_routing' AND e.extractor_version='mime-v1' AND (e.attachment_count>0 OR EXISTS(SELECT 1 FROM mail_link_downloads d WHERE d.raw_key=s.raw_key AND d.state='fetched'))",
    )
    .bind(rawKey)
    .first();
  if (!live) return { enabled: false, processed: 0, submitted: 0 };
  const result = await run(env, now, { limit, rawKey });
  if (result.busy) throw new ConversionBusy();
  if (!result.enabled) return { enabled: false, processed: 0, submitted: 0 };
  const submitted = await env.MAIL_CATALOG.withSession("first-primary")
    .prepare(
      "SELECT COUNT(*) AS n FROM attachment_conversions WHERE raw_key=? AND state='submitted'",
    )
    .bind(rawKey)
    .first<number>("n");
  return { enabled: true, processed: result.processed, submitted: submitted ?? 0 };
}

async function run(
  env: AttachmentConversionEnvironment,
  now: number,
  options: { limit: number; rawKey?: string },
) {
  const cfg = config(env);
  if (!cfg) return { enabled: false, busy: false, processed: 0 };
  // Receipt recovery requires no provider binding. Per-part gates still prohibit paid calls.
  const token = crypto.randomUUID();
  const policy = await policyHash(cfg);
  // Renewed before each part, so a run of many parts keeps it while it works.
  const lease = await env.MAIL_CATALOG.prepare(
    `INSERT INTO attachment_conversion_control(id,token,lease_until) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token,lease_until=excluded.lease_until WHERE attachment_conversion_control.lease_until<=?`,
  )
    .bind(token, now + CONVERSION_LIMITS.leaseMs, now)
    .run();
  if (!lease.meta.changes) return { enabled: true, busy: true, processed: 0 };
  try {
    const scope = sourceScope(cfg);
    await discover(env, cfg, policy, now, options.rawKey);
    await env.MAIL_CATALOG.prepare(
      `UPDATE attachment_conversions SET state='unknown',failure_code='provider_outcome_unknown',lease_token=NULL,lease_until=0 WHERE state='running' AND lease_until<=? AND ${scope.sql}`,
    )
      .bind(now, ...scope.values)
      .run();
    // A mail's own run collects its submitted OCR items whenever it asks; the shared
    // repair polls each at most every five minutes.
    const one = options.rawKey === undefined ? "" : " AND raw_key=?";
    const due =
      options.rawKey === undefined
        ? "next_attempt_at<=?"
        : "(next_attempt_at<=? OR state='submitted')";
    const only = options.rawKey === undefined ? [] : [options.rawKey];
    const rows = (
      await env.MAIL_CATALOG.prepare(
        `SELECT attachment_conversions.*,CASE WHEN part_index<${DOWNLOAD_PART_BASE} THEN (SELECT json_extract(p.value,'$.filename') FROM mail_extractions e,json_each(e.attachments_json) p WHERE e.raw_key=attachment_conversions.raw_key AND e.extractor_version='mime-v1' AND e.manifest_key=attachment_conversions.manifest_key AND json_extract(p.value,'$.index')=attachment_conversions.part_index LIMIT 1) ELSE (SELECT filename FROM mail_link_downloads d WHERE d.raw_key=attachment_conversions.raw_key AND d.link_index=attachment_conversions.part_index-${DOWNLOAD_PART_BASE} LIMIT 1) END AS source_filename FROM attachment_conversions WHERE policy_hash=?${one} AND ${OPEN_SQL} AND ${due} AND lease_until<=? AND ${scope.sql} AND ${sourceFence} ORDER BY CASE state WHEN 'submitted' THEN 0 ELSE 1 END,next_attempt_at,raw_key,part_index LIMIT ?`,
      )
        .bind(policy, ...only, now, now, ...scope.values, options.limit)
        .all<Row>()
    ).results;
    let processed = 0;
    for (const row of rows) {
      const partToken = crypto.randomUUID();
      const claimTime = Math.max(now, Date.now());
      // oxlint-disable-next-line no-await-in-loop -- See below.
      const renewed = await env.MAIL_CATALOG.prepare(
        "UPDATE attachment_conversion_control SET lease_until=? WHERE id=1 AND token=?",
      )
        .bind(claimTime + CONVERSION_LIMITS.leaseMs, token)
        .run();
      if (!renewed.meta.changes) break;
      // oxlint-disable-next-line no-await-in-loop -- One part at a time, never concurrent attachment buffers/RPCs.
      const claim = await env.MAIL_CATALOG.prepare(
        `UPDATE attachment_conversions SET lease_token=?,lease_until=? WHERE raw_key=? AND part_index=? AND policy_hash=? AND state=? AND ${OPEN_SQL} AND ${due} AND lease_until<=? AND ${scope.sql} AND ${sourceFence} AND EXISTS(SELECT 1 FROM attachment_conversion_control WHERE id=1 AND token=? AND lease_until>?)`,
      )
        .bind(
          partToken,
          claimTime + CONVERSION_LIMITS.partLeaseMs,
          row.raw_key,
          row.part_index,
          policy,
          row.state,
          claimTime,
          claimTime,
          ...scope.values,
          token,
          claimTime,
        )
        .run();
      if (!claim.meta.changes) continue;
      // oxlint-disable-next-line no-await-in-loop -- Durable commit/uncertain outcome before the next part.
      await processRow(env, cfg, row, partToken, now, token);
      processed++;
    }
    return { enabled: true, busy: false, processed };
  } finally {
    await env.MAIL_CATALOG.prepare(
      "DELETE FROM attachment_conversion_control WHERE id=1 AND token=?",
    )
      .bind(token)
      .run();
  }
}
