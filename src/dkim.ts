/**
 * The authenticated sender domain of a mail: its From domain, when fumi itself verifies a
 * DKIM signature of the original that is aligned with it (ADR 0014 decision 7,
 * [DKIM verification](../docs/dkim.md)).
 *
 * A signature counts only when every one of these holds; anything else gives `null`:
 *
 * - the header has exactly one `From` field with exactly one mailbox, whose domain is a
 *   host name (converted to punycode);
 * - `d=` is that domain or a parent of it (`mail.example.com` is aligned with
 *   `d=example.com`; a sibling such as `d=other.example.com` is not);
 * - `h=` (at most 100 names, not `dkim-signature`) signs `from` and `to`, and lists each
 *   name at least as many times as the header has fields of that name, so no unsigned
 *   `To` or `Content-Type` can sit beside a signed one;
 * - no `l=` (the whole body is signed), `a=rsa-sha256` or `a=ed25519-sha256`, and `x=`,
 *   when present, is not in the past and is after `t=`;
 * - the key from DNS is a DKIM key of the same type, not revoked, not in testing mode, and
 *   an RSA key has 1,024 to 8,192 bits;
 * - the header signature and the body hash verify per RFC 6376 with the `c=`
 *   canonicalization (`simple` or `relaxed`).
 *
 * Cloudflare's `Authentication-Results`, ARC and SPF are not read. Mail, DNS answers and
 * the key are untrusted input: every malformed value, failure, missing key or timeout
 * gives `null`, never an error.
 */

import * as v from "valibot";
import { MAX_RAW_BYTES } from "./limits.ts";

/** One DNS TXT lookup: each entry of `txt` is one record, its strings joined. */
export interface TxtAnswer {
  txt: string[];
  /** Seconds the answer may be cached. */
  ttl: number;
}

/** `null` when the name has no TXT record. Throws when the lookup itself failed. */
export type ResolveTxt = (name: string) => Promise<TxtAnswer | null>;

export interface AuthenticatedDomainOptions {
  /** Defaults to {@link resolveTxtOverHttps}. */
  resolveTxt?: ResolveTxt;
  /** Milliseconds since the epoch, for `x=`. Defaults to `Date.now()`. */
  now?: number;
  /** The whole check, key lookups and body read included. */
  timeoutMs?: number;
}

/** Default for {@link AuthenticatedDomainOptions.timeoutMs}. */
export const DKIM_TIMEOUT_MS = 10_000;
/** The header block must end within this many bytes. */
export const DKIM_MAX_HEADER_BYTES = 256 * 1024;
/** Aligned signatures whose key is looked up and checked, top first. */
export const DKIM_MAX_SIGNATURES = 3;
/** Most names in a signature's `h=`. */
export const DKIM_MAX_SIGNED_HEADERS = 100;
/** Input is canonicalized in pieces of at most this size, to bound the output buffers. */
const PIECE_BYTES = 64 * 1024;
const MIN_RSA_BITS = 1024;
const MAX_RSA_BITS = 8192;
const MAX_KEY_RECORDS = 3;

const CR = 0x0d;
const LF = 0x0a;
const SP = 0x20;
const HTAB = 0x09;

type Canonicalization = "simple" | "relaxed";
type Algorithm = "rsa-sha256" | "ed25519-sha256";

interface HeaderField {
  /** Lowercase field name. */
  name: string;
  /** The field as written, folding kept, without its final CRLF (byte string). */
  raw: string;
}

interface Signature {
  field: HeaderField;
  algorithm: Algorithm;
  header: Canonicalization;
  body: Canonicalization;
  domain: string;
  selector: string;
  signedHeaders: string[];
  bodyHash: string;
  signature: Uint8Array<ArrayBuffer>;
  /** `i=`'s domain, when the tag is present. */
  identityDomain: string | null;
}

