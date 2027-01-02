import { ARCHIVE_LIMITS } from "../catalog/limits.ts";
import PostalMime from "postal-mime";
import type { Email } from "postal-mime";
import { archiveCandidate } from "../catalog/archive-key.ts";
import { readRawMetadata } from "../catalog/raw-metadata.ts";
import { BoundedReadError, cancelStream, readStreamBytes } from "../shared/bounded-io.ts";
import { readEscapePairs } from "./iso-2022-jp.ts";
import { readSignIn } from "./sign-in-reading.ts";
import type { SignInReading } from "./sign-in-reading.ts";

export const MIME_EXTRACTOR_VERSION = "mime-v1";
/** Measured 2027-01-02: of 55,719 mails, none reached a limit but the four that are over
 * `rawBytes`. docs/mime-extraction.md has the measurements of memory. */
export const MIME_LIMITS = {
  /** From: what is received, and what the memory of an isolate allows: the peak is about 3.25
   * times the original for one large base64 attachment. */
  rawBytes: ARCHIVE_LIMITS.rawBytes,
  /** How long reading an original from R2 may take.
   * Choice: 25 MiB at 20 Mbit/s. What is late is read again by the step's retry. */
  readMs: 10_000,
  /** From: the budget of every reader of a header section. */
  headersBytes: ARCHIVE_LIMITS.headerBytes,
  /** Choice: forwards with attachments nest a few levels. */
  nestingDepth: 16,
  /** From: `attachmentCount`, and as many parts that hold others or are bodies. */
  partCount: 64,
  /** Measured 2027-01-02: 23 attachments at most. */
  attachmentCount: 32,
  /** Each decoded text or HTML body.
   * From: search indexing and body reads load it whole, as a string beside its bytes. */
  decodedBodyBytes: 4 * 1024 * 1024,
  /** From: an attachment is no larger than its mail. */
  decodedAttachmentBytes: ARCHIVE_LIMITS.rawBytes,
  /** From: `rawBytes`, and room for bodies that decode to more than they take. */
  decodedTotalBytes: 32 * 1024 * 1024,
  /** postal-mime turns body text parts into several full-size strings, and converting plain
   * text to HTML escapes it, before the body bounds can be checked. Text parts beyond these
   * budgets stay bytes and are stored as text parts beside the attachments
   * (docs/mime-extraction.md#large-text-parts).
   * From: about 28 times the text at worst, 56 MiB. */
  inlineTextBytes: 2 * 1024 * 1024,
  /** Above this, the original and its attachments count beside its text, so the next two bounds
   * hold. Choice: it was the input limit until 2026-11-28. */
  largeInputBytes: 4 * 1024 * 1024,
  /** From: about 28 times the text, beside an original of `rawBytes`. */
  largeInputTextBytes: 1024 * 1024,
  /** Measured 2026-11-28: base64 lines of this size took 7.6 s of the 30 s of CPU at worst. */
  largeInputLineBytes: 1024 * 1024,
  /** The JSON of a body. From: twice `decodedBodyBytes`, as JSON escapes line ends. */
  bodyJsonBytes: 8 * 1024 * 1024,
  /** Each metadata value in D1.
   * Measured 2027-01-02: 24,232 characters at most, for a mail with 100 recipients. */
  metadataBytes: 32 * 1024,
  /** One selected string field.
   * Choice: four lines of the longest that RFC 5322 allows (998 characters). */
  fieldBytes: 4 * 1024,
} as const;

type BlockCode =
  | "source_missing"
  | "source_changed"
  | "invalid_source_metadata"
  | "input_too_large"
  | "invalid_mime"
  | "parser_limit"
  | "decoded_limit"
  | "metadata_limit"
  | "derivative_conflict";

export interface ExtractionResult {
  status: "complete" | "blocked";
  attachmentCount: number;
  /** Whether this call wrote the extraction: false when it stood already, or was not recorded. */
  changed: boolean;
  code?: BlockCode | "invalid_key" | "attempt_inactive";
}

interface ObjectReference {
  key: string;
  sha256: string;
  size: number;
}

interface ExtractionRecord {
  raw_sha256: string | null;
  status: string;
}

