// The web client (ADR 0013). src/http/http.ts has verified the request's origin and Access
// JWT before it imports this module, so the email, queue, cron and Workflow handlers
// never load the UI code.
import type { Context, MiddlewareHandler } from "hono";
import start from "@tanstack/react-start/server-entry";
import { HttpError } from "../shared/auth.ts";
import {
  type RemoteImages,
  SHOWN_IMAGE,
  cleanMailHtml,
  mailDocumentHeaders,
  textDocument,
} from "../mail/mail-html.ts";
import { mayLoadRemoteImages, storedImagesExpired } from "../mail/remote-image-gate.ts";
import {
  inlineImageResponse,
  remoteImageResponse,
  storedImageResponse,
} from "../mail/mail-image.ts";
import { receiptImage, recordRefusal, refusedImages } from "../processing/mail-image-prefetch.ts";
import { bimiLogoResponse } from "../security/bimi-view.ts";
import {
  attachmentResponse,
  downloadName,
  downloadRequestRefusal,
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
import {
  allowMethods,
  createApp,
  refusedBy,
  requireScope,
  REST,
  type SignedIn,
} from "../shared/http.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import { scriptCallRefusal } from "../../web/script-call.ts";
import type { MailLiveEnvironment } from "../mail/mail-live.ts";
import type { MailReadEnvironment } from "../shared/mail-record.ts";
import type { WebContext } from "./web-context.ts";
import { requestTimeZone, webMail } from "./web-mail.ts";
import { webPush, type WebPushEnvironment } from "../push/web-push.ts";
import { webWrite, type WebWriteEnvironment } from "./web-write.ts";

export const SERVER_FUNCTION_PREFIX = "/api/web/fn/";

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
  const [mail, load, expired, refused] = await Promise.all([
    readMailHtml(env, principal, id),
    mayLoadRemoteImages(env, id),
    storedImagesExpired(env, id),
    refusedImages(env, id),
  ]);
  if (mail === null) throw new HttpError(404, "not_found");
  const url = new URL(request.url);
  const host = url.host;
  // A mail treated as spam names no remote image until the owner presses "Show images",
  // which loads the frame again with `?images=shown` (ADR 0019 decision 5). Nor does one
  // whose stored images are deleted, as their senders would learn of this opening.
  const asked = url.searchParams.get("images") === SHOWN_IMAGE;
  const remote: RemoteImages =
    load && !expired ? "load" : !asked ? "held" : load ? "again" : "shown";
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
  const file = await readMailDownload(env, principal, id, index, request.method === "HEAD");
  if (file === null) throw new HttpError(404, "not_found");
  return attachmentResponse(downloadName(file.filename, index), file.size, file.body);
}

/** The policy of the files under `/assets/`, for the workers among them. */
const ASSET_POLICY = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";

