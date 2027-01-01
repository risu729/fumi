// Remote images in a mail's HTML (ADR 0016): the cleaner points each one at fumi's own
// route for that mail, `/api/web/mail/<id>/image/<key>`, whose key names the image's
// address without spelling it. The Worker finds the address in the cleaned mail
// (`mail-image-map.ts`) and fetches it, so the sender sees Cloudflare instead of the
// owner's browser, and no address reaches a request log or another mail. Images plainly
// there to report that the mail was opened (1 px, hidden, a known open-tracking path) are
// removed instead. The owner's browser asks a sender itself only for an image whose sender
// refused fumi and that does not look like tracking (`directImage`).
// docs/web-client.md has the rules.
import { HttpError } from "../shared/auth.ts";
import { fetchLinkFile } from "../extraction/link-fetch.ts";
import { ACTION_STEMS, checkImageUrl, LOGIN_STEMS } from "../extraction/link-policy.ts";

/** Limits of one image fetch: smaller than a link download's, as a page waits for it. */
export const MAIL_IMAGE_LIMITS = {
  maxBytes: 4 * 1024 * 1024,
  timeoutMs: 10_000,
  maxRedirects: 5,
  /** Remote addresses served for one mail; each one is a fetch from its sender. */
  perMail: 100,
} as const;

/**
 * Sent with every image fetch: some hosts answer 403 to a request without one (seen
 * 2026-12-24), as a Worker's `fetch` sends none by itself. It names fumi, never a browser.
 */
export const MAIL_IMAGE_USER_AGENT = "fumi-image/1 (+https://github.com/risu729/fumi)";

/** `/api/web/mail/mail_<id>/image/<key>`: one remote image of one mail. */
export const MAIL_IMAGE_ROUTE =
  /^\/api\/web\/mail\/(mail_[A-Za-z0-9-]{1,128})\/image\/([0-9a-f]{32})$/;

/** Where a mail's remote images are served; the mail document's policy allows only it. */
export const mailImagePrefix = (id: string) => `/api/web/mail/${id}/image/`;

/** `/api/web/mail/mail_<id>/inline/<part>`: an image part of one mail (`cid:`). */
export const MAIL_INLINE_ROUTE =
  /^\/api\/web\/mail\/(mail_[A-Za-z0-9-]{1,128})\/inline\/(0|[1-9]\d{0,3})$/;

/** Where a mail's image parts are served (ADR 0013). */
export const mailInlinePrefix = (id: string) => `/api/web/mail/${id}/inline/`;

/**
 * The part index a `cid:` address names in `inline` (image parts by Content-ID without
 * angle brackets), or null. A `cid:` URL is percent-encoded (RFC 2392), but mail also
 * writes it as the Content-ID is, or with its angle brackets: each spelling is tried as
 * written, then ignoring case.
 */
export function inlinePart(value: string, inline: ReadonlyMap<string, number>): number | null {
  const match = /^cid:(.+)$/is.exec(value.trim());
  if (!match) return null;
  const raw = match[1]!;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Only as written: a `%` that starts no escape.
  }
  const spellings = [decoded, raw].flatMap((spelling) => [
    spelling,
    spelling.replace(/^<(.*)>$/s, "$1"),
  ]);
  for (const spelling of spellings) {
    const exact = inline.get(spelling);
    if (exact !== undefined) return exact;
  }
  for (const spelling of spellings) {
    const lower = spelling.toLowerCase();
    for (const [candidate, index] of inline) if (candidate.toLowerCase() === lower) return index;
  }
  return null;
}

const withoutRootDot = (host: string) => host.toLowerCase().replace(/\.(?=:\d+$|$)/, "");

/**
 * The address of a remote image fumi may fetch, or null: not `http(s)`, fumi's own host,
 * a user name, or refused by the image policy (a private or reserved host, fumi's zone,
 * a port).
 */
