/**
 * The authenticated sender domain of a live mail, from Cloudflare's verdict at receipt
 * ([ADR 0014](../../docs/adr/0014-offer-sign-in-codes-and-links-to-pateat.md) amendment of
 * 2026-12-12, [sender authentication](../../docs/dkim.md)). fumi no longer verifies DKIM
 * signatures itself: Cloudflare's MX checked DKIM, SPF, DMARC and ARC, and its
 * `Authentication-Results` field (read by position, `mail-auth.ts`) says so.
 *
 * `domain` is the From domain when all of these hold, else `null`:
 *
 * - the header (at most 256 KiB) has exactly one `From` field with exactly one mailbox,
 *   whose domain is a host name (converted to punycode);
 * - Cloudflare's field holds exactly one `dmarc` result, whose `header.from` is that
 *   domain (a second `dmarc` result means text that is not Cloudflare's);
 * - it is `pass`, and the same field shows why: a `dkim=pass` before the `dmarc` result
 *   whose domain (`header.d`, or that of `header.i`) is the From domain, a parent or a
 *   child of it; or an `spf=pass` whose `smtp.mailfrom` domain is; or, for mail Gmail
 *   forwarded, exactly one `arc=pass` and the ARC set just below Cloudflare's sealed by
 *   `google.com` (the owner trusts Google's ARC, 2026-12-12 04:19 UTC);
 * - or it is `none` (the domain has no DMARC record), with a `dkim=pass` before it whose
 *   domain is the From domain or a parent of it, in a field that does not end
 *   Cloudflare's run of fields.
 *
 * `signed` is true when a sign-in link of the mail may be trusted too: `domain` holds by
 * an aligned `dkim=pass`, Cloudflare's field does not end its run of fields (where the
 * sender's folded text could join it), the header has a `To` field, every
 * `DKIM-Signature` has readable tags and `d=`, at least one aligned with the From domain
 * has a domain Cloudflare reported as passing, and every one aligned with the From
 * domain (passing or not) signs `from` and `to` in `h=`, lists each name in `h=` at least as many
 * times as the header has fields of that name (so no unsigned `To`, `Subject` or
 * `Content-Type` can sit above a signed one), has at most 100 names, does not list
 * `dkim-signature`, and has no `l=` (the whole body is signed). Cloudflare checked the
 * signatures; fumi reads only their tags (the owner's choice, 2026-12-12 04:44 UTC).
 *
 * Mail and the verdict's text are untrusted input: every malformed value gives `null` /
 * `false`, never an error. A read of the original that fails throws.
 */

import * as v from "valibot";
import { ARCHIVE_LIMITS } from "../catalog/limits.ts";
import { cloudflareSenderResults } from "./mail-auth.ts";
import type { MailAuthResult } from "./mail-auth.ts";

/** One DNS TXT lookup: each entry of `txt` is one record, its strings joined. */
export interface TxtAnswer {
  txt: string[];
  /** Seconds the answer may be cached. */
  ttl: number;
}

/** `null` when the name has no TXT record. Throws when the lookup itself failed. */
export type ResolveTxt = (name: string) => Promise<TxtAnswer | null>;

export const DKIM_LIMITS = {
  /** The header block must end within this many bytes.
   * From: four times what other readers of it take (`ARCHIVE_LIMITS.headerBytes`), because a
   * signature can only be checked over the whole. */
  headerBytes: 4 * ARCHIVE_LIMITS.headerBytes,
  /** Most names in a signature's `h=`.
   * Choice: senders sign some 10 to 20, each once more than it occurs. */
  signedHeaders: 100,
  /** Input is read in pieces of at most this size.
   * Choice: a piece is hashed in some tens of microseconds and then let go. */
  pieceBytes: 64 * 1024,
} as const;

const CR = 0x0d;
const LF = 0x0a;

export interface HeaderField {
  /** Lowercase field name. */
  name: string;
  /** The field as written, folding kept, without its final CRLF (byte string). */
  raw: string;
}

/** The sender signals of a live mail for routing (ADR 0021 decision 1). */
export interface SenderSignals extends SenderAuthentication {
  /** The result word of Cloudflare's single `dmarc` result, lowercase; `""` for none. */
  dmarc: string;
  /** Cloudflare's `X-CF-SpamH-Score`, or null. */
  spamScore: number | null;
}

export interface SenderAuthentication {
  /** The From domain, lowercase punycode, or `null`. */
  domain: string | null;
  /** Whether a sign-in link may be trusted as well (see the module comment). */
  signed: boolean;
}

