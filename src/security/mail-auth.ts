// The authentication results Cloudflare's MX recorded when it received a live mail
// (docs/web-client.md, "Authentication"): DKIM, SPF, DMARC and ARC as its own
// `Authentication-Results` field says, read from the archived original. The owner chose
// Cloudflare's verdict over a check of fumi's own (2026-12-11 15:19 UTC, and for the
// sender domain owners and the web client trust, 2026-12-12 04:44 UTC: `dkim.ts`
// `senderAuthentication` reads it through `cloudflareSenderResults`, which also gives
// routing rules their `authDomain`, ADR 0017 item 9). The BIMI check (src/security/bimi.ts, ADR
// 0018) reads it to decide whether a sender's logo shows.

import { ARCHIVE_LIMITS } from "../catalog/limits.ts";
import { objectPrefix } from "../shared/object-prefix.ts";

export const MAIL_AUTH_LIMITS = {
  /** The header of an original is read from its first bytes only.
   * From: the budget of every reader of a header section. */
  headerBytes: ARCHIVE_LIMITS.headerBytes,
  /** At most this many results are kept for the page. Choice: a mail carries a handful. */
  results: 16,
  /** Most results `cloudflareSenderResults` reads; a field with more gives none.
   * From: four times `results`. Results pushed past a cap could hide a failure. */
  senderResults: 64,
} as const;

/** The fields Cloudflare's MX writes at the top of a mail it receives, in some order. */
const CLOUDFLARE_FIELDS = new Set([
  "arc-seal",
  "arc-message-signature",
  "arc-authentication-results",
  "received-spf",
  "authentication-results",
  "x-cf-spamh-score",
]);
/** Cloudflare's own `Received` field names this host after `by`. */
const CLOUDFLARE_RECEIVED = /(?:^|[\s;)])by\s+cloudflare-email\.net(?:[\s;(]|$)/i;
const CLOUDFLARE_AUTHSERV = "mx.cloudflare.net";

const METHODS = ["dkim", "spf", "dmarc", "arc"] as const;
export type AuthMethod = (typeof METHODS)[number];
/** The properties each method shows; others (signatures, selectors, addresses) are not kept. */
const PROPERTIES: Record<AuthMethod, readonly string[]> = {
  // `header.i` is the domain of the identity: Cloudflare sometimes writes only it.
  dkim: ["header.d", "header.i"],
  spf: ["smtp.mailfrom", "smtp.helo"],
  dmarc: ["header.from", "policy.dmarc"],
  arc: [],
};

export interface MailAuthResult {
  method: AuthMethod;
  /** `pass`, `fail`, `softfail`, `none`, `neutral`, `temperror`, `permerror`, `policy`… */
  result: string;
  /** Lowercased domain values: `header.d`, the domain of `header.i` or `smtp.mailfrom`, … */
  properties: Record<string, string>;
}
/**
 * The server that handed the mail to Cloudflare, as Cloudflare's own `Received` field
 * records it: the address it connected from, the name its reverse DNS gave (the PTR
 * record, which whoever holds the address sets; null for none, and when Cloudflare's
 * field records none, as it usually does) and the name the server
 * gave itself in HELO (its own claim; null when it is no domain of more than one label
 * or address literal).
 */
export interface MailServer {
  ip: string;
  host: string | null;
  helo: string | null;
}
export interface MailAuth {
  /** The authserv-id of the field read: always Cloudflare's. */
  by: typeof CLOUDFLARE_AUTHSERV;
  /** False when the original holds no field that passes the checks below. */
  found: boolean;
  results: MailAuthResult[];
  /** Null when not found, and when Cloudflare's `Received` names no address. */
  server: MailServer | null;
}

/** The header block's fields, unfolded, in order. `complete` is false when the read cut it. */
function headerFields(text: string, complete: boolean) {
  const end = text.search(/\r?\n\r?\n/);
  const block = end === -1 ? text : text.slice(0, end);
  const lines = block.split(/\r?\n/);
  const fields: { name: string; value: string; cut?: true }[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line)) {
      const last = fields.at(-1);
      if (!last) return [];
      last.value += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    // A name is printable ASCII without spaces (RFC 5322 2.2); anything else ends the read.
    if (colon < 1 || !/^[!-9;-~]+$/.test(line.slice(0, colon))) break;
    fields.push({ name: line.slice(0, colon).toLowerCase(), value: line.slice(colon + 1).trim() });
  }
  // The last field the read cut may continue past it: its name is whole, its value not.
  const last = fields.at(-1);
  if (end === -1 && !complete && last) last.cut = true;
  return fields;
}

/** The value without RFC 5322 comments (nested, with quoted pairs); quoted strings kept. */
function withoutComments(value: string): string | null {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === "\\" && (quoted || depth > 0)) {
      if (depth === 0) out += value.slice(index, index + 2);
      index += 1;
      continue;
    }
    if (quoted) {
      out += character;
      if (character === '"') quoted = false;
    } else if (depth > 0) {
      if (character === "(") depth += 1;
      else if (character === ")") depth -= 1;
    } else if (character === "(") {
      depth = 1;
      out += " ";
    } else {
      if (character === '"') quoted = true;
      out += character;
    }
  }
  return depth === 0 && !quoted ? out : null;
}

