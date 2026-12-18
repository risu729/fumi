/**
 * Fetch one file from a link in mail under the hard limits of `link-policy.ts`: remote
 * images in mail (ADR 0016) and BIMI records' certificates, logos and revocation lists
 * (ADR 0018, with its own policy); see docs/link-downloads.md.
 *
 * URLs can carry access tokens. This module never logs, and its errors and
 * outcome codes never contain a URL, header or body.
 */
import { type LinkPolicyResult, checkLinkUrl } from "./link-policy.ts";
import { truncateCodeUnits } from "./utf16.ts";

export const LINK_FETCH_LIMITS = {
  /** Response body cap. Equal to the decoded MIME part cap for attachments. */
  maxBytes: 4 * 1024 * 1024,
  /** Deadline for the whole redirect chain, including reading the body. */
  timeoutMs: 30_000,
  /** Redirects followed after the first request. */
  maxRedirects: 5,
} as const;

export type LinkFetchLimits = { -readonly [Key in keyof typeof LINK_FETCH_LIMITS]: number };

export type LinkFetchOutcome =
  | "pending_login"
  | "pending_html"
  | "blocked_action_url"
  | "blocked_destination"
  | "too_large"
  | "timeout"
  | "redirect_limit"
  | "network_error"
  | `http_${number}`;

export interface LinkFileProvenance {
  /** The URL that returned the file, after redirects, without userinfo or fragment. */
  finalUrl: string;
  /** Number of redirects followed. */
  redirects: number;
  /** When the final response headers arrived, ISO 8601 in UTC. */
  fetchedAt: string;
  status: number;
  size: number;
  /** Media type essence from `Content-Type`, or null when absent or malformed. */
  mimeType: string | null;
  sha256: string;
  /** The file name `Content-Disposition` gives (`filename*` first), without any path,
   * control character or over-long tail; null when it gives none. Untrusted text. */
  filename: string | null;
}

/** Longest file name kept from `Content-Disposition`, in UTF-16 code units. */
const FILENAME_LENGTH = 255;

/** The file name of a `Content-Disposition` header: RFC 6266 `filename*` (RFC 8187
 * UTF-8 or ISO-8859-1), else `filename`, reduced to its last path segment. */