const UNAUTHENTICATED: SenderAuthentication = { domain: null, signed: false };

/**
 * The sender authentication of `raw` (see the module comment). Only the header is read;
 * a stream is cancelled after it. Throws when reading the stream fails, so that a caller
 * can try again instead of storing "not authenticated".
 */
export async function senderAuthentication(
  raw: Uint8Array | ReadableStream<Uint8Array>,
): Promise<SenderAuthentication> {
  let source: ByteSource;
  try {
    source = new ByteSource(raw);
  } catch {
    // A locked stream.
    return UNAUTHENTICATED;
  }
  try {
    const head = await source.readHeader();
    return head ? headerAuthentication(head.header) : UNAUTHENTICATED;
  } finally {
    source.cancel();
  }
}

/**
 * {@link senderAuthentication} plus the DMARC result and spam score Cloudflare recorded,
 * read from the same field by position. Throws as it does.
 */
export async function senderSignals(
  raw: Uint8Array | ReadableStream<Uint8Array>,
): Promise<SenderSignals> {
  let source: ByteSource;
  try {
    source = new ByteSource(raw);
  } catch {
    return { ...UNAUTHENTICATED, dmarc: "", spamScore: null };
  }
  try {
    const head = await source.readHeader();
    return head ? headerSignals(head.header) : { ...UNAUTHENTICATED, dmarc: "", spamScore: null };
  } finally {
    source.cancel();
  }
}

/** Exported for its test: {@link senderSignals} on a header block. */
export function headerSignals(header: string): SenderSignals {
  const authentication = headerAuthentication(header);
  if (/\r(?!\n)|\0/.test(header)) return { ...authentication, dmarc: "", spamScore: null };
  const verdict = cloudflareSenderResults(header, true);
  const dmarcs = verdict?.results.filter((result) => result.method === "dmarc") ?? [];
  return {
    ...authentication,
    // A second `dmarc` result is text that is not Cloudflare's: none is read. A field that
    // ends Cloudflare's run may carry a sender's folded text, so its result is read only when
    // it authenticates the From domain, which it then does as `pass`. So a sender can make it
    // empty, and `pass` only where `domain` holds too.
    dmarc:
      dmarcs.length === 1 && (!verdict!.last || authentication.domain !== null)
        ? dmarcs[0]!.result
        : "",
    spamScore: verdict?.spamScore ?? null,
  };
}

/** Exported for its test: the check on a header block (CRLF line ends, byte string). */
export function headerAuthentication(header: string): SenderAuthentication {
  // A bare CR or a NUL: a receiver that reads either as a line end could see fields
  // fumi does not (a hidden signature, `From` or `To`).
  if (/\r(?!\n)|\0/.test(header)) return UNAUTHENTICATED;
  const fields = parseHeaderFields(header);
  if (!fields) return UNAUTHENTICATED;
  const fromFields = fields.filter((field) => field.name === "from");
  if (fromFields.length !== 1 || !fromFields[0]) return UNAUTHENTICATED;
  const fromDomain = singleMailboxDomain(fromFields[0].raw);
  if (!fromDomain) return UNAUTHENTICATED;

  const verdict = cloudflareSenderResults(header, true);
  if (!verdict) return UNAUTHENTICATED;
  const { results } = verdict;
  const dmarcs = results.filter((result) => result.method === "dmarc");
  const [dmarc] = dmarcs;
  if (
    dmarcs.length !== 1 ||
    !dmarc ||
    (dmarc.result !== "pass" && dmarc.result !== "none") ||
    dmarc.properties["header.from"] !== fromDomain
  )
    return UNAUTHENTICATED;
  // Cloudflare writes its DKIM results before DMARC, and SPF and ARC after it.
  const at = results.indexOf(dmarc);
  const passingDkim = new Set<string>();
  for (const result of results.slice(0, at)) {
    const domain = result.method === "dkim" && result.result === "pass" && dkimDomain(result);
    if (domain && aligned(fromDomain, domain)) passingDkim.add(domain);
  }
  if (dmarc.result === "none") {
    // No DMARC record: only a signature by the From domain or a parent of it counts,
    // and only in a field that does not end Cloudflare's run (text folded onto it could
    // not then add a DKIM result, but it is not trusted either).
    const own = [...passingDkim].filter(
      (domain) => domain === fromDomain || fromDomain.endsWith(`.${domain}`),
    );
    if (own.length === 0 || verdict.last) return UNAUTHENTICATED;
    const signedNone =
      fields.some((field) => field.name === "to") &&
      strictSignatures(fields, fromDomain, new Set(own));
    return { domain: fromDomain, signed: signedNone };
  }
  const spf = results
    .slice(at + 1)
    .some(
      (result) =>
        result.method === "spf" &&
        result.result === "pass" &&
        aligned(fromDomain, result.properties["smtp.mailfrom"] ?? ""),
    );
  const arcs = results.filter((result) => result.method === "arc");
  const googleArc = arcs.length === 1 && arcs[0]?.result === "pass" && sealedByGoogle(fields);
  if (passingDkim.size === 0 && !spf && !googleArc) return UNAUTHENTICATED;

  const signed =
    passingDkim.size > 0 &&
    !verdict.last &&
    fields.some((field) => field.name === "to") &&
    strictSignatures(fields, fromDomain, passingDkim);
  return { domain: fromDomain, signed };
}

