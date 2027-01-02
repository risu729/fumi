// The stored parts of a mail: its original, body, attachments and their conversions, the images
// and PDFs of its page, and the files fetched from its links.
import * as v from "valibot";
import {
  CONVERSION_LIMITS,
  ConversionBlocked,
  readVerified,
} from "../extraction/attachment-conversion-io.ts";
import { conversionPartId, DOWNLOAD_PART_BASE } from "../extraction/conversion-part.ts";
import { htmlToText } from "../extraction/html-text.ts";
import { imageType } from "./mail-image.ts";
import {
  type Attachment,
  extractionCurrent,
  mailRow,
  type MailRow,
  requireRead,
  textPart,
} from "./mail-rows.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { decodePageToken, encodePageToken } from "../shared/page-token.ts";
import {
  CURRENT_EXTRACTION_SQL,
  inboundMessageId,
  type MailReadEnvironment,
} from "../shared/mail-record.ts";
import { objectPrefix } from "../shared/object-prefix.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import { truncateCodeUnits } from "../shared/utf16.ts";

export function resourceUri(base: string, id: string, kind: string) {
  return new URL(`/api/mail/${encodeURIComponent(id)}/${kind}`, base).href;
}

/** One selected raster image per MCP response, before base64 encoding. */
const MCP_IMAGE_BYTES = 4 * 1024 * 1024;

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

export async function attachmentConversionCoverage(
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
          members: conversionMembers(row).map((member) => ({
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
export async function mailDownloads(env: MailReadEnvironment, rawKey: string, index?: number) {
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
export function downloadView(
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

function conversionMembers(row: { provenance_json: string | null }): ConversionMember[] {
  return row.provenance_json
    ? ((JSON.parse(row.provenance_json) as { members?: ConversionMember[] }).members ?? [])
    : [];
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
    ? conversionMembers(row).find(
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
  kind: "raw" | "body" | "text" | "html" | "attachment",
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
          : kind === "html"
            ? row.body_html_key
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
export const imagePart = (entry: Attachment) => {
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
export const pdfPart = (entry: Attachment) => {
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

const PendingCursorSchema = v.strictTuple([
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
  const after = args.next_page_token
    ? decodePageToken(args.next_page_token, PendingCursorSchema)
    : null;
  if (args.next_page_token && !after) throw new MailReadError("invalid_page_token");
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
      ? encodePageToken([last.created_at, last.raw_key, last.link_index])
      : null,
  };
}