export function dispositionFilename(header: string | null): string | null {
  if (!header) return null;
  let name: string | null = null;
  const extended = /(?:^|;)\s*filename\*\s*=\s*([^']*)'[^']*'([^;]*)/iu.exec(header);
  if (extended) {
    const charset = extended[1]!.trim().toLowerCase();
    const value = extended[2]!.trim();
    try {
      if (charset === "utf-8") name = decodeURIComponent(value);
      else if (charset === "iso-8859-1")
        name = value.replace(/%([0-9a-f]{2})/giu, (_, code: string) =>
          String.fromCharCode(Number.parseInt(code, 16)),
        );
    } catch {
      name = null;
    }
  }
  if (name === null) {
    const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/iu.exec(header);
    if (plain) name = (plain[1]?.replace(/\\(.)/gu, "$1") ?? plain[2] ?? "").trim();
  }
  return name === null ? null : safeFilename(name);
}

/**
 * The last path segment of a name, without control characters, at most 255 characters;
 * null when nothing usable is left.
 */
export function safeFilename(name: string): string | null {
  // oxlint-disable-next-line no-control-regex -- Control characters are what is removed.
  const segment = (name.split(/[\\/]/u).at(-1) ?? "").replace(/[\u0000-\u001f\u007f]/gu, "");
  const trimmed = truncateCodeUnits(segment.trim(), FILENAME_LENGTH);
  return trimmed === "" || trimmed === "." || trimmed === ".." ? null : trimmed;
}

export type LinkFetchResult =
  | { ok: true; bytes: Uint8Array; provenance: LinkFileProvenance }
  | { ok: false; outcome: LinkFetchOutcome };

export interface LinkFetchOptions {
  /** Defaults to the global `fetch`. Tests inject a local mock. */
  fetch?: typeof fetch;
  now?: () => number;
  limits?: Partial<LinkFetchLimits>;
  /** `Accept` sent with every request of the chain; none by default. */
  accept?: string;
  /** `User-Agent` sent with every request of the chain; none by default. */
  userAgent?: string;
  /** The policy of the first URL and each redirect; {@link checkLinkUrl} by default. */
  check?: (url: string | URL) => LinkPolicyResult;
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const pageTypes = new Set(["text/html", "application/xhtml+xml"]);
const mediaTypePattern = /^[!#$%&'*+.^_`|~0-9a-z-]{1,127}\/[!#$%&'*+.^_`|~0-9a-z-]{1,127}$/u;

class Timeout extends Error {}

/** Lowercased `type/subtype` of a Content-Type value, or null. */
export function mediaTypeEssence(value: string | null): string | null {
  if (value === null) return null;
  const essence = (value.split(";", 1)[0] ?? "").trim().toLowerCase();
  return mediaTypePattern.test(essence) ? essence : null;
}

// The HTML patterns of WHATWG MIME Sniffing ("identifying a resource with an
// unknown MIME type"), relaxed to accept any whitespace in the doctype and after
// a tag name, `/` after a tag name, and `<!--` followed by anything. The `i` flag
// without `u` folds ASCII letters only, as the spec's byte masks do: with `u`,
// U+017F (long s) would also match `s`.
const htmlStart =
  /^(?:<!--|<!doctype\s+html(?:[\s>]|$)|<(?:html|head|body|script|iframe|style|title|table|font|div|h1|a|b|br|p)[\s/>])/i;

/** True when the first bytes look like an HTML document whatever its declared type.
 * NUL characters and leading replacement characters are removed first, so UTF-16
 * HTML, with or without a byte order mark, is recognized too. */
function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false })
    .decode(bytes.subarray(0, 512))
    .replaceAll("\u0000", "")
    .replace(/^[\s\ufeff\ufffd]+/u, "")
    .slice(0, 64);
  return htmlStart.test(head);
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Cancel a body without waiting for it: a cancellation that never settles must not
 * outlive the deadline. */
async function discard(response: Response): Promise<void> {
  await Promise.race([response.body?.cancel().catch(() => undefined), Promise.resolve()]);
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(new Timeout());
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

/**
 * Read at most `maxBytes`, stopping at the deadline. Null means the cap was exceeded.
 * The bytes go into one buffer sized from `expected` (the declared length, which a
 * compressed response can exceed) and doubled when needed, so a large body is not held
 * twice while its chunks are joined.
 */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  deadline: Promise<never>,
  expected: number,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  let buffer = new Uint8Array(Math.min(maxBytes, expected > 0 ? expected : 64 * 1024));
  let size = 0;
  try {
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- One bounded stream, read in order.
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk.done) break;
      const end = size + chunk.value.byteLength;
      if (end > maxBytes) return null;
      if (end > buffer.byteLength) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(end, buffer.byteLength * 2)));
        grown.set(buffer.subarray(0, size));
        buffer = grown;
      }
      buffer.set(chunk.value, size);
      size = end;
    }
  } finally {
    await Promise.race([reader.cancel().catch(() => undefined), Promise.resolve()]);
    reader.releaseLock();
  }
  return buffer.subarray(0, size);
}