function dkimDomain(result: MailAuthResult): string | null {
  return result.properties["header.d"] ?? result.properties["header.i"] ?? null;
}

/** The same domain, a parent or a child of it: DMARC's relaxed alignment without the
 * public suffix list (a sibling such as `a.example.com` for `b.example.com` is not). */
function aligned(fromDomain: string, domain: string) {
  return (
    domain.includes(".") &&
    (fromDomain === domain ||
      fromDomain.endsWith(`.${domain}`) ||
      domain.endsWith(`.${fromDomain}`))
  );
}

/**
 * Whether the ARC set just below Cloudflare's was sealed by Google: the top `ARC-Seal`
 * is Cloudflare's own (instance `i=N`), and exactly one `ARC-Seal` of instance `N-1`
 * names `d=google.com`. Cloudflare's `arc=pass` says the seals it received verify.
 */
function sealedByGoogle(fields: HeaderField[]) {
  const seals = fields
    .filter((field) => field.name === "arc-seal")
    .map((field) => parseTags(field.raw.slice(field.raw.indexOf(":") + 1)));
  const top = seals[0];
  const instance = Number(top?.get("i"));
  if (!top || top.get("d")?.toLowerCase() !== "cloudflare-email.net" || !(instance >= 2))
    return false;
  const below = seals.filter((tags) => tags && tags.get("i") === String(instance - 1));
  return below.length === 1 && below[0]?.get("d")?.toLowerCase() === "google.com";
}

/** Every aligned signature of a passing domain signs the fields a link reader relies on. */
function strictSignatures(fields: HeaderField[], fromDomain: string, passing: Set<string>) {
  const counts = new Map<string, number>();
  for (const field of fields) counts.set(field.name, (counts.get(field.name) ?? 0) + 1);
  let checked = 0;
  for (const field of fields) {
    if (field.name !== "dkim-signature") continue;
    // A signature fumi cannot read fails closed: it could be the passing one.
    const tags = parseTags(field.raw.slice(field.raw.indexOf(":") + 1));
    const domain = tags && asciiDomain(tags.get("d") ?? "");
    if (!tags || !domain) return false;
    // Every aligned signature is checked, passing or not, so that a forged one cannot
    // stand in for the genuine one Cloudflare reported.
    if (!aligned(fromDomain, domain)) continue;
    if (passing.has(domain)) checked++;
    if (tags.has("l")) return false;
    const signedHeaders = (tags.get("h") ?? "").split(":").map((name) => name.replace(FWS, ""));
    if (signedHeaders.length > DKIM_LIMITS.signedHeaders) return false;
    if (signedHeaders.some((name) => !FIELD_NAME.test(name))) return false;
    const lower = signedHeaders.map((name) => name.toLowerCase());
    if (!lower.includes("from") || !lower.includes("to") || lower.includes("dkim-signature"))
      return false;
    // Every field of a signed name must be signed: DKIM signs the bottom copies, while a
    // MIME parser may read the top one (an unsigned `To` or `Content-Type` added above).
    const listed = new Map<string, number>();
    for (const name of lower) listed.set(name, (listed.get(name) ?? 0) + 1);
    for (const [name, times] of listed) if ((counts.get(name) ?? 0) > times) return false;
  }
  return checked > 0;
}

// --- Reading the original ---

class ByteSource {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array> | null;
  #pending: Uint8Array | null;
  #done = false;
  #cancelled = false;

  constructor(raw: Uint8Array | ReadableStream<Uint8Array>) {
    if (raw instanceof Uint8Array) {
      this.#reader = null;
      this.#pending = raw;
    } else {
      this.#reader = raw.getReader();
      this.#pending = null;
    }
  }