/** One PDF attachment of a mail, for PDF.js in its page to draw, under `mail:read`. */
async function mailPdf(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  index: number,
): Promise<Response> {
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
  const url = new URL(request.url);
  // Read on every request: a mail that is no longer readable serves nothing. A mail
  // treated as spam loads an image only from a frame the owner asked to show, whose paths
  // say so (ADR 0019 decision 5); its held frame's policy refuses every other one. Both
  // reads run at once.
  const shown = url.searchParams.has(SHOWN_IMAGE);
  const [read, load] = await Promise.all([
    readMailHtmlKey(env, principal, id),
    shown || mayLoadRemoteImages(env, id),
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
  // Nor is one that R2 has deleted since, unless the owner asked for it.
  const expired = receipt.kind === "expired";
  if (receipt.kind === "failed" || (expired && !shown))
    throw new HttpError(502, "image_unavailable");
  return remoteImageResponse(address, request.method === "HEAD", {
    failed: (outcome) => recordRefusal(env, rawKey, key, address, outcome, expired),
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

type WebEnvironment = Pick<Env, "ASSETS"> &
  MailReadEnvironment &
  MailLiveEnvironment &
  WebPushEnvironment &
  WebWriteEnvironment;
/** What src/http/http.ts hands over: the Worker's environment and who signed in. */
type WebApp = { Bindings: { worker: WebEnvironment; principal: MailPrincipal } } & SignedIn;

/** A page or a server function, run by Start with what it may read and do. */
async function startResponse(c: Context<WebApp>, nonce: string): Promise<Response> {
  const { worker, principal } = c.env;
  const request = c.req.raw;
  const timeZone = requestTimeZone(request);
  const context: WebContext = {
    principal,
    nonce,
    host: new URL(request.url).host,
    mail: webMail(worker, principal, timeZone),
    write: webWrite(worker, principal, timeZone),
    push: webPush(worker, principal, timeZone),
  };
  return start.fetch(request, { context });
}

const newNonce = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));

/** Only what fumi's own pages load as `dest` (`Sec-Fetch-Dest`): a navigation, a script or
 * another site's page cannot send these headers. */
const loadedAs = (dest: "iframe" | "image") =>
  refusedBy((request) =>
    request.headers.get("sec-fetch-dest") !== dest ||
    request.headers.get("sec-fetch-site") !== "same-origin"
      ? { status: 403, code: "cross_site_request" }
      : null,
  );

/**
 * A followed link that did not start on fumi's page (pasted, or back from an Access sign-in
 * on another site) gets the mail's page instead of its attachment, to tap the link there.
 */
const pageForForeignLink: MiddlewareHandler = async (c, next) => {
  if (
    downloadRequestRefusal(c.req.raw)?.status === 403 &&
    c.req.header("sec-fetch-dest") === "document"
  )
    return withHeaders(
      new Response(null, { status: 303, headers: { Location: `/m/${c.req.param("id")}` } }),
      { "Cache-Control": "no-store" },
    );
  await next();
  return undefined;
};

const MAIL = "/api/web/mail/:id{mail_[A-Za-z0-9-]{1,128}}";
/** A part's index, in one spelling only. */
const INDEX = ":index{0|[1-9][0-9]{0,3}}";
const readOnly = allowMethods("GET", "HEAD");
const readScope = requireScope({ all: ["mail:read"] });

/** The web client's requests, in the order of docs/web-client.md#requests. */
export const webApp = createApp<WebApp>();

webApp.use("*", async (c, next) => {
  c.set("principal", c.env.principal);
  await next();
});

webApp.all(SERVER_FUNCTION_PREFIX + REST, refusedBy(scriptCallRefusal), async (c) =>
  withHeaders(await startResponse(c, newNonce()), { "Cache-Control": "no-store" }),
);
webApp.all(`${MAIL}/html`, readOnly, loadedAs("iframe"), readScope, (c) =>
  mailHtml(c.req.raw, c.env.worker, c.var.principal, c.req.param("id")),
);
webApp.all(`${MAIL}/image/:key{[0-9a-f]{32}}`, readOnly, loadedAs("image"), readScope, (c) =>
  mailImage(c.req.raw, c.env.worker, c.var.principal, c.req.param("id"), c.req.param("key")),
);
webApp.all(`${MAIL}/inline/${INDEX}`, readOnly, loadedAs("image"), readScope, (c) =>
  mailInline(
    c.req.raw,
    c.env.worker,
    c.var.principal,
    c.req.param("id"),
    Number(c.req.param("index")),
  ),
);
webApp.all(
  `${MAIL}/attachment/${INDEX}`,
  pageForForeignLink,
  refusedBy(downloadRequestRefusal),
  readScope,
  (c) =>
    mailAttachment(
      c.req.raw,
      c.env.worker,
      c.var.principal,
      c.req.param("id"),
      Number(c.req.param("index")),
    ),
);
webApp.all(`${MAIL}/pdf/${INDEX}`, refusedBy(pdfRequestRefusal), readScope, (c) =>
  mailPdf(c.env.worker, c.var.principal, c.req.param("id"), Number(c.req.param("index"))),
);
// A sender's BIMI logo (ADR 0018), as an image of fumi's own pages.
webApp.all("/api/web/bimi/:file{[0-9a-f]{64}\\.png}", readOnly, loadedAs("image"), readScope, (c) =>
  bimiLogoResponse(
    c.env.worker.MAIL_ARCHIVE,
    c.req.param("file").slice(0, -".png".length),
    c.req.method === "HEAD",
  ),
);
// No other web route exists under /api/ yet.
webApp.all(`/api/${REST}`, (c) => c.notFound());

webApp.all("*", readOnly, async (c) => {
  const file = await c.env.worker.ASSETS.fetch(c.req.raw);
  if (file.status !== 404) {
    const isAsset = c.req.path.startsWith("/assets/");
    return withHeaders(file, {
      // Vite names the files under /assets/ by their content, so they never change. A
      // redirect to one (the assets binding answers an encoded spelling with 307) is
      // not such a file.
      "Cache-Control":
        isAsset && (file.ok || file.status === 304)
          ? "private, max-age=31536000, immutable"
          : "no-cache",
      // A worker started from a file runs under the policy of the file's own response,
      // not the page's: PDF.js's worker, which parses a sender's PDF, may load only
      // fumi's files and compile their WebAssembly. A script or style the page loads
      // ignores this header.
      ...(isAsset && { "Content-Security-Policy": ASSET_POLICY }),
    });
  }

  const nonce = newNonce();
  return withHeaders(await startResponse(c, nonce), {
    "Cache-Control": "no-store",
    "Content-Security-Policy": pagePolicy(nonce),
  });
});
