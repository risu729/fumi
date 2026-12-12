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

// The escape sequences the Encoding Standard's ISO-2022-JP decoder knows, by the bytes
// after ESC: `( B` ASCII, `( J` JIS X 0201 Roman, `( I` JIS X 0201 Katakana, and `$ @`
// and `$ B` JIS X 0208.
function escapeAt(bytes: Uint8Array, at: number): boolean {
  if (at + 2 >= bytes.length || bytes[at] !== ESC) return false;
  const final = bytes[at + 2];
  if (bytes[at + 1] === 0x28) return final === 0x42 || final === 0x4a || final === 0x49;
  return bytes[at + 1] === 0x24 && (final === 0x40 || final === 0x42);
}

/**
 * The bytes without every escape sequence that another escape sequence immediately
 * follows, so that the Encoding Standard's decoder reads them as Python and mail clients
 * do. The input is returned as it is when it has no such pair.
 */
export function dropEmptyEscapes(content: ArrayBuffer): ArrayBuffer {
  const bytes = new Uint8Array(content);
  const dropped: number[] = [];
  for (let at = bytes.indexOf(ESC); at >= 0; at = bytes.indexOf(ESC, at + 1)) {
    if (!escapeAt(bytes, at) || !escapeAt(bytes, at + 3)) continue;
    dropped.push(at);
    at += 2;
  }
  if (dropped.length === 0) return content;
  const out = new Uint8Array(bytes.length - dropped.length * 3);
  let length = 0;
  let copied = 0;
  for (const at of dropped) {
    out.set(bytes.subarray(copied, at), length);
    length += at - copied;
    copied = at + 3;
  }
  out.set(bytes.subarray(copied), length);
  return out.buffer;
}

// The labels postal-mime 4.2.1 decodes as ISO-2022-JP (resolveLabel): the Encoding
// Standard's two as written; otherwise, after it strips an x-, x-ms- or cs prefix and
// separators, the code pages 50220-50222 behind cp, windows, ms or ibm, or one of its
// aliases, or a label that is then the standard's `csiso2022jp`.
const STANDARD_LABELS = new Set(["iso-2022-jp", "csiso2022jp"]);
const CODE_PAGES = new Set(["50220", "50221", "50222"]);
const ALIASES = new Set(["iso2022jp", "iso2022jp1", "iso2022jp2", "junet", "csiso2022jp"]);

/** Whether postal-mime decodes a part of this declared charset as ISO-2022-JP. */
export function isIso2022Jp(charset: unknown): boolean {
  if (typeof charset !== "string") return false;
  const label = charset.trim().toLowerCase();
  if (STANDARD_LABELS.has(label)) return true;
  const normalized = label.replace(/^(?:x-ms-|x-|cs)/, "").replace(/[\s._-]+/g, "");
  const codePage = /^(?:cp|windows|ms|ibm)(\d+)$/.exec(normalized);
  return codePage ? CODE_PAGES.has(codePage[1]!) : ALIASES.has(normalized);
}

interface TextNode {
  content: ArrayBuffer | null;
  contentType: { parsed: { params: Record<string, unknown> } };
}

/**
 * Has a postal-mime parser drop the empty escape pairs of every ISO-2022-JP part it makes
 * body text. postal-mime decodes such a part from `node.content` right after
 * `isInlineTextNode` answers true, so the hook wraps that method as it is when called:
 * apply it after any other wrapper whose answer decides what stays body text.
 */
export function readEscapePairs<Parser extends object>(parser: Parser): Parser {
  const sorting = parser as unknown as { isInlineTextNode?: (node: TextNode) => boolean };
  const isInlineTextNode = sorting.isInlineTextNode;
  if (typeof isInlineTextNode !== "function") throw new Error("Unsupported postal-mime version");
  sorting.isInlineTextNode = function (this: unknown, node: TextNode) {
    if (!isInlineTextNode.call(this, node)) return false;
    if (node.content && isIso2022Jp(node.contentType.parsed.params["charset"]))
      node.content = dropEmptyEscapes(node.content);
    return true;
  };
  return parser;
}