export function remoteImage(value: string, ownHost: string): string | null {
  let url: URL;
  try {
    // A mail has no base: `//host/x` is read as https, a relative address as nothing.
    const trimmed = value.trim();
    url = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (withoutRootDot(url.host) === withoutRootDot(ownHost)) return null;
  const checked = checkImageUrl(url);
  return checked.ok ? checked.url.href : null;
}

/**
 * Image addresses one frame may load from their senders, and the longest one: each is
 * named in the frame's policy, a response header.
 */
export const DIRECT_IMAGES = { perFrame: 40, characters: 200 } as const;

/**
 * One word of a shared file's address: letters, a number of at most 8 digits (a date), or
 * a short mix (`v2`, `mail2024`). A longer mix or number may name one recipient.
 */
const PLAIN_WORD = /^(?:[a-z]{1,24}|\d{1,8}|(?=\d*[a-z])[a-z0-9]{1,10})$/i;
/** An action or login word, read word by word: `logo-new.png` holds none. */
const ACTING_WORD = new RegExp([...ACTION_STEMS, ...LOGIN_STEMS].join("|"), "i");

/**
 * True for the address of an image the owner's browser may ask its sender for, when the
 * sender refused fumi (ADR 0016, amendment of 2026-12-24): one that does not look made for
 * one recipient. `https`, no query, only plain words in the host and path, no
 * open-tracking path and, as the browser may send the site's cookies, no action or login
 * word in the path. The path ends in a file's name: a policy source that ends in `/`
 * allows everything under it. The characters are safe as they are in an attribute, in CSS
 * and in the frame's policy.
 */
export function directImage(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  const words = url.pathname.split(/[/._~-]+/).filter((word) => word !== "");
  return (
    url.protocol === "https:" &&
    address.length <= DIRECT_IMAGES.characters &&
    address === `${url.origin}${url.pathname}` &&
    /^[\w\-.~/]*[\w\-.~]$/.test(url.pathname) &&
    [...url.hostname.split(/[.-]+/), ...words].every((word) => PLAIN_WORD.test(word)) &&
    !words.some((word) => ACTING_WORD.test(word)) &&
    !trackingAddress(address) &&
    checkImageUrl(url).ok
  );
}

/** The key of an address: the first 128 bits of its SHA-256, in hex. */
export async function imageKey(address: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
  return Array.from(new Uint8Array(digest).subarray(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** A length of at most 2 px: `0`, `1`, `2px`, `1.5`. */
const tiny = (value: string) => {
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(value.replaceAll(/\s+/g, "").toLowerCase());
  return match !== null && Number(match[1]) <= 2;
};
/** A length of nothing, whatever its unit: `0`, `0px`, `0em`, `0%`. */
const zero = (value: string) =>
  /^[-+]?(?:0+(?:\.0*)?|\.0+)(?:e[-+]?\d+)?(?:[a-z]+|%)?$/.test(
    value.replaceAll(/\s+/g, "").toLowerCase(),
  );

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
  /(?:^|\/)(?:wf|track|tracking|trk)\/open(?:[./]|$)|(?:^|\/)(?:open\.gif|(?:pixel|beacon)\.(?:gif|png))$/i;

/**
 * True for an image that is plainly there to report that the mail was opened: every
 * size it states is at most 2 px, it is hidden, or its address is an open-tracking path.
 * `attributes` holds the image's decoded attributes by lowercase name. An image with a
 * `class` or `id` is not taken as hidden by its inline style: the mail's style sheet may
 * show it, as mails do with images meant for phones only.
 */
export function trackingImage(attributes: Map<string, string>, src: string): boolean {
  const style = declarations(attributes.get("style") ?? "");
  if (attributes.has("hidden")) return true;
  const named = ["class", "id"].some((name) => (attributes.get(name) ?? "").trim() !== "");
  if (!named) {
    if (style.get("display") === "none") return true;
    if (["hidden", "collapse"].includes(style.get("visibility") ?? "")) return true;
    // `0`, `0.0`, `0%`, `-1`, `0e1`: nothing a browser draws.
    const opacity = style.get("opacity") ?? "";
    if (
      /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?$/.test(opacity) &&
      Number.parseFloat(opacity) <= 0
    )
      return true;
    for (const most of ["max-width", "max-height"]) {
      const value = style.get(most);
      if (value !== undefined && tiny(value)) return true;
    }
  }
  // The style's size wins over the attribute's, as in a browser; an image with a class
  // or ID is sized by its attributes only, since the style sheet may override the rest.
  const sizes = ["width", "height"]
    .map((side) => (named ? undefined : style.get(side)) ?? attributes.get(side))
    .filter((size) => size !== undefined);
  if (sizes.length > 0 && sizes.every(tiny)) return true;
  // A side of nothing hides the image whatever the other is, unless a style sheet may
  // size it by its class or ID.
  if (!named && sizes.some(zero)) return true;
  return trackingAddress(src);
}

/** True for an address whose path is an open-tracking one (`/wf/open`, `pixel.gif`…). */
export function trackingAddress(address: string): boolean {
  try {
    const trimmed = address.trim();
    const url = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
    return TRACKING_PATH.test(url.pathname);
  } catch {
    return false;
  }
}

/** PNG, JPEG, GIF or WebP written into the mail itself. */
export const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]*$/i;

/**
 * A decoded `style` value with every `url(…)` given by `image`, or `none` when it gives
 * null. `data:` images stay as they are. The frame's policy refuses whatever this misses
 * (a CSS escape in `url`, `image-set`).
 */
export async function imagesInStyle(
  style: string,
  image: (address: string) => Promise<string | null>,
): Promise<string> {
  const pattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'"()\s]*))\s*\)/gi;
  const replaced = await Promise.all(
    [...style.matchAll(pattern)].map(async ([, double, single, bare]) => {
      const address = (double ?? single ?? bare ?? "").trim();
      if (DATA_IMAGE.test(address)) return `url("${address.replaceAll(/\s+/g, "")}")`;
      const path = await image(address);
      return path === null ? "none" : `url("${path}")`;
    }),
  );
  let index = 0;
  return style.replaceAll(pattern, () => replaced[index++] ?? "none");
}

/** The image types served, by their first bytes. SVG is not one: it can hold markup. */
export function imageType(bytes: Uint8Array): string | null {
  const starts = (...expected: number[]) => expected.every((byte, index) => bytes[index] === byte);
  const ascii = (from: number, text: string) =>
    [...text].every((character, index) => bytes[from + index] === character.charCodeAt(0));
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  // AVIF: an `ftyp` box naming `avif` or `avis` as its major or a compatible brand.
  if (ascii(4, "ftyp")) {
    const size = Math.min(new DataView(bytes.buffer, bytes.byteOffset).getUint32(0), 64);
    for (let at = 8; at + 4 <= size; at += 4)
      if (ascii(at, "avif") || ascii(at, "avis")) return "image/avif";
  }
  return null;
}

/** Headers of an image served to the mail frame. */
function imageHeaders(type: string, size: number, cache: string): Record<string, string> {
  return {
    "Content-Type": type,
    "Content-Length": String(size),
    "Content-Disposition": "attachment",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": cache,
  };
}

const INLINE_SERVED = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/**
 * An image part of the mail (ADR 0013), served only when its first bytes are PNG, JPEG,
 * GIF or WebP, typed by them (mail often names a JPEG `image/png`); 404 otherwise. Mail
 * content is not cached.
 */
export function inlineImageResponse(bytes: Uint8Array, head: boolean): Response {
  const type = imageType(bytes);
  if (type === null || !INLINE_SERVED.has(type)) throw new HttpError(404, "not_found");
  return new Response(head ? null : bytes, {
    headers: imageHeaders(type, bytes.byteLength, "no-store"),
  });
}

export interface MailImageOptions {
  /** Defaults to the global `fetch`. Tests inject a local mock. */
  fetch?: typeof fetch;
  /** Told the outcome code of a fetch that gave no image, before the 502. */
  failed?: (outcome: string) => Promise<void>;
}

export type RemoteImage =
  | { ok: true; bytes: Uint8Array; type: string }
  | { ok: false; outcome: string };

/**
 * One remote image fetched by its address (ADR 0016), typed by its first bytes, or the
 * fixed outcome code of why not. Addresses can carry a recipient's token, so nothing here
 * logs one.
 */
export async function fetchRemoteImage(
  address: string,
  options: MailImageOptions = {},
): Promise<RemoteImage> {
  const result = await fetchLinkFile(address, {
    limits: MAIL_IMAGE_LIMITS,
    accept: "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9",
    userAgent: MAIL_IMAGE_USER_AGENT,
    check: checkImageUrl,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  if (!result.ok) return { ok: false, outcome: result.outcome };
  const type = imageType(result.bytes);
  return type === null
    ? { ok: false, outcome: "not_an_image" }
    : { ok: true, bytes: result.bytes, type };
}

/** An image served to the frame, kept on the device for a day: a reopening asks no one. */
function remoteImageServed(bytes: Uint8Array, type: string, head: boolean): Response {
  return new Response(head ? null : bytes, {
    headers: imageHeaders(type, bytes.byteLength, "private, max-age=86400"),
  });
}

/**
 * One of a mail's remote images, fetched by its address (ADR 0016), which the caller
 * found by cleaning the mail: the image itself, typed by its first bytes, or a 502.
 */
export async function remoteImageResponse(
  address: string,
  head: boolean,
  options: MailImageOptions = {},
): Promise<Response> {
  const image = await fetchRemoteImage(address, options);
  if (!image.ok) {
    console.warn(JSON.stringify({ event: "web_mail_image_unavailable", outcome: image.outcome }));
    await options.failed?.(image.outcome);
    throw new HttpError(502, "image_unavailable");
  }
  return remoteImageServed(image.bytes, image.type, head);
}

/**
 * An image fetched at receipt (ADR 0019), typed again by its first bytes as it is served;
 * null when the stored bytes are not one of the served types.
 */
export function storedImageResponse(bytes: Uint8Array, head: boolean): Response | null {
  const type = imageType(bytes);
  return type === null ? null : remoteImageServed(bytes, type, head);
}