/**
 * The From domain of `raw` when an aligned DKIM signature verifies (see the module
 * comment), otherwise `null`. A stream is read at most to {@link MAX_RAW_BYTES} and is
 * cancelled when the check stops early.
 */
export async function authenticatedDomain(
  raw: Uint8Array | ReadableStream<Uint8Array>,
  options: AuthenticatedDomainOptions = {},
): Promise<string | null> {
  let source: ByteSource;
  try {
    source = new ByteSource(raw);
  } catch {
    // A locked stream.
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), options.timeoutMs ?? DKIM_TIMEOUT_MS);
  });
  try {
    return await Promise.race([verify(source, options).catch(() => null), timeout]);
  } finally {
    clearTimeout(timer);
    source.cancel();
  }
}

async function verify(source: ByteSource, options: AuthenticatedDomainOptions) {
  const head = await source.readHeader();
  if (!head) return null;
  const fields = parseHeaderFields(head.header);
  if (!fields) return null;

  const fromFields = fields.filter((field) => field.name === "from");
  if (fromFields.length !== 1 || !fromFields[0]) return null;
  const fromDomain = singleMailboxDomain(fromFields[0].raw);
  if (!fromDomain) return null;
  const counts = new Map<string, number>();
  for (const field of fields) counts.set(field.name, (counts.get(field.name) ?? 0) + 1);
  if (!counts.has("to")) return null;

  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  const candidates = fields
    .filter((field) => field.name === "dkim-signature")
    .map((field) => parseSignature(field, fromDomain, counts, nowSeconds))
    .filter((signature) => signature !== null)
    .slice(0, DKIM_MAX_SIGNATURES);
  if (candidates.length === 0) return null;

  const resolveTxt = options.resolveTxt ?? resolveTxtOverHttps;
  const verified = (
    await Promise.all(
      candidates.map(async (signature) =>
        (await headerVerifies(signature, fields, resolveTxt)) ? signature : null,
      ),
    )
  ).filter((signature) => signature !== null);
  if (verified.length === 0) return null;

  const bodyHashes = await hashBody(
    head.rest,
    source,
    new Set(verified.map((signature) => signature.body)),
  );
  if (!bodyHashes) return null;
  return verified.some((signature) => bodyHashes.get(signature.body) === signature.bodyHash)
    ? fromDomain
    : null;
}

// --- Reading the original ---

class ByteSource {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array> | null;
  #pending: Uint8Array | null;
  #total = 0;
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

  /** The next chunk, at most 64 KiB, `null` at the end. Throws past {@link MAX_RAW_BYTES}. */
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
    if (chunk.byteLength > PIECE_BYTES) {
      this.#pending = chunk.subarray(PIECE_BYTES);
      chunk = chunk.subarray(0, PIECE_BYTES);
    }
    this.#total += chunk.byteLength;
    if (this.#total > MAX_RAW_BYTES) throw new Error("dkim_input_too_large");
    return chunk;
  }

  /** The header block (CRLF line ends, byte string) and the body bytes already read. */
  async readHeader(): Promise<{ header: string; rest: Uint8Array } | null> {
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
        if (end.header > DKIM_MAX_HEADER_BYTES) return null;
        return {
          header: byteString(bytes.subarray(0, end.header)).replace(/\r?\n/g, "\r\n"),
          rest: bytes.subarray(end.body, length),
        };
      }
      if (length > DKIM_MAX_HEADER_BYTES) return null;
    }
  }

  /** Stops reading: a later {@link next} throws, so work after a timeout ends. */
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
 * as a line end, as in the body canonicalization below.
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

/** Bytes as a string of code units 0-255, so canonicalization keeps every byte. */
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

function canonicalHeader(raw: string, mode: Canonicalization): string {
  if (mode === "simple") return raw;
  const colon = raw.indexOf(":");
  const name = raw
    .slice(0, colon)
    .replace(/[ \t]+$/, "")
    .toLowerCase();
  const value = raw
    .slice(colon + 1)
    .replace(/\r\n/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/^ /, "")
    .replace(/ $/, "");
  return `${name}:${value}`;
}

