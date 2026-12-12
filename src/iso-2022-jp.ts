// ISO-2022-JP text as senders write it versus as the Encoding Standard decodes it.
//
// The WHATWG decoder (TextDecoder in workerd and every browser) turns an escape sequence
// that is immediately followed by another one into U+FFFD: the "output flag" rule. Some
// Japanese senders switch back to ASCII and straight into JIS X 0208 again between two
// runs of kanji (`ESC ( B ESC $ B`), so their mail shows "�" in the middle of words, while
// Python's iso2022_jp codec, iconv and mail clients read the same bytes cleanly. The
// first escape of such a pair selects a set that no character uses before the next escape
// replaces it, so dropping it keeps every character and their sets as they were.

const ESC = 0x1b;

// The escape sequences the Encoding Standard's ISO-2022-JP decoder knows, as the bytes
// after ESC: ASCII, JIS X 0201 Roman, JIS X 0201 Katakana, and JIS X 0208 (both finals).
const ESCAPES = new Set(["(B", "(J", "(I", "$@", "$B"]);

function escapeAt(bytes: Uint8Array, at: number): boolean {
  return (
    at + 2 < bytes.length &&
    bytes[at] === ESC &&
    ESCAPES.has(String.fromCharCode(bytes[at + 1]!, bytes[at + 2]!))
  );
}

/**
 * The bytes without every escape sequence that another escape sequence immediately
 * follows, so that the Encoding Standard's decoder reads them as Python and mail clients
 * do. The input is returned as it is when it has no such pair.
 */
export function dropEmptyEscapes(content: ArrayBuffer): ArrayBuffer {
  const bytes = new Uint8Array(content);
  let out: Uint8Array<ArrayBuffer> | null = null;
  let length = 0;
  let copied = 0;
  for (let at = bytes.indexOf(ESC); at >= 0; at = bytes.indexOf(ESC, at + 1)) {
    if (!escapeAt(bytes, at) || !escapeAt(bytes, at + 3)) continue;
    out ??= new Uint8Array(bytes.length);
    out.set(bytes.subarray(copied, at), length);
    length += at - copied;
    copied = at + 3;
    at += 2;
  }
  if (!out) return content;
  out.set(bytes.subarray(copied), length);
  length += bytes.length - copied;
  return out.buffer.slice(0, length);
}

// The labels postal-mime decodes as ISO-2022-JP: the Encoding Standard's two, its own
// aliases after it strips an x-/x-ms-/cs prefix and separators, and the code pages
// 50220-50222 (cp, windows, ms or ibm before the number).
const STANDARD_LABELS = new Set(["iso-2022-jp", "csiso2022jp"]);
const ALIASES = new Set([
  "iso2022jp",
  "iso2022jp1",
  "iso2022jp2",
  "junet",
  "50220",
  "50221",
  "50222",
]);

/** Whether postal-mime decodes a part of this declared charset as ISO-2022-JP. */
export function isIso2022Jp(charset: unknown): boolean {
  if (typeof charset !== "string") return false;
  const label = charset.trim().toLowerCase();
  if (STANDARD_LABELS.has(label)) return true;
  const normalized = label.replace(/^(?:x-ms-|x-|cs)/, "").replace(/[\s._-]+/g, "");
  const codePage = /^(?:cp|windows|ms|ibm)(\d+)$/.exec(normalized);
  return ALIASES.has(codePage ? codePage[1]! : normalized);
}
