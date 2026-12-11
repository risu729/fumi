// Attachment downloads for the web client (ADR 0013): the bytes of one part of a mail,
// always saved as a file, never shown by the browser.
import { HttpError } from "./auth.ts";

/** `/api/web/mail/mail_<id>/attachment/<index>`: one attachment, by its part index. */
export const MAIL_ATTACHMENT_ROUTE =
  /^\/api\/web\/mail\/(mail_[A-Za-z0-9-]{1,128})\/attachment\/(0|[1-9]\d{0,3})$/;

const MAX_NAME = 150;

/**
 * The name to save an attachment under: the sender's file name without control
 * characters, path separators or leading dots, at most 150 characters with its extension
 * kept, or `attachment-<index>` when nothing is left.
 */
export function downloadName(filename: string | null, index: number): string {
  let name = [...(filename ?? "")]
    .map((character) => (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}/\\]/u.test(character) ? " " : character))
    .join("")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^[.\s]+/u, "");
  const characters = [...name];
  if (characters.length > MAX_NAME) {
    const dot = name.lastIndexOf(".");
    const extension = dot > 0 ? [...name.slice(dot)] : [];
    const kept = extension.length > 0 && extension.length <= 16 ? extension : [];
    name = (characters.slice(0, MAX_NAME - kept.length).join("") + kept.join("")).trim();
  }
  return name === "" ? `attachment-${index}` : name;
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