/**
 * The From domain of an original's first bytes when its header block holds exactly one
 * `From` field naming exactly one mailbox, read on the raw bytes as {@link verify} reads
 * them (`From :` refused); null otherwise, also when the bytes end before the header
 * does. Shared with the BIMI check (ADR 0018).
 */
export function singleFromDomain(bytes: Uint8Array): string | null {
  const end = headerEnd(bytes, 0);
  if (!end) return null;
  const header = byteString(bytes.subarray(0, end.header)).replace(/\r?\n/g, "\r\n");
  const fields = parseHeaderFields(header);
  const from = fields?.filter((field) => field.name === "from");
  return from?.length === 1 && from[0] ? singleMailboxDomain(from[0].raw) : null;
}

/** The domain of a `From` field that names exactly one mailbox, in punycode. */
function singleMailboxDomain(raw: string): string | null {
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
      if (quoted) skeleton += "q";
      continue;
    }
    if (quoted) {
      if (char === '"') quoted = false;
      skeleton += "q";
    } else if (char === "(") depth++;
    else if (char === ")") {
      if (depth === 0) return null;
      depth--;
    } else if (depth > 0) continue;
    else if (char === '"') {
      quoted = true;
      skeleton += "q";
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
  return asciiDomain(address.slice(at + 1));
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

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function base64Bytes(value: string): Uint8Array<ArrayBuffer> | null {
  const compact = value.replace(/[ \t\r\n]+/g, "");
  if (!compact || !BASE64.test(compact)) return null;
  return stringBytes(atob(compact));
}

function base64(bytes: ArrayBuffer): string {
  return btoa(byteString(new Uint8Array(bytes)));
}

const SELECTOR = /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)*$/;

function aligned(fromDomain: string, domain: string) {
  return domain.includes(".") && (fromDomain === domain || fromDomain.endsWith(`.${domain}`));
}

/** A `DKIM-Signature` that could make `fromDomain` authenticated, or `null`. */
function parseSignature(
  field: HeaderField,
  fromDomain: string,
  counts: Map<string, number>,
  nowSeconds: number,
): Signature | null {
  const tags = parseTags(field.raw.slice(field.raw.indexOf(":") + 1));
  if (!tags || tags.get("v") !== "1" || tags.has("l")) return null;

  const algorithm = tags.get("a");
  if (algorithm !== "rsa-sha256" && algorithm !== "ed25519-sha256") return null;

  const [header = "simple", body = "simple", ...extra] = (tags.get("c") ?? "simple").split("/");
  if (extra.length > 0 || !isCanonicalization(header) || !isCanonicalization(body)) return null;

  const domain = asciiDomain(tags.get("d") ?? "");
  if (!domain || !aligned(fromDomain, domain)) return null;

  const selector = (tags.get("s") ?? "").toLowerCase();
  if (!SELECTOR.test(selector) || `${selector}._domainkey.${domain}`.length > 253) return null;

  const signedHeaders = (tags.get("h") ?? "").split(":").map((name) => name.replace(FWS, ""));
  if (signedHeaders.length > DKIM_MAX_SIGNED_HEADERS) return null;
  if (signedHeaders.some((name) => !FIELD_NAME.test(name))) return null;
  const lower = signedHeaders.map((name) => name.toLowerCase());
  if (!lower.includes("from") || !lower.includes("to") || lower.includes("dkim-signature"))
    return null;
  // Every field of a signed name must be signed: DKIM signs the bottom copies, while a MIME
  // parser may read the top one (an unsigned `To` or `Content-Type` added above).
  const listed = new Map<string, number>();
  for (const name of lower) listed.set(name, (listed.get(name) ?? 0) + 1);
  for (const [name, times] of listed) if ((counts.get(name) ?? 0) > times) return null;

  const query = tags.get("q");
  if (query !== undefined && !query.split(":").some((item) => item.replace(FWS, "") === "dns/txt"))
    return null;

  const signed = numericTag(tags.get("t"));
  const expires = numericTag(tags.get("x"));
  if (signed === null || expires === null) return null;
  if (
    expires !== undefined &&
    (expires < nowSeconds || (signed !== undefined && expires <= signed))
  )
    return null;

  let identityDomain: string | null = null;
  const identity = tags.get("i");
  if (identity !== undefined) {
    const at = identity.lastIndexOf("@");
    if (at === -1) return null;
    identityDomain = asciiDomain(
      identity
        .slice(at + 1)
        .replace(/=([0-9A-F]{2})/g, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        ),
    );
    if (!identityDomain) return null;
    if (identityDomain !== domain && !identityDomain.endsWith(`.${domain}`)) return null;
  }

  const bodyHash = (tags.get("bh") ?? "").replace(/[ \t\r\n]+/g, "");
  const signature = base64Bytes(tags.get("b") ?? "");
  if (!base64Bytes(bodyHash) || !signature) return null;

  return {
    field,
    algorithm,
    header,
    body,
    domain,
    selector,
    signedHeaders: lower,
    bodyHash,
    signature,
    identityDomain,
  };
}

