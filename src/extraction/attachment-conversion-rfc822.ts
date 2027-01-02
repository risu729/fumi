// Local bounded depth-1 text extraction for attached `message/rfc822` (`.eml`) parts (#812).
// Uses the bundled `postal-mime` parser with `maxRfc822NestingDepth: 0` so nested
// `message/rfc822` parts and embedded attachments are never parsed recursively, and
// caps decoded inline-text bytes before string allocation (same 128 MiB Worker guard
// as `src/extraction/mime-extraction.ts`).
import PostalMime, { type Address, type Email } from "postal-mime";
import postalMimePackage from "postal-mime/package.json" with { type: "json" };
import { CONVERSION_LIMITS } from "./attachment-conversion-limits.ts";
import { ConversionBlocked, conversionText, digest } from "./attachment-conversion-io.ts";
import { htmlToText } from "./html-text.ts";
import { readEscapePairs } from "./iso-2022-jp.ts";
import { MIME_LIMITS } from "./mime-extraction.ts";

interface DecodedNode {
  content?: ArrayBuffer | Uint8Array | null;
}

interface TextSorting {
  isInlineTextNode: (node: DecodedNode) => boolean;
  collectAttachment: (...args: unknown[]) => void;
}

function sanitizeHeaderLine(value: string | undefined): string {
  return value ? value.replace(/[\r\n]+/gu, " ").trim() : "";
}

/** Format a postal-mime `Address` entry deterministically without raw header newlines. */
function formatAddress(entry: Address): string {
  if ("group" in entry && Array.isArray(entry.group)) {
    const members = entry.group.map(formatAddress).filter(Boolean).join(", ");
    const groupName = sanitizeHeaderLine(entry.name);
    if (groupName && members) return `${groupName}: ${members};`;
    if (groupName) return `${groupName}:;`;
    return members;
  }
  const name = sanitizeHeaderLine(entry.name);
  const address = sanitizeHeaderLine(entry.address);
  if (name && address) return `${name} <${address}>`;
  return address || name;
}

/**
 * Single-pass O(n) truncation ensuring UTF-16 length <= `maxChars` and UTF-8 byte
 * length <= `maxBytes` without splitting surrogate pairs or allocating intermediate buffers.
 */
function truncateUtf8(
  value: string,
  maxChars: number,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const charLimit = Math.min(value.length, maxChars);
  let bytes = 0;
  let index = 0;
  while (index < charLimit) {
    const code = value.charCodeAt(index);
    let step = 1;
    let charBytes: number;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 &&
      value.charCodeAt(index + 1) <= 0xdfff
    ) {
      if (index + 2 > charLimit) break;
      step = 2;
      charBytes = 4;
    } else {
      // BMP >= U+0800 or lone surrogate (encoded as U+FFFD, 3 bytes, by TextEncoder).
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index += step;
  }
  return { text: value.slice(0, index), truncated: index < value.length };
}

function formatEmbeddedEmail(mail: Email): {
  text: string;
  bodySource: "text" | "html" | "headers_only";
} {
  const headers: string[] = [];
  if (mail.from) {
    const from = formatAddress(mail.from);
    if (from) headers.push(`From: ${from}`);
  }
  if (mail.to?.length) {
    const to = mail.to.map(formatAddress).filter(Boolean).join(", ");
    if (to) headers.push(`To: ${to}`);
  }
  const date = sanitizeHeaderLine(mail.date);
  if (date) headers.push(`Date: ${date}`);
  const subject = sanitizeHeaderLine(mail.subject);
  if (subject) headers.push(`Subject: ${subject}`);

  const plainBody = mail.text?.trim() ?? "";
  let body = "";
  let bodySource: "text" | "html" | "headers_only" = "headers_only";
  if (plainBody) {
    body = plainBody;
    bodySource = "text";
  } else if (mail.html) {
    const extracted = htmlToText(mail.html);
    if (extracted) {
      body = extracted;
      bodySource = "html";
    }
  }
  const sections: string[] = [];
  if (headers.length > 0) sections.push(headers.join("\n"));
  if (body) sections.push(body);
  return { text: sections.join("\n\n"), bodySource };
}

/**
 * Create a depth-1 `PostalMime` parser with pre-decode inline-text byte bounds,
 * zero-copy attachment counting (skipping `text/calendar` string decoding), and
 * ISO-2022-JP empty-escape-pair normalization (`src/extraction/iso-2022-jp.ts`).
 */