  /** The next chunk, at most 64 KiB, `null` at the end. */
  async next(): Promise<Uint8Array | null> {
    if (this.#cancelled) throw new Error("dkim_cancelled");
    let chunk: Uint8Array | null = null;
    if (this.#pending) {
      chunk = this.#pending;
      this.#pending = null;
    } else if (this.#reader && !this.#done) {
      const result = await this.#reader.read();
      if (result.done) this.#done = true;
      else chunk = result.value;
    }
    if (!chunk) {
      this.#done = true;
      return null;
    }
    if (chunk.byteLength > DKIM_LIMITS.pieceBytes) {
      this.#pending = chunk.subarray(DKIM_LIMITS.pieceBytes);
      chunk = chunk.subarray(0, DKIM_LIMITS.pieceBytes);
    }
    return chunk;
  }

  /** The header block (CRLF line ends, byte string). */
  async readHeader(): Promise<{ header: string } | null> {
    // Grows by doubling, so many small chunks cost linear time.
    let bytes = new Uint8Array(16 * 1024);
    let length = 0;
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- One stream, read in order until the blank line.
      const chunk = await this.next();
      if (!chunk) return null;
      if (length + chunk.byteLength > bytes.byteLength) {
        const grown = new Uint8Array(Math.max(2 * bytes.byteLength, length + chunk.byteLength));
        grown.set(bytes.subarray(0, length));
        bytes = grown;
      }
      bytes.set(chunk, length);
      const from = Math.max(0, length - 2);
      length += chunk.byteLength;
      const end = headerEnd(bytes.subarray(0, length), from);
      if (end) {
        if (end.header > DKIM_LIMITS.headerBytes) return null;
        return {
          header: byteString(bytes.subarray(0, end.header)).replace(/\r?\n/g, "\r\n"),
        };
      }
      if (length > DKIM_LIMITS.headerBytes) return null;
    }
  }

  /** Stops reading: a later {@link next} throws. */
  cancel() {
    this.#cancelled = true;
    this.#pending = null;
    if (this.#reader && !this.#done) {
      this.#done = true;
      this.#reader.cancel().catch(() => undefined);
    }
  }
}

/**
 * Where the first empty line is: `header` is the length of the header block including
 * the last field's line end, `body` the offset of the first body byte. A bare LF counts
 * as a line end.
 */
function headerEnd(bytes: Uint8Array, from: number) {
  if (from === 0) {
    if (bytes[0] === LF) return { header: 0, body: 1 };
    if (bytes[0] === CR && bytes[1] === LF) return { header: 0, body: 2 };
  }
  for (let index = from; index < bytes.length; index++) {
    if (bytes[index] !== LF) continue;
    if (bytes[index + 1] === LF) return { header: index + 1, body: index + 2 };
    if (bytes[index + 1] === CR && bytes[index + 2] === LF)
      return { header: index + 1, body: index + 3 };
  }
  return null;
}

/** Bytes as a string of code units 0-255, so every byte is kept. */
function byteString(bytes: Uint8Array): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return text;
}

function stringBytes(text: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
  return bytes;
}

// --- Header fields ---

const FIELD_NAME = /^[!-9;-~]+$/;