function isCanonicalization(value: string): value is Canonicalization {
  return value === "simple" || value === "relaxed";
}

/** `undefined` when absent, `null` when malformed. */
function numericTag(value: string | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  return /^[0-9]{1,12}$/.test(value) ? Number(value) : null;
}

// --- Header signature ---

/** RFC 6376 3.7: the selected fields bottom-up, then the signature with `b=` emptied. */
function signedHeaderData(signature: Signature, fields: HeaderField[]): Uint8Array<ArrayBuffer> {
  const byName = new Map<string, HeaderField[]>();
  for (const field of fields) {
    const list = byName.get(field.name);
    if (list) list.push(field);
    else byName.set(field.name, [field]);
  }
  let data = "";
  for (const name of signature.signedHeaders) {
    const field = byName.get(name)?.pop();
    if (field) data += `${canonicalHeader(field.raw, signature.header)}\r\n`;
  }
  const raw = signature.field.raw;
  const colon = raw.indexOf(":");
  const emptied =
    raw.slice(0, colon + 1) +
    raw.slice(colon + 1).replace(/(^|;)([ \t\r\n]*b[ \t\r\n]*=)[^;]*/, "$1$2");
  data += canonicalHeader(emptied, signature.header);
  return stringBytes(data);
}

async function headerVerifies(
  signature: Signature,
  fields: HeaderField[],
  resolveTxt: ResolveTxt,
): Promise<boolean> {
  let answer: TxtAnswer | null;
  try {
    answer = await resolveTxt(`${signature.selector}._domainkey.${signature.domain}`);
  } catch {
    return false;
  }
  if (!answer) return false;
  const data = signedHeaderData(signature, fields);
  const keys = answer.txt
    .map((record) => parseKeyRecord(record, signature))
    .filter((key) => key !== null)
    .slice(0, MAX_KEY_RECORDS);
  const results = await Promise.all(
    keys.map((key) => verifyWithKey(signature, key, data).catch(() => false)),
  );
  return results.includes(true);
}

/** The key bytes of a DKIM key record usable for `signature`, or `null`. */
function parseKeyRecord(record: string, signature: Signature): Uint8Array<ArrayBuffer> | null {
  const tags = parseTags(record);
  if (!tags) return null;
  const version = tags.get("v");
  if (version !== undefined && (version !== "DKIM1" || tags.keys().next().value !== "v"))
    return null;
  const keyType = tags.get("k") ?? "rsa";
  if (keyType !== (signature.algorithm === "rsa-sha256" ? "rsa" : "ed25519")) return null;
  const list = (name: string) =>
    tags
      .get(name)
      ?.split(":")
      .map((item) => item.replace(FWS, ""));
  const hashes = list("h");
  if (hashes && !hashes.includes("sha256")) return null;
  const services = list("s");
  if (services && !services.includes("*") && !services.includes("email")) return null;
  const flags = list("t") ?? [];
  // Testing mode: RFC 6376 3.6.1 says to treat the mail as unsigned.
  if (flags.includes("y")) return null;
  if (
    flags.includes("s") &&
    signature.identityDomain !== null &&
    signature.identityDomain !== signature.domain
  )
    return null;
  // An empty p= is a revoked key; base64Bytes gives null for it.
  return base64Bytes(tags.get("p") ?? "");
}