interface SourceSnapshot {
  digest: string | null;
  size: number | null;
}

class ExtractionBlocked extends Error {
  readonly code: BlockCode;

  constructor(code: BlockCode) {
    super("MIME extraction blocked");
    this.code = code;
  }
}

const encoder = new TextEncoder();
const parserLimitCodes = new Set([
  "EMAXNESTINGDEPTH",
  "EMAXHEADERSIZE",
  "EMAXPARTCOUNT",
  "EMAXFORWARDEDADDRESSES",
]);

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

function boundedJson(value: unknown): string {
  const json = JSON.stringify(value);
  if (encoder.encode(json).byteLength > MIME_LIMITS.metadataBytes)
    throw new ExtractionBlocked("metadata_limit");
  return json;
}

function field(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (encoder.encode(value).byteLength > MIME_LIMITS.fieldBytes)
    throw new ExtractionBlocked("metadata_limit");
  return value;
}

function bodyJsonFits(mail: Email): boolean {
  // Count JSON escapes before allocating a potentially sixfold expanded string.
  let size = 32;
  for (const value of [mail.text, mail.html]) {
    if (value === undefined) continue;
    for (const character of value) {
      const code = character.charCodeAt(0);
      if (code < 32)
        size += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
      else if (code === 34 || code === 92) size += 2;
      else if (code < 128) size++;
      else if (code < 2048) size += 2;
      else if (character.length === 2) size += 4;
      else size += code >= 0xd800 && code <= 0xdfff ? 6 : 3;
      if (size > MIME_LIMITS.bodyJsonBytes) return false;
    }
  }
  return true;
}

/** The UTF-8 size TextEncoder gives a string, counted without encoding it. */
function utf8Length(value: string): number {
  let size = 0;
  for (const character of value) {
    const code = character.charCodeAt(0);
    size += code < 128 ? 1 : code < 2048 ? 2 : character.length === 2 ? 4 : 3;
  }
  return size;
}

function headerMetadata(mail: Email): string {
  // Only selected headers enter D1. They remain untrusted claims, not identity proof.
  return boundedJson({
    subject: field(mail.subject),
    from: mail.from ?? null,
    sender: mail.sender ?? null,
    to: mail.to ?? [],
    cc: mail.cc ?? [],
    bcc: mail.bcc ?? [],
    replyTo: mail.replyTo ?? [],
    date: field(mail.date),
    messageId: field(mail.messageId),
    inReplyTo: field(mail.inReplyTo),
    references: field(mail.references),
    threadHeaders: mail.headers
      .filter((header) => ["message-id", "in-reply-to", "references", "date"].includes(header.key))
      .map((header) => ({ name: header.key, value: field(header.value) })),
  });
}

async function readBounded(object: R2ObjectBody): Promise<Uint8Array<ArrayBuffer>> {
  if (object.size > MIME_LIMITS.rawBytes) {
    await cancelStream(object.body);
    throw new ExtractionBlocked("input_too_large");
  }
  try {
    return await readStreamBytes(object.body, {
      maxBytes: MIME_LIMITS.rawBytes,
      exactBytes: object.size,
      timeoutMs: MIME_LIMITS.readMs,
    });
  } catch (error) {
    if (error instanceof BoundedReadError) {
      if (error.code === "timeout")
        throw new Error("MIME extraction unavailable", { cause: error });
      if (error.code === "size_mismatch" || error.code === "too_large")
        throw new ExtractionBlocked("source_changed");
    }
    throw error;
  }
}

function sourceDigest(object: R2Object, rawKey: string): string {
  const candidate = archiveCandidate(rawKey);
  const metadata = candidate && readRawMetadata(object, candidate);
  if (!metadata || object.size < 1) throw new ExtractionBlocked("invalid_source_metadata");
  return metadata.sha256;
}

/**
 * What this attempt may do: nothing (`null`) unless it is the job's running attempt; and
 * whether it has already extracted the catalogued original completely, by the head start
 * at receipt (ADR 0029) or by a try whose answer was lost. That extraction stands as it
 * is: written again, its `updated_at` would change and routing would take the mail for one
 * to route again.
 */