/** The header block's fields in order; `null` when a line is not a field. */
function parseHeaderFields(header: string): HeaderField[] | null {
  const fields: HeaderField[] = [];
  const lines = header.split("\r\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const last = fields.at(-1);
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (!last) return null;
      last.raw += `\r\n${line}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) return null;
    // `From :` (whitespace before the colon) is refused: MIME parsers disagree on it.
    const name = line.slice(0, colon);
    if (!FIELD_NAME.test(name)) return null;
    fields.push({ name: name.toLowerCase(), raw: line });
  }
  return fields;
}

/**
 * The header fields of an original's first bytes, in order, and the offset of the first
 * body byte; null when a line is not a field or the bytes end before the header does.
 * Lines are read with CRLF or a bare LF.
 */
export function rawHeaderFields(
  bytes: Uint8Array,
): { fields: HeaderField[]; bodyOffset: number } | null {
  const end = headerEnd(bytes, 0);
  if (!end) return null;
  const header = byteString(bytes.subarray(0, end.header)).replace(/\r?\n/g, "\r\n");
  const fields = parseHeaderFields(header);
  return fields ? { fields, bodyOffset: end.body } : null;
}

/**
 * The From domain of an original's first bytes when its header block holds exactly one
 * `From` field naming exactly one mailbox, read on the raw bytes
 * (`From :` refused); null otherwise, also when the bytes end before the header
 * does. Shared with the BIMI check (ADR 0018).
 */
export function singleFromDomain(bytes: Uint8Array): string | null {
  return singleFromMailbox(bytes)?.domain ?? null;
}

/**
 * The mailbox of the single `From` field, as {@link singleFromDomain} reads it: `address`
 * is the lowercase address, or null when its local part is quoted (S/MIME, ADR 0024).
 */
export function singleFromMailbox(
  bytes: Uint8Array,
): { address: string | null; domain: string } | null {
  const from = rawHeaderFields(bytes)?.fields.filter((field) => field.name === "from");
  return from?.length === 1 && from[0] ? singleMailbox(from[0].raw) : null;
}

/** The domain of a `From` field (as written, its name included, as a byte string) that
 * names exactly one mailbox, in punycode; `null` otherwise. */
export function singleMailboxDomain(raw: string): string | null {
  return singleMailbox(raw)?.domain ?? null;
}

/** Stands for each character of a quoted string in the skeleton below. */
const QUOTED = "\u0001";

function singleMailbox(raw: string): { address: string | null; domain: string } | null {
  let value: string;
  try {
    value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      stringBytes(raw.slice(raw.indexOf(":") + 1)),
    );
  } catch {
    return null;
  }
  // Drop comments and blank out quoted strings, so only the structure is left.
  let skeleton = "";
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char === "\\" && (quoted || depth > 0)) {
      index++;
      if (quoted) skeleton += QUOTED;
      continue;
    }
    if (quoted) {
      if (char === '"') quoted = false;
      skeleton += QUOTED;
    } else if (char === "(") depth++;
    else if (char === ")") {
      if (depth === 0) return null;
      depth--;
    } else if (depth > 0) continue;
    else if (char === '"') {
      quoted = true;
      skeleton += QUOTED;
    } else skeleton += char;
  }
  if (quoted || depth > 0) return null;
  // A list, a group or a route.
  if (/[,;:[\]]/.test(skeleton)) return null;
  const open = skeleton.indexOf("<");
  const close = skeleton.indexOf(">");
  let address: string;
  if (open === -1 && close === -1) address = skeleton;
  else {
    if (open === -1 || close < open) return null;
    if (skeleton.indexOf("<", open + 1) !== -1 || skeleton.indexOf(">", close + 1) !== -1)
      return null;
    if (!/^[ \t\r\n]*$/.test(skeleton.slice(close + 1))) return null;
    address = skeleton.slice(open + 1, close);
  }
  address = address.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  const at = address.indexOf("@");
  if (at <= 0 || address.indexOf("@", at + 1) !== -1) return null;
  if (/[ \t\r\n]/.test(address)) return null;
  const domain = asciiDomain(address.slice(at + 1));
  if (!domain) return null;
  const local = address.slice(0, at);
  return { address: local.includes(QUOTED) ? null : `${local.toLowerCase()}@${domain}`, domain };
}

const HOST_NAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A host name in lowercase punycode, `null` for anything else (IP, trailing dot...). */
export function asciiDomain(domain: string): string | null {
  if (!domain || /[\s/\\?#@:%[\]]/u.test(domain)) return null;
  let host: string;
  try {
    host = new URL(`https://${domain}/`).hostname;
  } catch {
    return null;
  }
  return HOST_NAME.test(host) ? host : null;
}

// --- Tag lists ---

const FWS = /^[ \t\r\n]+|[ \t\r\n]+$/g;

/** RFC 6376 tag=value list; `null` on a malformed or repeated tag. */
function parseTags(value: string): Map<string, string> | null {
  const parts = value.split(";");
  if (parts.length > 1 && /^[ \t\r\n]*$/.test(parts.at(-1) ?? "")) parts.pop();
  const tags = new Map<string, string>();
  for (const part of parts) {
    const equals = part.indexOf("=");
    if (equals === -1) return null;
    const name = part.slice(0, equals).replace(FWS, "");
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || tags.has(name)) return null;
    tags.set(name, part.slice(equals + 1).replace(FWS, ""));
  }
  return tags;
}

// --- DNS over HTTPS ---

export interface DohResolverOptions {
  /** Defaults to the global `fetch`. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** A DNS JSON API endpoint. Defaults to Cloudflare's 1.1.1.1 resolver. */
  endpoint?: string;
  timeoutMs?: number;
  /** Cached names; the oldest is dropped first. */
  maxEntries?: number;
  /** Milliseconds since the epoch. */
  now?: () => number;
}

