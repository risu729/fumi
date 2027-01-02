// Attachment downloads for the web client (ADR 0013): the bytes of one part of a mail,
// always saved as a file, never shown by the browser.
import { HttpError } from "../shared/auth.ts";
import { truncateBytes } from "../shared/plain-text.ts";

const FILE_NAME_LIMITS = {
  /** UTF-8 bytes of a file name.
   * Platform: most file systems take 255; a browser adds " (1)" and its own ending. */
  bytes: 200,
  /** Bytes of an ending that is kept when the name is cut. Choice: no file type has a longer. */
  extensionBytes: 16,
} as const;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/**
 * Characters no file name shows as written: controls, lone surrogates, line and
 * paragraph separators, path separators, and every format character (direction marks,
 * zero-width characters, joiners, tag characters), which could hide or reorder a name.
 */
const UNSHOWN = /[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}/\\]/u;

/**
 * The sender's file name as fumi shows and saves it: each character above as a space,
 * spaces joined, no leading dots (a hidden file) and at most 200 UTF-8 bytes with its
 * extension kept. Null when nothing is left.
 */
export function cleanFileName(filename: string | null): string | null {
  let name = [...(filename ?? "")]
    .map((character) => (UNSHOWN.test(character) ? " " : character))
    .join("")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^[.\s]+/u, "");
  if (bytes(name) > FILE_NAME_LIMITS.bytes) {
    const dot = name.lastIndexOf(".");
    const extension =
      dot > 0 && bytes(name.slice(dot)) <= FILE_NAME_LIMITS.extensionBytes ? name.slice(dot) : "";
    const stem = name.slice(0, name.length - extension.length);
    name = (
      truncateBytes(stem, FILE_NAME_LIMITS.bytes - bytes(extension)).trimEnd() + extension
    ).trim();
  }
  return name === "" ? null : name;
}

/** The name to save an attachment under: its clean name, or `attachment-<index>`. */
export function downloadName(filename: string | null, index: number): string {
  return cleanFileName(filename) ?? `attachment-${index}`;
}

/** RFC 6266 `Content-Disposition` naming the file, with an ASCII fallback. */
export function attachmentDisposition(name: string): string {
  const fallback = [...name]
    .map((character) =>
      /^[\x20-\x7e]$/.test(character) && !/["%;\\]/.test(character) ? character : "_",
    )
    .join("");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * Only a link or download started on fumi's own pages gets an attachment: a navigation
 * (`Sec-Fetch-Mode: navigate`) from the same origin. A script's request, a frame, an
 * image and another site's link are refused.
 */
export function downloadRequestRefusal(request: Request): HttpError | null {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new HttpError(405, "method_not_allowed");
  if (
    request.headers.get("sec-fetch-site") !== "same-origin" ||
    request.headers.get("sec-fetch-mode") !== "navigate" ||
    !["document", "empty"].includes(request.headers.get("sec-fetch-dest") ?? "")
  )
    return new HttpError(403, "cross_site_request");
  return null;
}

/** The attachment as a file to save: opaque bytes the browser neither shows nor sniffs. */
export function attachmentResponse(
  name: string,
  size: number,
  body: ReadableStream | null,
): Response {
  return new Response(body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(size),
      "Content-Disposition": attachmentDisposition(name),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Only a script of fumi's own pages reads a PDF's bytes to draw them: a `GET` with
 * `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Dest: empty` and
 * `X-Requested-With: XMLHttpRequest`, which a navigation, a frame, an image, a form or
 * another site cannot send together.
 */
export function pdfRequestRefusal(request: Request): HttpError | null {
  if (request.method !== "GET") return new HttpError(405, "method_not_allowed");
  if (
    request.headers.get("sec-fetch-site") !== "same-origin" ||
    request.headers.get("sec-fetch-dest") !== "empty" ||
    request.headers.get("x-requested-with") !== "XMLHttpRequest"
  )
    return new HttpError(403, "cross_site_request");
  return null;
}

/**
 * A PDF's bytes for PDF.js in the page. Opened as a document by any other means, the
 * browser would save it, and it could run nothing.
 */
export function pdfResponse(size: number, body: ReadableStream | null): Response {
  return new Response(body, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(size),
      "Content-Disposition": "attachment",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    },
  });
}
