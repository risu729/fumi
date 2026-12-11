// Remote images in a mail's HTML (ADR 0015): the cleaner points each one at fumi's own
// image route, which fetches it on the Worker, so the sender sees Cloudflare's address
// instead of the owner's and gets no cookie or referrer. Images that are plainly there to
// report that the mail was opened (1 px, hidden, a known open-tracking path) are removed
// instead. docs/web-client.md has the rules.
import { HttpError } from "./auth.ts";
import { fetchLinkFile } from "./link-fetch.ts";
import { checkLinkUrl } from "./link-policy.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";

/** The image route. The mail document's policy allows images from this path only. */
export const MAIL_IMAGE_PATH = "/api/web/image";

/** Limits of one image fetch: smaller than a link download's, as a page waits for it. */
export const MAIL_IMAGE_LIMITS = {
  maxBytes: 4 * 1024 * 1024,
  timeoutMs: 10_000,
  maxRedirects: 5,
} as const;

/**
 * The address to request a remote image through fumi, or null when the image stays
 * out: not `http(s)`, fumi's own host, or refused by the link policy (a private or
 * reserved host, a port, userinfo, an action or login word in the path).
 */
export function proxiedImage(value: string, ownHost: string): string | null {
  let url: URL;
  try {
    // A mail has no base: `//host/x` is read as https, a relative address as nothing.
    const trimmed = value.trim();
    url = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // The link policy would drop a user name quietly; an image has no use for one.
  if (url.username !== "" || url.password !== "") return null;
  if (withoutRootDot(url.host) === withoutRootDot(ownHost)) return null;
  const checked = checkLinkUrl(url);
  if (!checked.ok) return null;
  return `${MAIL_IMAGE_PATH}?url=${encodeURIComponent(checked.url.href)}`;
}
const withoutRootDot = (host: string) => host.toLowerCase().replace(/\.(?=:\d+$|$)/, "");

/** A length of at most 2 px: `0`, `1`, `2px`, `1.5`. */
const tiny = (value: string) => {
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(value.replaceAll(/\s+/g, "").toLowerCase());
  return match !== null && Number(match[1]) <= 2;
};

/** An `img`'s declarations, by property, from its decoded `style`. */
function declarations(style: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon < 0) continue;
    const value = declaration
      .slice(colon + 1)
      .replace(/!\s*important\s*$/i, "")
      .trim()
      .toLowerCase();
    found.set(declaration.slice(0, colon).trim().toLowerCase(), value);
  }
  return found;
}

/**
 * Paths that only open-tracking services use: SendGrid's `/wf/open`, Mailchimp's
 * `/track/open.php` and the like, and files named for what they are (`open.gif`,
 * `pixel.png`, `beacon.gif`).
 */
const TRACKING_PATH =
  /(?:^|\/)(?:wf|track|tracking|trk)\/open(?:[./]|$)|(?:^|\/)(?:open|pixel|beacon)\.(?:gif|png)$/i;

/**
 * True for an image that is plainly there to report that the mail was opened: every
 * size it states is at most 2 px, it is hidden, or its address is an open-tracking path.
 * `attributes` holds the image's decoded attributes by lowercase name.
 */
export function trackingImage(attributes: Map<string, string>, src: string): boolean {
  const style = declarations(attributes.get("style") ?? "");
  if (attributes.has("hidden")) return true;
  if (style.get("display") === "none") return true;
  if (["hidden", "collapse"].includes(style.get("visibility") ?? "")) return true;
  const opacity = style.get("opacity");
  if (opacity !== undefined && /^0*(?:\.0*)?%?$/.test(opacity)) return true;
  for (const most of ["max-width", "max-height"]) {
    const value = style.get(most);
    if (value !== undefined && tiny(value)) return true;
  }
  // The style's size wins over the attribute's, as in a browser.
  const sizes = ["width", "height"]
    .map((side) => style.get(side) ?? attributes.get(side))
    .filter((size) => size !== undefined);
  if (sizes.length > 0 && sizes.every(tiny)) return true;
  try {
    const trimmed = src.trim();
    const url = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
    return TRACKING_PATH.test(url.pathname);
  } catch {
    return false;
  }
}

/**
 * Every `url(…)` in a decoded `style` value pointed at fumi's image route, or `none`
 * when the address stays out. `data:` images stay as they are. The frame's policy
 * refuses whatever this misses (a CSS escape in `url`, `image-set`).
 */
export function proxiedStyle(style: string, ownHost: string): string {
  return style.replaceAll(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'"()\s]*))\s*\)/gi,
    (_match, double?: string, single?: string, bare?: string) => {
      const address = (double ?? single ?? bare ?? "").trim();
      if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]*$/i.test(address))
        return `url("${address.replaceAll(/\s+/g, "")}")`;
      const proxied = proxiedImage(address, ownHost);
      return proxied === null ? "none" : `url("${proxied}")`;
    },
  );
}

/** The image types served, by their first bytes. SVG is not one: it can hold markup. */
function imageType(bytes: Uint8Array): string | null {
  const starts = (...expected: number[]) => expected.every((byte, index) => bytes[index] === byte);
  const ascii = (from: number, text: string) =>
    [...text].every((character, index) => bytes[from + index] === character.charCodeAt(0));
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(4, "ftypavif") || ascii(4, "ftypavis")) return "image/avif";
  return null;
}

export interface MailImageOptions {
  /** Defaults to the global `fetch`. Tests inject a local mock. */
  fetch?: typeof fetch;
}

/**
 * Fetch a remote image for the mail frame (ADR 0015). Only an image request from fumi's
 * own pages is answered, under `mail:read`, for an address that passes the link policy;
 * the answer is the image itself, typed by its first bytes, or an error. URLs can carry
 * a recipient's token, so nothing here logs one.
 */
export async function mailImage(
  request: Request,
  principal: MailPrincipal,
  options: MailImageOptions = {},
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    throw new HttpError(405, "method_not_allowed");
  if (
    request.headers.get("sec-fetch-dest") !== "image" ||
    request.headers.get("sec-fetch-site") !== "same-origin"
  )
    throw new HttpError(403, "cross_site_request");
  if (!hasScope(principal, "mail:read")) throw new HttpError(403, "forbidden");
  const requestUrl = new URL(request.url);
  const address = requestUrl.searchParams.get("url") ?? "";
  // The cleaner writes only addresses that pass; anything else was not written by it.
  if (
    proxiedImage(address, requestUrl.host) !==
    `${MAIL_IMAGE_PATH}?url=${encodeURIComponent(address)}`
  )
    throw new HttpError(400, "invalid_image_url");
  const result = await fetchLinkFile(address, {
    limits: MAIL_IMAGE_LIMITS,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  if (!result.ok) {
    console.warn(JSON.stringify({ event: "web_mail_image_unavailable", outcome: result.outcome }));
    throw new HttpError(502, "image_unavailable");
  }
  const type = imageType(result.bytes);
  if (type === null) {
    console.warn(JSON.stringify({ event: "web_mail_image_unavailable", outcome: "not_an_image" }));
    throw new HttpError(502, "image_unavailable");
  }
  return new Response(request.method === "HEAD" ? null : result.bytes, {
    headers: {
      "Content-Type": type,
      "Content-Length": String(result.bytes.byteLength),
      "Content-Disposition": "attachment",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // Kept on the device for a day: opening the mail again does not ask the sender.
      "Cache-Control": "private, max-age=86400",
    },
  });
}