async function follow(
  start: string,
  send: typeof fetch,
  now: () => number,
  limits: LinkFetchLimits,
  signal: AbortSignal,
  deadline: Promise<never>,
  options: LinkFetchOptions,
): Promise<LinkFetchResult> {
  const check = options.check ?? checkLinkUrl;
  let checked = check(start);
  for (let redirects = 0; ; redirects++) {
    if (!checked.ok) return { ok: false, outcome: checked.outcome };
    const url = checked.url;
    // GET with no body, cookies or credentials. `redirect: "manual"` returns a 3xx
    // without contacting its Location; workerd rejects `redirect: "error"`.
    const headers = new Headers();
    if (options.accept !== undefined) headers.set("Accept", options.accept);
    if (options.userAgent !== undefined) headers.set("User-Agent", options.userAgent);
    // oxlint-disable-next-line no-await-in-loop -- Each hop depends on the previous response.
    const response = await Promise.race([
      send(url.href, { method: "GET", headers, redirect: "manual", signal }),
      deadline,
    ]);
    if (redirectStatuses.has(response.status) && response.headers.has("Location")) {
      const location = response.headers.get("Location") ?? "";
      // oxlint-disable-next-line no-await-in-loop -- Release the hop before the next one.
      await discard(response);
      if (redirects >= limits.maxRedirects) return { ok: false, outcome: "redirect_limit" };
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        return { ok: false, outcome: "blocked_destination" };
      }
      checked = check(next);
      continue;
    }
    if (response.status === 401 || response.headers.has("WWW-Authenticate")) {
      // oxlint-disable-next-line no-await-in-loop -- Terminal response.
      await discard(response);
      return { ok: false, outcome: "pending_login" };
    }
    if (response.status !== 200) {
      // oxlint-disable-next-line no-await-in-loop -- Terminal response.
      await discard(response);
      return { ok: false, outcome: `http_${response.status}` };
    }
    const fetchedAt = new Date(now()).toISOString();
    const mimeType = mediaTypeEssence(response.headers.get("Content-Type"));
    if (mimeType !== null && pageTypes.has(mimeType)) {
      // oxlint-disable-next-line no-await-in-loop -- Terminal response.
      await discard(response);
      return { ok: false, outcome: "pending_html" };
    }
    const declared = Number(response.headers.get("Content-Length") ?? Number.NaN);
    if (Number.isFinite(declared) && declared > limits.maxBytes) {
      // oxlint-disable-next-line no-await-in-loop -- Terminal response.
      await discard(response);
      return { ok: false, outcome: "too_large" };
    }
    const bytes = response.body
      ? // oxlint-disable-next-line no-await-in-loop -- Terminal response.
        await readCapped(
          response.body,
          limits.maxBytes,
          deadline,
          Number.isFinite(declared) ? declared : 0,
        )
      : new Uint8Array(0);
    if (bytes === null) return { ok: false, outcome: "too_large" };
    if (looksLikeHtml(bytes)) return { ok: false, outcome: "pending_html" };
    // oxlint-disable-next-line no-await-in-loop -- Terminal response.
    const digest = hex(await crypto.subtle.digest("SHA-256", bytes));
    return {
      ok: true,
      bytes,
      provenance: {
        finalUrl: url.href,
        redirects,
        fetchedAt,
        status: response.status,
        size: bytes.byteLength,
        mimeType,
        sha256: digest,
        filename: dispositionFilename(response.headers.get("Content-Disposition")),
      },
    };
  }
}

/**
 * Fetch `url` once under the link policy and return the file with its provenance,
 * or a fixed outcome code. Every redirect `Location` is checked with the same policy
 * before it is requested, so a refused hop is never contacted. Only a 200 response
 * that is not an HTML page is a file. A 401 or a `WWW-Authenticate` challenge is
 * `pending_login`; a redirect to a login path is `pending_login` from the policy.
 */
export async function fetchLinkFile(
  url: string,
  options: LinkFetchOptions = {},
): Promise<LinkFetchResult> {
  const limits: LinkFetchLimits = { ...LINK_FETCH_LIMITS, ...options.limits };
  const signal = AbortSignal.timeout(limits.timeoutMs);
  const deadline = aborted(signal);
  // A rejection that nobody awaits must not surface as an unhandled rejection.
  deadline.catch(() => undefined);
  try {
    return await follow(
      url,
      options.fetch ?? fetch,
      options.now ?? Date.now,
      limits,
      signal,
      deadline,
      options,
    );
  } catch (error) {
    if (error instanceof Timeout || signal.aborted) return { ok: false, outcome: "timeout" };
    // The cause can contain the URL, so it is not kept.
    return { ok: false, outcome: "network_error" };
  }
}