function boundedRfc822Parser(): { parser: PostalMime; attachmentCount: () => number } {
  const parser = new PostalMime({
    attachmentEncoding: "arraybuffer",
    // Strict depth = 1: nested message/rfc822 parts stay opaque attachments and are never parsed.
    forceRfc822Attachments: true,
    rfc822Attachments: true,
    maxRfc822NestingDepth: 0,
    maxForwardedAddresses: 64,
    maxNestingDepth: MIME_LIMITS.nestingDepth,
    maxHeadersSize: MIME_LIMITS.headersBytes,
    maxPartCount: MIME_LIMITS.partCount,
  });
  const sorting = parser as unknown as TextSorting;
  const isInlineTextNode = sorting.isInlineTextNode;
  const collectAttachment = sorting.collectAttachment;
  if (typeof isInlineTextNode !== "function" || typeof collectAttachment !== "function")
    throw new Error("Unsupported postal-mime version");

  let textBytes = 0;
  let nestedAttachments = 0;
  sorting.isInlineTextNode = function (node) {
    if (!isInlineTextNode.call(this, node)) return false;
    const size = node.content?.byteLength ?? 0;
    if (textBytes + size > MIME_LIMITS.largeInputTextBytes)
      throw new ConversionBlocked("decoded_limit");
    textBytes += size;
    return true;
  };
  // Nested attachments (including nested message/rfc822 and text/calendar) are never
  // decoded or stored at depth 1; only count them for provenance.
  sorting.collectAttachment = () => {
    nestedAttachments++;
  };
  // After the inline-text budget hook, matching `src/extraction/mime-extraction.ts`.
  readEscapePairs(parser);
  return { parser, attachmentCount: () => nestedAttachments };
}

/**
 * Parse a verified `message/rfc822` attachment locally at strict depth 1 and return
 * deterministic UTF-8 text bounded by `CONVERSION_LIMITS`. Never makes external calls
 * or recursively parses nested `message/rfc822` parts / embedded attachments.
 */
export async function convertRfc822(bytes: Uint8Array) {
  if (bytes.byteLength > CONVERSION_LIMITS.rfc822Bytes) throw new ConversionBlocked("source_size");

  // Reject headerless non-RFC822 payloads (e.g. arbitrary binary/JSON named `.eml`)
  // and oversized unterminated header sections before invoking postal-mime.
  const start = new TextDecoder("latin1").decode(bytes.subarray(0, MIME_LIMITS.headersBytes + 4));
  if (!/^[A-Za-z][A-Za-z0-9-]*:[^\r\n]*(?:\r?\n|$)/.test(start))
    throw new ConversionBlocked("invalid_rfc822");
  if (!/\r?\n\r?\n/.test(start) && start.length > MIME_LIMITS.headersBytes)
    throw new ConversionBlocked("invalid_rfc822");

  // Bound single-line length before postal-mime decodes base64 lines into strings.
  for (let line = 0; line < bytes.byteLength;) {
    const end = bytes.indexOf(10, line);
    const next = end === -1 ? bytes.byteLength : end + 1;
    if (next - line > MIME_LIMITS.largeInputLineBytes)
      throw new ConversionBlocked("invalid_rfc822");
    line = next;
  }

  const { parser, attachmentCount } = boundedRfc822Parser();
  let mail: Email;
  try {
    const whole =
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength;
    mail = await parser.parse(whole ? bytes.buffer : bytes);
    // Release V8's legacy RegExp.input reference to large decoded strings.
    /^/.exec("");
  } catch (error) {
    if (error instanceof ConversionBlocked) throw error;
    throw new ConversionBlocked("invalid_rfc822");
  }

  const { text, bodySource } = formatEmbeddedEmail(mail);
  if (!text.trim()) throw new ConversionBlocked("no_text");

  const { text: bounded, truncated } = truncateUtf8(
    text,
    CONVERSION_LIMITS.outputCharacters,
    CONVERSION_LIMITS.outputBytes,
  );
  return {
    bytes: conversionText(bounded),
    representation: "local_rfc822_text",
    provenance: {
      service: `postal-mime-${postalMimePackage.version}`,
      depth: 1,
      recursive: false,
      body_source: bodySource,
      nested_attachment_count: attachmentCount(),
      truncated,
      original_sha256: await digest(bytes),
    },
  };
}
