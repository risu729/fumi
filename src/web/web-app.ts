// The web client (ADR 0013). src/http/http.ts has verified the request's origin and Access
// JWT before it imports this module, so the email, queue, cron and Workflow handlers
// never load the UI code.
import start from "@tanstack/react-start/server-entry";
import { HttpError } from "../shared/auth.ts";
import {
  type RemoteImages,
  SHOWN_IMAGE,
  cleanMailHtml,
  mailDocumentHeaders,
  textDocument,
} from "../mail/mail-html.ts";
import { mayLoadRemoteImages } from "../mail/remote-image-gate.ts";
import {
  inlineImageResponse,
  MAIL_IMAGE_ROUTE,
  MAIL_INLINE_ROUTE,
  remoteImageResponse,
  storedImageResponse,
} from "../mail/mail-image.ts";
import { receiptImage, recordRefusal, refusedImages } from "../processing/mail-image-prefetch.ts";
import { BIMI_LOGO_ROUTE, bimiLogoResponse } from "../security/bimi-view.ts";
import {
  attachmentResponse,
  downloadName,
  downloadRequestRefusal,
  MAIL_ATTACHMENT_ROUTE,
  MAIL_PDF_ROUTE,
  pdfRequestRefusal,
  pdfResponse,
} from "./mail-download.ts";
import { imageMap, imageMapKey, keepImageMap } from "../mail/mail-image-map.ts";
import {
  readMailDownload,
  readMailHtml,
  readMailHtmlKey,
  readMailInline,
  readMailPdf,
} from "../mail/mail-resources.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";
import { scriptCallRefusal } from "../../web/script-call.ts";
import type { MailLiveEnvironment } from "../mail/mail-live.ts";
import type { MailReadEnvironment } from "../shared/mail-record.ts";
import type { WebContext } from "./web-context.ts";
import { requestTimeZone, webMail } from "./web-mail.ts";
import { webPush, type WebPushEnvironment } from "../push/web-push.ts";
import { webWrite, type WebWriteEnvironment } from "./web-write.ts";

export const SERVER_FUNCTION_PREFIX = "/api/web/fn/";
/** `/api/web/mail/mail_<id>/html`: a mail's cleaned HTML, for the mail page's frame. */
const MAIL_HTML_PATH = /^\/api\/web\/mail\/(mail_[A-Za-z0-9-]{1,128})\/html$/;

/**
 * A mail's HTML as its own document (ADR 0013). Only the mail page's frame loads it: a
 * navigation, a script or another site's page cannot send these headers. When the
 * cleaner cannot parse the HTML, the frame shows the mail's text instead.
 */