/** Splits on a separator outside quoted strings. */
function split(value: string, separator: RegExp): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quoted && character === "\\") {
      current += value.slice(index, index + 2);
      index += 1;
      continue;
    }
    if (character === '"') quoted = !quoted;
    if (!quoted && separator.test(character)) {
      parts.push(current);
      current = "";
    } else current += character;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

const unquote = (value: string) =>
  value.startsWith('"') && value.endsWith('"') && value.length >= 2
    ? value.slice(1, -1).replaceAll(/\\(.)/g, "$1")
    : value;
/** A domain as shown: lowercased letters, digits, dots and hyphens, or nothing. */
function domain(value: string): string | null {
  const host = (value.includes("@") ? value.slice(value.lastIndexOf("@") + 1) : value)
    .toLowerCase()
    .replace(/\.$/, "");
  return /^[a-z0-9](?:[a-z0-9-]{0,62}\.)*[a-z0-9-]{1,63}$/.test(host) && host.length <= 253
    ? host
    : null;
}

/** An IPv4 or IPv6 address as written in a `Received` field, or null. */
function ipAddress(value: string): string | null {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (v4) return v4.slice(1).every((part) => Number(part) <= 255) ? value : null;
  if (!/^[0-9a-f:.]{2,45}$/i.test(value) || !value.includes(":")) return null;
  // The URL parser knows IPv6 and writes it in its short form.
  try {
    return new URL(`http://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}
/** A name of more than one label: `unknown` and `localhost` say nothing. */
const dotted = (value: string | null) => (value?.includes(".") ? value : null);
/**
 * Exported for its test: the server of Cloudflare's `Received` value, written as
 * `from <helo> (<address>) by cloudflare-email.net (cloudflare) id …` (seen on live mail,
 * 2026-12-11), or in the common `(<reverse DNS name> [<address>])` form, which gives a
 * reverse DNS name too. The HELO name is the sending server's own word, so nothing it
 * could write may stand for Cloudflare's part: the parenthesis must end right before
 * Cloudflare's one `by`. A lone
 * token in the parenthesis is taken as the address only when it reads as one: Cloudflare
 * writes the connection's address there, as six live mails showed.
 */
export function receivedServer(value: string): MailServer | null {
  if (value.match(/by\s+cloudflare-email\.net/gi)?.length !== 1) return null;
  const match =
    /^from\s+(\[[^\s()[\]]+\]|[^\s()[\]]+)\s+\(\s*(?:(?:([^\s()[\]]+)\s+)?\[(?:ipv6:)?([0-9a-f.:]+)\]|(?:ipv6:)?([0-9a-f.:]+))\s*\)\s+by\s+cloudflare-email\.net(?:[\s;(]|$)/i.exec(
      value,
    );
  const ip = match && ipAddress(match[3] ?? match[4]!);
  if (!match || !ip) return null;
  const host = match[2] === undefined ? null : dotted(domain(match[2]));
  const literal = /^\[(?:ipv6:)?([^\]]+)\]$/i.exec(match[1]!);
  const helo = literal
    ? ipAddress(literal[1]!) && match[1]!.toLowerCase()
    : dotted(domain(match[1]!));
  return { ip, host, helo: helo || null };
}

/**
 * The results of an `Authentication-Results` value (RFC 8601) when its authserv-id is
 * Cloudflare's; null for any other or a value it cannot read, and when it holds more than
 * `max` results.
 */
function parseResults(value: string, max: number): MailAuthResult[] | null {
  // No comment or quoted string may run past a `;`: Cloudflare echoes sender text (the
  // MAIL FROM in its SPF comment, a signature's `header.i`), and a `(` there with a `)`
  // in a later echo would swallow Cloudflare's own results in between.
  if (value.split(";").some((part) => withoutComments(part) === null)) return null;
  const comments = withoutComments(value);
  if (comments === null) return null;
  // RFC 8601 allows whitespace around `=`; a quoted value keeps its own.
  const plain = comments.replaceAll(/\s*=\s*/g, "=");
  const [authserv, ...resinfos] = split(plain, /;/);
  // authserv-id, optionally followed by a version.
  if (authserv?.split(/\s+/)[0]?.toLowerCase() !== CLOUDFLARE_AUTHSERV) return null;
  const results: MailAuthResult[] = [];
  for (const resinfo of resinfos) {
    const [first, ...rest] = split(resinfo, /\s/);
    const match = /^([a-z0-9-]+)(?:\/\d+)?\s*=\s*([a-z]+)$/i.exec(first ?? "");
    if (!match) continue;
    const method = match[1]!.toLowerCase() as AuthMethod;
    if (!METHODS.includes(method)) continue;
    if (results.length >= max) return null;
    const properties: Record<string, string> = {};
    for (const item of rest) {
      const equals = item.indexOf("=");
      if (equals < 1) continue;
      const name = item.slice(0, equals).toLowerCase();
      if (!PROPERTIES[method].includes(name) || name in properties) continue;
      const raw = unquote(item.slice(equals + 1));
      const shown =
        name === "policy.dmarc" ? (/^[a-z]{1,16}$/i.test(raw) ? raw : null) : domain(raw);
      if (shown !== null) properties[name] = shown.toLowerCase();
    }
    results.push({ method, result: match[2]!.toLowerCase(), properties });
  }
  return results;
}

/**
 * Exported for its test: the results of an `Authentication-Results` value (RFC 8601),
 * when its authserv-id is Cloudflare's; null for any other or a value it cannot read.
 * At most `MAIL_AUTH_LIMITS.results` are kept for display.
 */
export function parseAuthenticationResults(value: string): MailAuth | null {
  const all = parseResults(value, Number.POSITIVE_INFINITY);
  if (!all) return null;
  return {
    by: CLOUDFLARE_AUTHSERV,
    found: true,
    results: all.slice(0, MAIL_AUTH_LIMITS.results),
    server: null,
  };
}

/**
 * Cloudflare's own `Received` and `Authentication-Results` fields at the top of an
 * original. Fail-closed: the first field must be Cloudflare's own `Received` (`by
 * cloudflare-email.net`), and the unbroken run of Cloudflare's fields after it must hold
 * exactly one `Authentication-Results`, by `mx.cloudflare.net`. A field the sender wrote
 * sits below that run, or breaks it, or makes a second one in it. `last` is true when the
 * field ends the run: a sender's first line that starts with whitespace then folds into
 * it, so its text can carry the sender's words.
 */
function cloudflareBlock(header: string, complete: boolean) {
  const fields = headerFields(header, complete);
  const [received, ...rest] = fields;
  if (received?.name !== "received" || !CLOUDFLARE_RECEIVED.test(received.value)) return null;
  const run: typeof fields = [];
  for (const field of rest) {
    if (!CLOUDFLARE_FIELDS.has(field.name)) break;
    run.push(field);
  }
  // The run must end at a field of another name, and hold no value the read cut.
  if (run.some((field) => field.cut) || (run.length === rest.length && !complete)) return null;
  const found = run.filter((field) => field.name === "authentication-results");
  if (found.length !== 1) return null;
  // Cloudflare's spam score: exactly one field of digits only, or none.
  const scores = run.filter((field) => field.name === "x-cf-spamh-score");
  const score = scores.length === 1 && /^\d{1,3}$/.test(scores[0]!.value) ? scores[0]!.value : null;
  return {
    received: received.value,
    value: found[0]!.value,
    last: run.at(-1) === found[0],
    spamScore: score === null ? null : Number(score),
  };
}

/**
 * Every result of Cloudflare's `Authentication-Results`, in order, read as
 * {@link cloudflareAuth} reads it, for the sender check of `dkim.ts`. Unlike the display,
 * a field that ends Cloudflare's run is returned, with `last` set, and a field with more
 * than {@link MAIL_AUTH_LIMITS.senderResults} results gives null, so that results pushed past a cap
 * cannot hide. `spamScore` is `X-CF-SpamH-Score` when the run holds exactly one such
 * field of digits only (ADR 0021).
 */
export function cloudflareSenderResults(
  header: string,
  complete: boolean,
): { results: MailAuthResult[]; last: boolean; spamScore: number | null } | null {
  const block = cloudflareBlock(header, complete);
  if (!block) return null;
  const results = parseResults(block.value, MAIL_AUTH_LIMITS.senderResults);
  return results && { results, last: block.last, spamScore: block.spamScore };
}

/**
 * Cloudflare's verdict from the first bytes of an original, with the server it received
 * the mail from, read by {@link cloudflareBlock}. For display the field must not end
 * Cloudflare's run: Cloudflare writes its Authentication-Results before
 * X-CF-Spamh-Score, so the sender's folded text could join it otherwise.
 */
export function cloudflareAuth(header: string, complete: boolean): MailAuth {
  const none: MailAuth = { by: CLOUDFLARE_AUTHSERV, found: false, results: [], server: null };
  const block = cloudflareBlock(header, complete);
  if (!block || block.last) return none;
  const auth = parseAuthenticationResults(block.value);
  return auth ? { ...auth, server: receivedServer(block.received) } : none;
}

/**
 * Cloudflare's verdict on a live original (`email_routing`), read from its first
 * `MAIL_AUTH_LIMITS.headerBytes`; null for other sources (Gmail imports, mailbox exports:
 * their headers were written by other hosts), while the original is missing and when
 * it cannot be read.
 */
export async function readMailAuth(
  bucket: R2Bucket,
  source: { source_kind: string; raw_key: string },
): Promise<MailAuth | null> {
  if (source.source_kind !== "email_routing") return null;
  try {
    const prefix = await objectPrefix(bucket, source.raw_key, MAIL_AUTH_LIMITS.headerBytes);
    return prefix && cloudflareAuth(prefix.text, !prefix.truncated);
  } catch (error) {
    // The mail reads without it; the log gets the error's name only.
    console.error(
      JSON.stringify({
        event: "mail_auth_read_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return null;
  }
}