async function attemptState(
  db: D1DatabaseSession,
  rawKey: string,
  instanceId: string,
): Promise<{ extracted: number | null; previous: ExtractionRecord | null } | null> {
  // With the earlier extraction, in one round trip: a mail the owner waits for waits for
  // each.
  const [attempt, previous] = await db.batch<Record<string, unknown>>([
    db
      .prepare(`SELECT (SELECT e.attachment_count FROM mail_extractions e
        JOIN archive_sources s ON s.raw_key = e.raw_key
        WHERE e.raw_key = j.raw_key AND e.extractor_version = 'mime-v1'
          AND e.status = 'complete' AND e.instance_id = j.instance_id
          AND e.raw_sha256 = s.raw_sha256 AND s.raw_state = 'present') AS extracted
      FROM processing_jobs j WHERE j.raw_key = ? AND j.pipeline_version = 'mime-v1'
        AND j.instance_id = ? AND j.state = 'running'`)
      .bind(rawKey, instanceId),
    db
      .prepare(
        "SELECT raw_sha256, status FROM mail_extractions WHERE raw_key = ? AND extractor_version = 'mime-v1'",
      )
      .bind(rawKey),
  ]);
  const running = attempt?.results[0] as { extracted: number | null } | undefined;
  if (!running) return null;
  return {
    extracted: running.extracted,
    previous: (previous?.results[0] as ExtractionRecord | undefined) ?? null,
  };
}

async function active(db: D1DatabaseSession, rawKey: string, instanceId: string): Promise<boolean> {
  return (
    (await db
      .prepare(`SELECT 1 AS active FROM processing_jobs WHERE raw_key = ?
        AND pipeline_version = 'mime-v1' AND instance_id = ? AND state = 'running'`)
      .bind(rawKey, instanceId)
      .first<number>("active")) === 1
  );
}

async function persistBlocked(
  db: D1DatabaseSession,
  rawKey: string,
  instanceId: string,
  code: BlockCode,
  snapshot: SourceSnapshot,
): Promise<ExtractionResult> {
  const result = await db
    .prepare(`INSERT INTO mail_extractions (
      raw_key, extractor_version, instance_id, status, failure_code, updated_at, raw_sha256, raw_size
    ) SELECT ?, 'mime-v1', ?, 'blocked', ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM processing_jobs WHERE raw_key = ?
        AND pipeline_version = 'mime-v1' AND instance_id = ? AND state = 'running')
    ON CONFLICT (raw_key, extractor_version) DO UPDATE SET
      instance_id = excluded.instance_id, status = 'blocked',
      failure_code = excluded.failure_code, updated_at = excluded.updated_at,
      raw_sha256 = COALESCE(mail_extractions.raw_sha256, excluded.raw_sha256),
      raw_size = COALESCE(mail_extractions.raw_size, excluded.raw_size)
    -- A re-extraction that cannot finish leaves the complete extraction it set out to
    -- replace: the mail stays readable and routed as it was.
    WHERE mail_extractions.status != 'complete' OR NOT EXISTS (SELECT 1 FROM processing_jobs
      WHERE raw_key = excluded.raw_key AND pipeline_version = 'mime-v1'
        AND instance_id = excluded.instance_id AND keep_routing = 1)`)
    .bind(rawKey, instanceId, code, Date.now(), snapshot.digest, snapshot.size, rawKey, instanceId)
    .run();
  return {
    status: "blocked",
    attachmentCount: 0,
    changed: result.meta.changes > 0,
    code: result.meta.changes ? code : "attempt_inactive",
  };
}

async function reference(
  prefix: string,
  kind: string,
  bytes: Uint8Array,
): Promise<ObjectReference> {
  const digest = await sha256(bytes);
  return { key: `${prefix}/${kind}/${digest}`, sha256: digest, size: bytes.byteLength };
}