async function verifyWithKey(
  signature: Signature,
  keyBytes: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  if (signature.algorithm === "rsa-sha256") {
    const key = await crypto.subtle.importKey(
      "spki",
      keyBytes,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const bits = (key.algorithm as CryptoKeyRsaKeyAlgorithm).modulusLength;
    if (bits < MIN_RSA_BITS || bits > MAX_RSA_BITS) return false;
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature.signature, data);
  }
  // RFC 8463: Ed25519 (pure) over the SHA-256 hash of the header data.
  if (keyBytes.byteLength !== 32 || signature.signature.byteLength !== 64) return false;
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "Ed25519" }, false, [
    "verify",
  ]);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return crypto.subtle.verify({ name: "Ed25519" }, key, signature.signature, digest);
}

// --- Body hash ---

/**
 * Streaming RFC 6376 body canonicalization. A CRLF or a bare LF ends a line; a bare CR is
 * an ordinary byte. Empty lines are held back as a count until a non-empty line follows,
 * so the empty lines at the end are dropped. Held line ends come out as a count
 * (`{ lineEnds: 3 }` is `\r\n\r\n\r\n`) for the writer to expand block by block, so a body
 * of many empty lines needs no large buffer.
 */
export type CanonicalPiece = Uint8Array | { lineEnds: number };

export class BodyCanonicalizer {
  readonly #relaxed: boolean;
  #lineEnds = 0;
  #space = false;
  #cr = false;
  #wrote = false;
  #out = new Uint8Array(0);
  #length = 0;
  #pieces: CanonicalPiece[] = [];

  constructor(mode: Canonicalization) {
    this.#relaxed = mode === "relaxed";
  }

  /** The canonical bytes for `chunk`, in order. */
  push(chunk: Uint8Array): CanonicalPiece[] {
    this.#start(chunk.byteLength);
    for (const byte of chunk) {
      if (this.#cr) {
        this.#cr = false;
        if (byte === LF) {
          this.#lineEnd();
          continue;
        }
        this.#content(CR);
      }
      if (byte === CR) this.#cr = true;
      else if (byte === LF) this.#lineEnd();
      else if (this.#relaxed && (byte === SP || byte === HTAB)) this.#space = true;
      else this.#content(byte);
    }
    return this.#finish();
  }

  /** The bytes after the last chunk. */
  end(): CanonicalPiece[] {
    this.#start(0);
    if (this.#cr) {
      this.#cr = false;
      this.#content(CR);
    }
    const pieces = this.#finish();
    // simple: a body without lines becomes one CRLF; relaxed: it stays empty.
    if (this.#wrote || !this.#relaxed) pieces.push(crlfBlock(1));
    return pieces;
  }

  /**
   * Room for `size` input bytes: each gives at most two bytes besides line ends, and
   * #content writes line ends in place only when they fit.
   */
  #start(size: number) {
    this.#out = new Uint8Array(2 * size + 4);
    this.#length = 0;
    this.#pieces = [];
  }

  #finish(): CanonicalPiece[] {
    // #start allocates a new buffer, so the last piece can share this one.
    if (this.#length > 0) this.#pieces.push(this.#out.subarray(0, this.#length));
    this.#length = 0;
    return this.#pieces;
  }

  #content(byte: number) {
    if (this.#length + 2 * this.#lineEnds + 2 <= this.#out.length) {
      // The usual case: a few line ends, written in place.
      for (; this.#lineEnds > 0; this.#lineEnds--) {
        this.#out[this.#length++] = CR;
        this.#out[this.#length++] = LF;
      }
    } else {
      if (this.#length > 0) this.#pieces.push(this.#out.slice(0, this.#length));
      this.#length = 0;
      this.#pieces.push({ lineEnds: this.#lineEnds });
      this.#lineEnds = 0;
    }
    if (this.#space) {
      this.#out[this.#length++] = SP;
      this.#space = false;
    }
    this.#out[this.#length++] = byte;
    this.#wrote = true;
  }

  #lineEnd() {
    this.#lineEnds++;
    this.#space = false;
  }
}