async function mailHtml(
  request: Request,
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    throw new HttpError(405, "method_not_allowed");
  if (
    request.headers.get("sec-fetch-dest") !== "iframe" ||
    request.headers.get("sec-fetch-site") !== "same-origin"
  )
    throw new HttpError(403, "cross_site_request");
  if (!hasScope(principal, "mail:read")) throw new HttpError(403, "forbidden");
  const [mail, load, refused] = await Promise.all([
    readMailHtml(env, principal, id),
    mayLoadRemoteImages(env, id),
    refusedImages(env, id),
  ]);
  if (mail === null) throw new HttpError(404, "not_found");
  const url = new URL(request.url);
  const host = url.host;
  // A mail treated as spam names no remote image until the owner presses "Show images",
  // which loads the frame again with `?images=shown` (ADR 0019 decision 5).
  const remote: RemoteImages = load
    ? "load"
    : url.searchParams.get("images") === SHOWN_IMAGE
      ? "shown"
      : "held";
  let document: string;
  let direct: string[] = [];
  try {
    let images;
    ({ document, images, direct } = await cleanMailHtml(
      mail.html,
      host,
      id,
      mail.inline,
      remote,
      refused,
    ));
    // The image requests of this opening take their addresses from here (ADR 0019). A
    // held frame found none, which is not the mail's map.
    if (remote !== "held") keepImageMap(imageMapKey(id, mail.htmlKey, host), images);
  } catch (error) {
    // Shown as text: the frame names no image.
    keepImageMap(imageMapKey(id, mail.htmlKey, host), new Map());
    console.error(
      JSON.stringify({
        event: "web_mail_html_unclean",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    document = textDocument(await mail.text());
  }
  return new Response(request.method === "HEAD" ? null : document, {
    headers: mailDocumentHeaders(url.origin, id, remote, direct),
  });
}

/** Only an image request of fumi's own pages, under `mail:read`, gets a mail's image. */
function imageRequest(request: Request, principal: MailPrincipal): void {
  if (request.method !== "GET" && request.method !== "HEAD")
    throw new HttpError(405, "method_not_allowed");
  if (
    request.headers.get("sec-fetch-dest") !== "image" ||
    request.headers.get("sec-fetch-site") !== "same-origin"
  )
    throw new HttpError(403, "cross_site_request");
  if (!hasScope(principal, "mail:read")) throw new HttpError(403, "forbidden");
}

/**
 * One image part of a mail, for a `cid:` image in its frame (ADR 0013): a part declared as
 * an image whose first bytes are PNG, JPEG, GIF or WebP.
 */
async function mailInline(
  request: Request,
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  part: number,
): Promise<Response> {
  imageRequest(request, principal);
  const image = await readMailInline(env, principal, id, part);
  if (image === null) throw new HttpError(404, "not_found");
  return inlineImageResponse(image.bytes, request.method === "HEAD");
}

/** One attachment of a mail, saved as a file (ADR 0013), under `mail:read`. */
async function mailAttachment(
  request: Request,
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  index: number,
): Promise<Response> {
  const refusal = downloadRequestRefusal(request);
  if (refusal?.status === 403 && request.headers.get("sec-fetch-dest") === "document")
    // A followed link that did not start on fumi's page (pasted, or back from an Access
    // sign-in on another site) gets the mail's page instead, to tap the link there.
    return withHeaders(new Response(null, { status: 303, headers: { Location: `/m/${id}` } }), {
      "Cache-Control": "no-store",
    });
  if (refusal) throw refusal;
  if (!hasScope(principal, "mail:read")) throw new HttpError(403, "forbidden");
  const file = await readMailDownload(env, principal, id, index, request.method === "HEAD");
  if (file === null) throw new HttpError(404, "not_found");
  return attachmentResponse(downloadName(file.filename, index), file.size, file.body);
}

/** The policy of the files under `/assets/`, for the workers among them. */
const ASSET_POLICY = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";

/** One PDF attachment of a mail, for PDF.js in its page to draw, under `mail:read`. */
async function mailPdf(
  request: Request,
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  index: number,
): Promise<Response> {
  const refusal = pdfRequestRefusal(request);
  if (refusal) throw refusal;
  if (!hasScope(principal, "mail:read")) throw new HttpError(403, "forbidden");
  const file = await readMailPdf(env, principal, id, index);
  if (file === null) throw new HttpError(404, "not_found");
  return pdfResponse(file.size, file.body);
}

/**
 * One remote image of a mail (ADR 0016). Only an image request from fumi's own pages
 * gets it, under `mail:read`, and only for an address the cleaned mail names. The
 * addresses come from the frame's clean of the same HTML part when this isolate still
 * has it, otherwise from one clean shared by the requests that arrive together
 * (ADR 0019). The path holds a key, never the address.
 */
async function mailImage(
  request: Request,
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  key: string,
): Promise<Response> {
  imageRequest(request, principal);
  const url = new URL(request.url);
  // Read on every request: a mail that is no longer readable serves nothing. A mail
  // treated as spam loads an image only from a frame the owner asked to show, whose paths
  // say so (ADR 0019 decision 5); its held frame's policy refuses every other one. Both
  // reads run at once.
  const [read, load] = await Promise.all([
    readMailHtmlKey(env, principal, id),
    url.searchParams.has(SHOWN_IMAGE) ? true : mayLoadRemoteImages(env, id),
  ]);
  if (read === null) throw new HttpError(404, "not_found");
  const { htmlKey, rawKey } = read;
  if (!load) throw new HttpError(403, "images_held");
  const host = url.host;
  const images = await imageMap(imageMapKey(id, htmlKey, host), async () => {
    const mail = await readMailHtml(env, principal, id);
    // The row changed since it was read above: keep nothing under the older key, so a
    // later request reads and cleans again.
    if (mail === null || mail.htmlKey !== htmlKey) throw new HttpError(404, "not_found");
    try {
      return (await cleanMailHtml(mail.html, host, id, mail.inline)).images;
    } catch {
      // The frame showed this mail as text: it names no image.
      return new Map();
    }
  });
  const address = images.get(key);
  if (address === undefined) throw new HttpError(404, "not_found");
  // Fetched at receipt (ADR 0019): served from R2, and a failed one is not asked again.
  const receipt = await receiptImage(env, rawKey, key);
  if (receipt.kind === "stored") {
    const stored = storedImageResponse(receipt.bytes, request.method === "HEAD");
    // Stored bytes that no longer pass as an image are not fetched again either.
    if (stored === null) throw new HttpError(502, "image_unavailable");
    return stored;
  }
  if (receipt.kind === "failed") throw new HttpError(502, "image_unavailable");
  return remoteImageResponse(address, request.method === "HEAD", {
    failed: (outcome) => recordRefusal(env, rawKey, key, address, outcome),
  });
}

// Scripts run only with the nonce of this response; everything else comes from this
// origin. Mail HTML is never part of a page: it gets its own document and policy.
function pagePolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'`,
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function withHeaders(response: Response, headers: Record<string, string>): Response {
  const result = new Response(response.body, response);
  result.headers.set("X-Content-Type-Options", "nosniff");
  result.headers.set("Referrer-Policy", "no-referrer");
  for (const [name, value] of Object.entries(headers)) result.headers.set(name, value);
  return result;
}

export async function handleWeb(
  request: Request,
  env: Pick<Env, "ASSETS"> &
    MailReadEnvironment &
    MailLiveEnvironment &
    WebPushEnvironment &
    WebWriteEnvironment,
  principal: MailPrincipal,
): Promise<Response> {
  const { pathname, host } = new URL(request.url);
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const timeZone = requestTimeZone(request);
  const context: WebContext = {
    principal,
    nonce,
    host,
    mail: webMail(env, principal, timeZone),
    write: webWrite(env, principal, timeZone),
    push: webPush(env, principal, timeZone),
  };

  if (pathname.startsWith(SERVER_FUNCTION_PREFIX)) {
    const refusal = scriptCallRefusal(request);
    if (refusal) throw new HttpError(refusal.status, refusal.code);
    return withHeaders(await start.fetch(request, { context }), { "Cache-Control": "no-store" });
  }
  const html = MAIL_HTML_PATH.exec(pathname);
  if (html) return mailHtml(request, env, principal, html[1]!);
  const image = MAIL_IMAGE_ROUTE.exec(pathname);
  if (image) return mailImage(request, env, principal, image[1]!, image[2]!);
  const inline = MAIL_INLINE_ROUTE.exec(pathname);
  if (inline) return mailInline(request, env, principal, inline[1]!, Number(inline[2]));
  const attachment = MAIL_ATTACHMENT_ROUTE.exec(pathname);
  if (attachment)
    return mailAttachment(request, env, principal, attachment[1]!, Number(attachment[2]));
  const pdf = MAIL_PDF_ROUTE.exec(pathname);
  if (pdf) return mailPdf(request, env, principal, pdf[1]!, Number(pdf[2]));
  const logo = BIMI_LOGO_ROUTE.exec(pathname);
  if (logo) {
    // A sender's BIMI logo (ADR 0018), as an image of fumi's own pages under `mail:read`.
    imageRequest(request, principal);
    return bimiLogoResponse(env.MAIL_CATALOG, logo[1]!, request.method === "HEAD");
  }
  // No other web route exists under /api/ yet.
  if (pathname.startsWith("/api/")) throw new HttpError(404, "not_found");
  if (request.method !== "GET" && request.method !== "HEAD")
    throw new HttpError(405, "method_not_allowed");

  const file = await env.ASSETS.fetch(request);
  if (file.status !== 404)
    return withHeaders(file, {
      // Vite names the files under /assets/ by their content, so they never change. A
      // redirect to one (the assets binding answers an encoded spelling with 307) is
      // not such a file.
      "Cache-Control":
        pathname.startsWith("/assets/") && (file.ok || file.status === 304)
          ? "private, max-age=31536000, immutable"
          : "no-cache",
      // A worker started from a file runs under the policy of the file's own response,
      // not the page's: PDF.js's worker, which parses a sender's PDF, may load only
      // fumi's files and compile their WebAssembly. A script or style the page loads
      // ignores this header.
      ...(pathname.startsWith("/assets/") && {
        "Content-Security-Policy": ASSET_POLICY,
      }),
    });

  return withHeaders(await start.fetch(request, { context }), {
    "Cache-Control": "no-store",
    "Content-Security-Policy": pagePolicy(nonce),
  });
}