async function saveObject(
  bucket: R2Bucket,
  target: ObjectReference,
  bytes: Uint8Array,
  contentType: string,
): Promise<ObjectReference> {
  const { key, sha256: digest } = target;
  const saved = await bucket.put(key, bytes, {
    onlyIf: { etagDoesNotMatch: "*" },
    sha256: digest,
    httpMetadata: { contentType, contentDisposition: "attachment" },
    customMetadata: { extractorVersion: MIME_EXTRACTOR_VERSION, sha256: digest },
  });
  const stored = saved ?? (await bucket.head(key));
  if (
    !stored ||
    stored.size !== bytes.byteLength ||
    !stored.checksums.sha256 ||
    hex(stored.checksums.sha256) !== digest
  )
    throw new ExtractionBlocked("derivative_conflict");
  return target;
}

/** postal-mime 4.2.1 internals that sort decoded leaf parts into text and attachments. */
interface TextSorting {
  attachments: object[];
  isInlineTextNode(node: DecodedNode): boolean;
  collectAttachment(node: DecodedNode, content: ArrayBuffer, ...rest: unknown[]): void;
}
interface DecodedNode {
  content: ArrayBuffer | null;
  contentType: { parsed: { value: string; params: Record<string, unknown> } };
}
interface ParsedMail {
  mail: Email;
  /** Attachments that are body text parts kept as bytes, with their declared charset. */
  textParts: Map<object, string | null>;
}

/**
 * A parser that keeps body text parts beyond `textLimit` decoded bytes out of the body.
 * postal-mime decides which decoded parts become body text in these two methods, and
 * only afterwards decodes them into strings (calendar parts too, as attachments).
 * Charging them here uses its own classification, so nothing it reads as text escapes.
 * A text part that would exceed the budget is collected as an attachment instead, which
 * keeps its decoded bytes without a string. Calendar parts are always decoded, so they
 * have a budget of their own and still block beyond it. An ISO-2022-JP part that stays
 * body text loses its empty escape pairs first, see src/extraction/iso-2022-jp.ts.
 */
function boundedTextParser(
  options: ConstructorParameters<typeof PostalMime>[0],
  textLimit: number,
  calendarLimit: number,
): { parser: PostalMime; textParts: Map<object, string | null> } {
  const parser = new PostalMime(options);
  const sorting = parser as unknown as TextSorting;
  const isInlineTextNode = sorting.isInlineTextNode;
  const collectAttachment = sorting.collectAttachment;
  if (
    typeof isInlineTextNode !== "function" ||
    typeof collectAttachment !== "function" ||
    !Array.isArray(sorting.attachments)
  )
    throw new Error("Unsupported postal-mime version");
  let textBytes = 0;
  let calendarBytes = 0;
  const kept = new Set<DecodedNode>();
  const textParts = new Map<object, string | null>();
  sorting.isInlineTextNode = function (node) {
    if (!isInlineTextNode.call(this, node)) return false;
    const size = node.content?.byteLength ?? 0;
    if (textBytes + size > textLimit) {
      kept.add(node);
      return false;
    }
    textBytes += size;
    return true;
  };
  sorting.collectAttachment = function (node, content, ...rest) {
    const type = node.contentType.parsed.value;
    if (type === "text/calendar" || type === "application/ics") {
      calendarBytes += content.byteLength;
      if (calendarBytes > calendarLimit) throw new ExtractionBlocked("decoded_limit");
    }
    const index = this.attachments.length;
    collectAttachment.call(this, node, content, ...rest);
    const attachment = this.attachments[index];
    if (kept.has(node) && attachment) {
      const charset = node.contentType.parsed.params["charset"];
      textParts.set(attachment, typeof charset === "string" ? charset : null);
    }
  };
  // After the budget, so that parts kept as bytes stay as sent.
  readEscapePairs(parser);
  return { parser, textParts };
}

/** Whether the body passes the body and total bounds that extract checks afterwards. */
function bodyFits(mail: Email): boolean {
  const text = mail.text === undefined ? 0 : utf8Length(mail.text);
  const html = mail.html === undefined ? 0 : utf8Length(mail.html);
  let total = text + html;
  for (const attachment of mail.attachments)
    total += typeof attachment.content === "string" ? 0 : attachment.content.byteLength;
  return (
    text <= MIME_LIMITS.decodedBodyBytes &&
    html <= MIME_LIMITS.decodedBodyBytes &&
    total <= MIME_LIMITS.decodedTotalBytes &&
    bodyJsonFits(mail)
  );
}