/** `count` CRLFs, a new buffer each time (a stream write may take ownership of it). */
export function crlfBlock(count: number): Uint8Array {
  const block = new Uint8Array(2 * count);
  for (let index = 0; index < block.length; index += 2) {
    block[index] = CR;
    block[index + 1] = LF;
  }
  return block;
}

/** Base64 SHA-256 of the canonical body, for each mode asked. */
async function hashBody(
  first: Uint8Array,
  source: ByteSource,
  modes: Set<Canonicalization>,
): Promise<Map<Canonicalization, string> | null> {
  const lanes = [...modes].map((mode) => {
    const digest = new crypto.DigestStream("SHA-256");
    return { mode, canonicalizer: new BodyCanonicalizer(mode), digest, writer: digest.getWriter() };
  });
  const send = async (lane: (typeof lanes)[number], pieces: CanonicalPiece[]) => {
    for (const piece of pieces) {
      if (piece instanceof Uint8Array) {
        // oxlint-disable-next-line no-await-in-loop -- Pieces are hashed in order.
        await lane.writer.write(piece);
        continue;
      }
      for (let left = piece.lineEnds; left > 0; left -= PIECE_BYTES / 2)
        // oxlint-disable-next-line no-await-in-loop -- One 64 KiB block at a time bounds memory.
        await lane.writer.write(crlfBlock(Math.min(left, PIECE_BYTES / 2)));
    }
  };
  const write = (chunk: Uint8Array) =>
    Promise.all(lanes.map((lane) => send(lane, lane.canonicalizer.push(chunk))));
  await write(first);
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- One stream, hashed in order.
    const chunk = await source.next();
    if (!chunk) break;
    // oxlint-disable-next-line no-await-in-loop -- Backpressure from the digest.
    await write(chunk);
  }
  const hashes = new Map<Canonicalization, string>();
  await Promise.all(
    lanes.map(async (lane) => {
      await send(lane, lane.canonicalizer.end());
      await lane.writer.close();
      hashes.set(lane.mode, base64(await lane.digest.digest));
    }),
  );
  return hashes;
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
const DOH_TIMEOUT_MS = 3000;
const DOH_MAX_ENTRIES = 256;
/** Upper bound on a cached answer, whatever its TTL. */
const DOH_MAX_TTL_SECONDS = 3600;
/** How long a missing record is cached. */
const DOH_NEGATIVE_TTL_SECONDS = 60;
const DOH_MAX_RESPONSE_CHARACTERS = 64 * 1024;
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
  const timeoutMs = options.timeoutMs ?? DOH_TIMEOUT_MS;
  const maxEntries = options.maxEntries ?? DOH_MAX_ENTRIES;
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
    if (text.length > DOH_MAX_RESPONSE_CHARACTERS) throw new Error("doh_response_too_large");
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
    const ttl = Math.min(answer ? answer.ttl : DOH_NEGATIVE_TTL_SECONDS, DOH_MAX_TTL_SECONDS);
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

/** The resolver {@link authenticatedDomain} uses by default, cached per isolate. */
export const resolveTxtOverHttps: ResolveTxt = createDohResolver();