export const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const DOH_LIMITS = {
  /** How long one DNS query may take.
   * Choice: a resolver answers in some tens of milliseconds, or after asking a slow server. */
  timeoutMs: 3000,
  /** Answers kept in the isolate. Choice: an isolate sees fewer senders before it ends. */
  entries: 256,
  /** Upper bound on a cached answer, whatever its TTL, in seconds.
   * Choice: a key that was withdrawn counts for an hour at most. */
  mostTtl: 3600,
  /** How long a missing record is cached, in seconds.
   * Choice: who just made the record is not kept waiting. */
  missingTtl: 60,
  /** Characters of one answer. Choice: a key or a policy is one record of a few hundred. */
  responseCharacters: 64 * 1024,
} as const;
const TXT = 16;
const NOERROR = 0;
const NXDOMAIN = 3;

const DohResponse = v.object({
  Status: v.number(),
  Answer: v.optional(
    v.array(v.object({ name: v.string(), type: v.number(), TTL: v.number(), data: v.string() })),
  ),
});

/**
 * A {@link ResolveTxt} over a DNS JSON API, caching answers for their TTL (at most an hour)
 * and missing records for a minute. Lookup failures are not cached.
 */
export function createDohResolver(options: DohResolverOptions = {}): ResolveTxt {
  const send = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
  const endpoint = options.endpoint ?? DOH_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? DOH_LIMITS.timeoutMs;
  const maxEntries = options.maxEntries ?? DOH_LIMITS.entries;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { expires: number; answer: TxtAnswer | null }>();

  const lookup = async (name: string): Promise<TxtAnswer | null> => {
    const url = `${endpoint}?name=${encodeURIComponent(name)}&type=TXT`;
    const response = await send(url, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`doh_status_${response.status}`);
    const text = await response.text();
    if (text.length > DOH_LIMITS.responseCharacters) throw new Error("doh_response_too_large");
    const body = v.parse(DohResponse, JSON.parse(text));
    let answer: TxtAnswer | null;
    if (body.Status === NXDOMAIN) answer = null;
    else if (body.Status !== NOERROR) throw new Error(`doh_rcode_${body.Status}`);
    else {
      const records = (body.Answer ?? []).filter((record) => record.type === TXT);
      const txt = records.map((record) => txtData(record.data)).filter((data) => data !== null);
      answer =
        txt.length === 0
          ? null
          : { txt, ttl: Math.max(0, Math.min(...records.map((record) => record.TTL))) };
    }
    const ttl = Math.min(answer ? answer.ttl : DOH_LIMITS.missingTtl, DOH_LIMITS.mostTtl);
    if (ttl > 0) {
      cache.delete(name);
      cache.set(name, { expires: now() + ttl * 1000, answer });
      for (const key of cache.keys()) {
        if (cache.size <= maxEntries) break;
        cache.delete(key);
      }
    }
    return answer;
  };

  return (rawName) => {
    const name = rawName.toLowerCase();
    const cached = cache.get(name);
    if (cached && cached.expires > now()) return Promise.resolve(cached.answer);
    if (cached) cache.delete(name);
    // No sharing of a pending lookup: a Worker request cannot wait on another's I/O.
    return lookup(name);
  };
}

/** A TXT record's strings joined: `"v=DKIM1; p=MIIB" "IjAN"` gives `v=DKIM1; p=MIIBIjAN`. */
export function txtData(data: string): string | null {
  if (!data.startsWith('"')) return data;
  let text = "";
  let index = 0;
  while (index < data.length) {
    if (data[index] !== '"') return null;
    index++;
    for (;;) {
      const char = data[index];
      if (char === undefined) return null;
      if (char === '"') break;
      if (char === "\\") {
        const digits = /^[0-9]{3}/.exec(data.slice(index + 1));
        if (digits) {
          text += String.fromCharCode(Number(digits[0]));
          index += 4;
          continue;
        }
        const escaped = data[index + 1];
        if (escaped === undefined) return null;
        text += escaped;
        index += 2;
        continue;
      }
      text += char;
      index++;
    }
    index++;
    while (data[index] === " ") index++;
  }
  return text;
}

/** A default resolver, cached per isolate (kept for the BIMI check of ADR 0018). */
export const resolveTxtOverHttps: ResolveTxt = createDohResolver();