async function parse(bytes: Uint8Array<ArrayBuffer>): Promise<ParsedMail> {
  // postal-mime deliberately tolerates broken mail. Reject headerless input first.
  const start = new TextDecoder("latin1").decode(bytes.subarray(0, MIME_LIMITS.headersBytes + 4));
  if (!/^[!-9;-~]+:[^\r\n]*(?:\r?\n|$)/.test(start)) throw new ExtractionBlocked("invalid_mime");
  // Only a header section without an end inside the budget is a parser limit.
  if (!/\r?\n\r?\n/.test(start))
    throw new ExtractionBlocked(
      start.length > MIME_LIMITS.headersBytes ? "parser_limit" : "invalid_mime",
    );
  const large = bytes.byteLength > MIME_LIMITS.largeInputBytes;
  // postal-mime decodes each base64 line into a string and cleans it with a global
  // replace, so one long line costs many times its size whatever part it is in.
  if (large) {
    for (let line = 0; line < bytes.byteLength;) {
      const end = bytes.indexOf(10, line);
      const next = end === -1 ? bytes.byteLength : end + 1;
      if (next - line > MIME_LIMITS.largeInputLineBytes)
        throw new ExtractionBlocked("parser_limit");
      line = next;
    }
  }
  const budget = large ? MIME_LIMITS.largeInputTextBytes : MIME_LIMITS.inlineTextBytes;
  // Converting plain text to HTML, or JSON escapes, can still outgrow the body bounds
  // within the budget when the text is mostly characters they expand sixfold. Then the
  // message is parsed again with a quarter of the budget, which leaves the expanded body
  // within the bounds, and at worst with every body text part kept as bytes. A result is
  // dropped before the next parse: an async frame can keep a dead binding alive.
  let parsed: ParsedMail | null = null;
  for (const limit of [budget, budget / 4]) {
    parsed = null;
    // oxlint-disable-next-line no-await-in-loop -- Parse again only after dropping a result.
    parsed = await parseWithin(bytes, limit, budget);
    if (bodyFits(parsed.mail)) return parsed;
  }
  parsed = null;
  return await parseWithin(bytes, 0, budget);
}

/** A mail's original in memory, parsed at most once however many steps read it. */
export interface ParsedOnce {
  bytes: Uint8Array<ArrayBuffer>;
  /** The parsed message, shared: do not change it. Rejects for mail that cannot be parsed
   * within the limits. */
  parsed: () => Promise<ParsedMail>;
  /** The code and links of the parsed message, read once like it. */
  signIn: () => Promise<SignInReading>;
}

export function parseOnce(original: Uint8Array): ParsedOnce {
  // A whole buffer of its own, as the parser reads it in place.
  const bytes = new Uint8Array(original);
  let parsing: Promise<ParsedMail> | undefined;
  let reading: Promise<SignInReading> | undefined;
  const parsed = () => (parsing ??= parse(bytes));
  return {
    bytes,
    parsed,
    signIn: () =>
      (reading ??= parsed().then(({ mail }) =>
        readSignIn({
          channel: "mail",
          subject: mail.subject ?? "",
          text: mail.text ?? null,
          html: mail.html ?? null,
          complete: true,
        }),
      )),
  };
}

async function parseWithin(
  bytes: Uint8Array<ArrayBuffer>,
  budget: number,
  calendarBudget: number,
): Promise<ParsedMail> {
  // The text hooks see only the root parser: forceRfc822Attachments and
  // maxRfc822NestingDepth 0 keep postal-mime from parsing an inline sub-message.
  const { parser, textParts } = boundedTextParser(
    {
      attachmentEncoding: "arraybuffer",
      forceRfc822Attachments: true,
      rfc822Attachments: true,
      maxRfc822NestingDepth: 0,
      maxForwardedAddresses: 64,
      maxNestingDepth: MIME_LIMITS.nestingDepth,
      maxHeadersSize: MIME_LIMITS.headersBytes,
      maxPartCount: MIME_LIMITS.partCount,
    },
    budget,
    calendarBudget,
  );
  try {
    // postal-mime copies a typed array view before parsing but reads an ArrayBuffer in
    // place. readBounded returns a whole buffer; the view stays as a fallback.
    const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
    const mail = await parser.parse(whole ? bytes.buffer : bytes);
    // V8 keeps the subject of the last regular expression match alive for the legacy
    // RegExp.input, which after postal-mime is a body string of up to several times the
    // text. A match on an empty string releases it.
    /^/.exec("");
    return { mail, textParts };
  } catch (error) {
    if (error instanceof ExtractionBlocked) throw error;
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    throw new ExtractionBlocked(
      typeof code === "string" && parserLimitCodes.has(code) ? "parser_limit" : "invalid_mime",
    );
  }
}

async function readOriginal(bucket: R2Bucket, rawKey: string) {
  const source = await bucket.get(rawKey);
  if (!source) throw new ExtractionBlocked("source_missing");
  let digest: string;
  try {
    digest = sourceDigest(source, rawKey);
  } catch (error) {
    await source.body.cancel();
    throw error;
  }
  return { bytes: await readBounded(source), digest, etag: source.etag, version: source.version };
}

async function extract(
  bucket: R2Bucket,
  db: D1DatabaseSession,
  rawKey: string,
  instanceId: string,
  snapshot: SourceSnapshot,
  original: (ParsedOnce & { sha256: string }) | undefined,
): Promise<ExtractionResult> {
  const attempt = await attemptState(db, rawKey, instanceId);
  if (!attempt)
    return { status: "blocked", attachmentCount: 0, changed: false, code: "attempt_inactive" };
  if (attempt.extracted !== null)
    return { status: "complete", attachmentCount: attempt.extracted, changed: false };
  const source = original ? null : await readOriginal(bucket, rawKey);
  const digest = original?.sha256 ?? source!.digest;
  // The digest is taken of the very bytes that are parsed.
  const bytes = source?.bytes ?? original!.bytes;
  if ((await sha256(bytes)) !== digest) throw new ExtractionBlocked("source_changed");
  snapshot.digest = digest;
  snapshot.size = bytes.byteLength;
  const { previous } = attempt;
  if (previous?.raw_sha256 && previous.raw_sha256 !== digest)
    throw new ExtractionBlocked("source_changed");
  const { mail, textParts } = await (original?.parsed() ?? parse(bytes));
  if (mail.attachments.length > MIME_LIMITS.attachmentCount)
    throw new ExtractionBlocked("decoded_limit");
  if (!bodyJsonFits(mail)) throw new ExtractionBlocked("decoded_limit");
  const metadataJson = headerMetadata(mail);
  const text = mail.text === undefined ? null : encoder.encode(mail.text);
  const html = mail.html === undefined ? null : encoder.encode(mail.html);
  let decodedBytes = (text?.byteLength ?? 0) + (html?.byteLength ?? 0);
  const attachmentBytes = mail.attachments.map((attachment) => {
    if (typeof attachment.content === "string") throw new ExtractionBlocked("invalid_mime");
    const content = new Uint8Array(attachment.content);
    decodedBytes += content.byteLength;
    if (content.byteLength > MIME_LIMITS.decodedAttachmentBytes)
      throw new ExtractionBlocked("decoded_limit");
    return content;
  });
  if (
    (text?.byteLength ?? 0) > MIME_LIMITS.decodedBodyBytes ||
    (html?.byteLength ?? 0) > MIME_LIMITS.decodedBodyBytes ||
    decodedBytes > MIME_LIMITS.decodedTotalBytes
  )
    throw new ExtractionBlocked("decoded_limit");
  // Names, Content-IDs and MIME types are metadata only and never choose keys.
  const attachmentMetadata = mail.attachments.map((attachment, index) => {
    const textPart = textParts.has(attachment);
    return {
      index,
      filename: field(attachment.filename),
      mimeType: field(attachment.mimeType),
      disposition: field(attachment.disposition),
      contentId: field(attachment.contentId),
      description: field(attachment.description),
      related: attachment.related ?? false,
      // A body text part kept as its decoded bytes in its declared charset, not in the body.
      representation: textPart ? "mime-body-text-part" : "mime-decoded-attachment",
      ...(textPart ? { charset: field(textParts.get(attachment)) } : {}),
    };
  });
  const prefix = `derived/${MIME_EXTRACTOR_VERSION}/${digest}`;
  const attachments = [];
  for (const metadata of attachmentMetadata) {
    const content = attachmentBytes[metadata.index];
    if (!content) throw new ExtractionBlocked("invalid_mime");
    attachments.push({
      ...metadata,
      // oxlint-disable-next-line no-await-in-loop -- Hash bounded attachments one at a time.
      ...(await reference(prefix, "attachment", content)),
      sourceSha256: digest,
      extractorVersion: MIME_EXTRACTOR_VERSION,
    });
  }
  // Check the stored records, including keys and digests, before any R2 write so a
  // permanent block leaves no unreferenced derivative behind.
  const attachmentsJson = boundedJson(attachments);
  // The body objects together: their bytes are in memory already.
  const bodyJson = encoder.encode(
    JSON.stringify({ text: mail.text ?? null, html: mail.html ?? null }),
  );
  const save = async (kind: string, content: Uint8Array, contentType: string) =>
    saveObject(bucket, await reference(prefix, kind, content), content, contentType);
  const [textRef, htmlRef, bodyRef] = await Promise.all([
    text ? save("body-text", text, "text/plain; charset=utf-8") : null,
    // HTML is stored as opaque downloadable bytes; no rendering or remote fetching.
    html ? save("body-html", html, "application/octet-stream") : null,
    save("body-json", bodyJson, "application/json"),
  ]);
  for (const attachment of attachments) {
    const content = attachmentBytes[attachment.index];
    if (!content) throw new ExtractionBlocked("invalid_mime");
    // oxlint-disable-next-line no-await-in-loop -- Bound storage concurrency and attachment memory.
    await saveObject(bucket, attachment, content, "application/octet-stream");
  }
  // The manifest is the final R2 write and contains every derivative digest.
  const manifestBytes = encoder.encode(
    JSON.stringify({
      extractorVersion: MIME_EXTRACTOR_VERSION,
      parser: "postal-mime@4.2.1",
      rawSha256: digest,
      rawSize: bytes.byteLength,
      metadata: JSON.parse(metadataJson),
      body: { json: bodyRef, text: textRef, html: htmlRef },
      attachments,
    }),
  );
  const manifest = await saveObject(
    bucket,
    await reference(prefix, "manifest", manifestBytes),
    manifestBytes,
    "application/json",
  );
  const current = await bucket.head(rawKey);
  if (
    !current ||
    // For an original from memory, its R2 checksum, which sourceDigest compares, is what
    // shows that the stored bytes are these.
    (source && (current.etag !== source.etag || current.version !== source.version)) ||
    sourceDigest(current, rawKey) !== digest
  )
    throw new ExtractionBlocked("source_changed");
  const now = Date.now();
  // A re-extraction (`keep_routing`) keeps the routing decided for the extraction it
  // replaces: its decided, unleased job moves onto this one in the same transaction, so
  // no dispatch finds it stale and routes the mail again. Routing at rest was required
  // when the attempt was accepted (`reextractProcessing`); a job that is not (none, or
  // one already stale) is left as it is. Written first, while `updated_at` still names
  // the extraction the job was decided for.
  const keepRouting = db
    .prepare(`UPDATE routing_dispatch_jobs SET extraction_updated_at = ?
    WHERE raw_key = ? AND source_sha256 = ? AND state IN ('complete', 'ignored', 'dead')
      AND lease_until <= ?
      AND extraction_updated_at = (SELECT updated_at FROM mail_extractions
        WHERE raw_key = ? AND extractor_version = 'mime-v1' AND status = 'complete'
          AND raw_sha256 = ? AND instance_id != ?)
      AND EXISTS (SELECT 1 FROM processing_jobs WHERE raw_key = ?
        AND pipeline_version = 'mime-v1' AND instance_id = ? AND state = 'running'
        AND keep_routing = 1)`)
    .bind(now, rawKey, digest, now, rawKey, digest, instanceId, rawKey, instanceId);
  const write = db
    .prepare(`INSERT INTO mail_extractions (
      raw_key, extractor_version, raw_sha256, raw_size, instance_id, status,
      metadata_json, attachments_json, attachment_count,
      body_json_key, body_text_key, body_html_key, manifest_key, updated_at
    ) SELECT ?, 'mime-v1', ?, ?, ?, 'complete', ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM processing_jobs WHERE raw_key = ?
        AND pipeline_version = 'mime-v1' AND instance_id = ? AND state = 'running')
    ON CONFLICT (raw_key, extractor_version) DO UPDATE SET
      raw_sha256 = excluded.raw_sha256, raw_size = excluded.raw_size,
      instance_id = excluded.instance_id, status = 'complete', failure_code = NULL,
      metadata_json = excluded.metadata_json, attachments_json = excluded.attachments_json,
      attachment_count = excluded.attachment_count, body_json_key = excluded.body_json_key,
      body_text_key = excluded.body_text_key, body_html_key = excluded.body_html_key,
      manifest_key = excluded.manifest_key, updated_at = excluded.updated_at
    WHERE mail_extractions.raw_sha256 IS NULL OR (
      mail_extractions.raw_sha256 = excluded.raw_sha256
      -- Another run of this attempt finished first: its extraction stands (attemptState).
      AND NOT (mail_extractions.status = 'complete'
        AND mail_extractions.instance_id = excluded.instance_id))`)
    .bind(
      rawKey,
      digest,
      bytes.byteLength,
      instanceId,
      metadataJson,
      attachmentsJson,
      attachments.length,
      bodyRef.key,
      textRef?.key ?? null,
      htmlRef?.key ?? null,
      manifest.key,
      now,
      rawKey,
      instanceId,
    );
  const [, result] = await db.batch([keepRouting, write]);
  if (!result?.meta.changes) {
    if (!(await active(db, rawKey, instanceId)))
      return { status: "blocked", attachmentCount: 0, changed: false, code: "attempt_inactive" };
    const first = await db
      .prepare(`SELECT attachment_count FROM mail_extractions WHERE raw_key = ?
        AND extractor_version = 'mime-v1' AND status = 'complete' AND instance_id = ?
        AND raw_sha256 = ?`)
      .bind(rawKey, instanceId, digest)
      .first<number>("attachment_count");
    if (first !== null) return { status: "complete", attachmentCount: first, changed: false };
    throw new ExtractionBlocked("source_changed");
  }
  return { status: "complete", attachmentCount: attachments.length, changed: true };
}

/** No mail content, addresses, object keys or parser diagnostics escape this API. */
export async function extractArchiveMail(
  bucket: R2Bucket,
  database: D1Database,
  rawKey: string,
  expectedInstanceId: string,
  options: {
    /** `false` returns a blocked extraction without recording it. */
    recordBlocked?: boolean;
    /** The stored original and its SHA-256, for a caller that has it in memory. The
     * stored object is still checked before anything is recorded. */
    original?: ParsedOnce & { sha256: string };
  } = {},
): Promise<ExtractionResult> {
  const candidate = archiveCandidate(rawKey);
  if (!candidate || rawKey !== `${candidate.prefix}/raw.eml`)
    return { status: "blocked", attachmentCount: 0, changed: false, code: "invalid_key" };
  let db: D1DatabaseSession | undefined;
  const snapshot: SourceSnapshot = { digest: null, size: null };
  try {
    db = database.withSession("first-primary");
    return await extract(bucket, db, rawKey, expectedInstanceId, snapshot, options.original);
  } catch (error) {
    if (db && error instanceof ExtractionBlocked) {
      if (options.recordBlocked === false)
        return { status: "blocked", attachmentCount: 0, changed: false, code: error.code };
      try {
        return await persistBlocked(db, rawKey, expectedInstanceId, error.code, snapshot);
      } catch {
        throw new Error("MIME extraction unavailable");
      }
    }
    // oxlint-disable-next-line preserve-caught-error -- Causes can contain mail and SQL parameters.
    throw new Error("MIME extraction unavailable");
  }
}
