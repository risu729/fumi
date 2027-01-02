/**
 * Deterministic candidate URL extraction from the stored body derivative
 * (`derived/mime-v1/<sha256>/body-json/<sha256>`, `{ text, html }`).
 *
 * This module is pure: it parses strings only, never renders HTML, runs scripts,
 * resolves names or fetches anything. Its output is an indexed list so that a
 * later selection step can answer with indexes instead of URLs.
 */

export const LINK_EXTRACTION_LIMITS = {
  /** Distinct candidates kept per message. Later ones set `truncated`.
   * Measured 2027-01-02: 47 at most in 1,020 mails. */
  candidates: 64,
  /** Maximum length of a normalized candidate URL, in UTF-16 code units.
   * Choice: the longest URL that old browsers and many servers take. Later redirects may be
   * longer (`LINK_REQUEST_LIMITS`). */
  urlLength: 2048,
  /** Characters after an `<a>` start tag searched for its end tag and its text, and the
   * longest label attribute or text line read.
   * Choice: a label is some words; the rest is the markup around them. */
  labelWindow: 4096,
  /** Characters of visible text kept before each hyperlink.
   * From: five times `contextCharacters`, as whitespace in it is collapsed later. */
  recentText: 1024,
  /** Characters of text kept before and after a hyperlink. Choice: a sentence or two. */
  contextCharacters: 200,
} as const;

/** The parsed body derivative, as stored by MIME extraction. */
export interface MailBody {
  text: string | null;
  html: string | null;
}

export type LinkSource = "text" | "html";

export interface LinkCandidate {
  /** Position in `candidates`; a selection step returns these, never a URL. */
  index: number;
  /** Absolute http(s) URL without userinfo or fragment. */
  url: string;
  /** Body parts the URL appeared in, in first-seen order. */
  sources: LinkSource[];
}

export interface LinkExtraction {
  candidates: LinkCandidate[];
  /** More distinct URLs existed than `LINK_EXTRACTION_LIMITS.candidates`. */
  truncated: boolean;
  /** URLs dropped because they were longer than `LINK_EXTRACTION_LIMITS.urlLength`. */
  tooLong: number;
}

/**
 * Parse and normalize one URL. Returns null for anything that is not an absolute
 * http or https URL. Userinfo and the fragment are removed: neither is sent to a
 * server by this feature, and dropping them makes equal targets deduplicate.
 */
export function normalizeLinkUrl(value: string): URL | null {
  let url: URL;
  try {
    // No base: relative and protocol-relative references are not candidates.
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.username = "";
  url.password = "";
  url.hash = "";
  return url;
}

// RFC 3986 unreserved, reserved and percent characters. Anything else, including
// whitespace, `<`, `>`, quotes and every non-ASCII character such as Japanese
// text written directly after a URL, ends the match.
const textUrlPattern = /(?<![A-Za-z0-9+.-])https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/giu;
const trailingPunctuation = new Set([".", ",", ":", ";", "!", "?", "'", '"', "*"]);

function count(value: string, character: string): number {
  let total = 0;
  for (const item of value) if (item === character) total++;
  return total;
}

/** Remove sentence punctuation and unbalanced closing brackets after a URL in prose.
 * Brackets are counted once and the counts updated as characters are removed, so
 * the work stays linear in the length of the match. */
function trimProseUrl(value: string): string {
  const openParens = count(value, "(");
  const openBrackets = count(value, "[");
  let closeParens = count(value, ")");
  let closeBrackets = count(value, "]");
  let end = value.length;
  while (end > 0) {
    const last = value[end - 1] ?? "";
    if (trailingPunctuation.has(last)) end--;
    else if (last === ")" && closeParens > openParens) {
      closeParens--;
      end--;
    } else if (last === "]" && closeBrackets > openBrackets) {
      closeBrackets--;
      end--;
    } else break;
  }
  return value.slice(0, end);
}

function* textUrls(text: string): Generator<string> {
  for (const match of text.matchAll(textUrlPattern)) yield trimProseUrl(match[0]);
}

// Named references decoded inside attribute values. Others stay literal; the URL
// policy is applied to exactly the string that would be fetched, so a reference
// left undecoded cannot hide an action word from it.
const namedReferences: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  sol: "/",
  colon: ":",
  period: ".",
  quest: "?",
  equals: "=",
  num: "#",
  percnt: "%",
  lpar: "(",
  rpar: ")",
  commat: "@",
  excl: "!",
  dollar: "$",
  plus: "+",
  comma: ",",
  semi: ";",
  lowbar: "_",
  Tab: "\t",
  NewLine: "\n",
};
// Legacy references that HTML also decodes without a semicolon (this subset only).
const legacyReferences = new Set(["amp", "lt", "gt", "quot"]);

function codePoint(value: number): string {
  if (value === 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return "\ufffd";
  return String.fromCodePoint(value);
}

/** Decode character references in an attribute value, following the HTML rules for
 * numeric references and the attribute-value legacy rule for named ones. */
export function decodeAttributeValue(value: string): string {
  return value.replace(
    /&(?:#([0-9]{1,8});?|#[xX]([0-9a-fA-F]{1,8});?|([A-Za-z][A-Za-z0-9]{0,31})(;?))/gu,
    (
      match,
      decimal: string | undefined,
      hexadecimal: string | undefined,
      name,
      semicolon,
      offset: number,
      whole: string,
    ) => {
      if (decimal !== undefined) return codePoint(Number.parseInt(decimal, 10));
      if (hexadecimal !== undefined) return codePoint(Number.parseInt(hexadecimal, 16));
      const replacement = namedReferences[name as string];
      if (replacement === undefined) return match;
      if (semicolon === ";") return replacement;
      if (!legacyReferences.has(name as string)) return match;
      // In an attribute, a legacy reference followed by `=` or an alphanumeric stays literal.
      const next = whole[offset + match.length] ?? "";
      return /[=A-Za-z0-9]/u.test(next) ? match : replacement;
    },
  );
}

/** HTML ASCII whitespace: tab, line feed, form feed, carriage return and space. */
function isSpace(character: string | undefined): boolean {
  return (
    character === " " ||
    character === "\t" ||
    character === "\n" ||
    character === "\f" ||
    character === "\r"
  );
}
// Elements whose content is not markup. Their text is skipped up to the matching end tag.
const rawTextElements = new Set([
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "textarea",
  "title",
  "plaintext",
]);
// Attributes that give a hyperlink text a reader sees or hears.
const labelAttributes = ["alt", "aria-label", "title", "value"] as const;
// Only hyperlinks. Forms, buttons, `<base>`, `<link>` and resource URLs are ignored.
const linkElements = new Set(["a", "area"]);

/** A piece of HTML, as the tokenizer below reads it. */
type HtmlToken =
  | { kind: "text"; value: string }
  | { kind: "start"; name: string; attributes: Map<string, string>; end: number }
  | { kind: "end"; name: string };

/**
 * A small tokenizer that follows the HTML tag and attribute syntax: comments are
 * skipped, the content of raw-text elements (`script`, `style`, `title`, ...) is skipped
 * up to their end tag, attribute values may be double-quoted, single-quoted or unquoted,
 * and the first of duplicate attributes wins. Attribute values and text stay raw
 * (character references undecoded). It stops at a comment, tag or raw-text element cut
 * off by the end of input, as HTML drops them.
 */
function* htmlTokens(html: string): Generator<HtmlToken> {
  const length = html.length;
  // ASCII-only lowering keeps every index equal to `html` (full Unicode lowering
  // can change the length, for example of U+0130).
  const lower = html.replace(/[A-Z]+/gu, (run) => run.toLowerCase());
  let position = 0;
  while (position < length) {
    const open = html.indexOf("<", position);
    if (open === -1) {
      yield { kind: "text", value: html.slice(position) };
      return;
    }
    if (open > position) yield { kind: "text", value: html.slice(position, open) };
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      if (close === -1) return;
      position = close + 3;
      continue;
    }
    const first = html[open + 1] ?? "";
    if (first === "!" || first === "?" || first === "/") {
      // Doctype, bogus comment or end tag.
      const close = html.indexOf(">", open + 2);
      if (close === -1) return;
      if (first === "/") {
        let nameEnd = open + 2;
        while (nameEnd < close && !isSpace(html[nameEnd]) && html[nameEnd] !== "/") nameEnd++;
        yield { kind: "end", name: lower.slice(open + 2, nameEnd) };
      }
      position = close + 1;
      continue;
    }
    if (!/[A-Za-z]/u.test(first)) {
      yield { kind: "text", value: "<" };
      position = open + 1;
      continue;
    }
    let cursor = open + 1;
    while (
      cursor < length &&
      !isSpace(html[cursor]) &&
      html[cursor] !== "/" &&
      html[cursor] !== ">"
    )
      cursor++;
    const name = lower.slice(open + 1, cursor);
    const attributes = new Map<string, string>();
    // Attributes, until `>` or the end of input.
    while (cursor < length && html[cursor] !== ">") {
      const character = html[cursor] ?? "";
      if (isSpace(character) || character === "/") {
        cursor++;
        continue;
      }
      const nameStart = cursor;
      // An `=` that starts a name is part of it (HTML parse error recovery).
      cursor++;
      while (cursor < length) {
        const next = html[cursor] ?? "";
        if (isSpace(next) || next === "/" || next === ">" || next === "=") break;
        cursor++;
      }
      const attribute = lower.slice(nameStart, cursor);
      let rawValue = "";
      let afterName = cursor;
      while (afterName < length && isSpace(html[afterName])) afterName++;
      if (html[afterName] === "=") {
        cursor = afterName + 1;
        while (cursor < length && isSpace(html[cursor])) cursor++;
        const quote = html[cursor];
        if (quote === '"' || quote === "'") {
          const close = html.indexOf(quote, cursor + 1);
          const end = close === -1 ? length : close;
          rawValue = html.slice(cursor + 1, end);
          cursor = close === -1 ? length : close + 1;
        } else {
          const valueStart = cursor;
          while (cursor < length && !isSpace(html[cursor]) && html[cursor] !== ">") cursor++;
          rawValue = html.slice(valueStart, cursor);
        }
      }
      if (!attributes.has(attribute)) attributes.set(attribute, rawValue);
    }
    // A tag cut off by the end of input is dropped, as in HTML.
    if (cursor >= length) return;
    position = cursor + 1;
    yield { kind: "start", name, attributes, end: position };
    if (rawTextElements.has(name)) {
      if (name === "plaintext") return;
      const close = lower.indexOf(`</${name}`, position);
      if (close === -1) return;
      position = close;
    }
  }
}

interface LinkTag {
  name: string;
  /** The decoded `href`. */
  href: string;
  /** The raw values of its label attributes (`alt`, `aria-label`, `title`, `value`). */
  labels: string[];
  /** The text before the start tag, its last `recentText` characters at most: tags read
   * as spaces, raw-text element content left out, character references decoded and
   * whitespace collapsed. */
  before: string;
  /** The index just after the start tag's `>`. */
  end: number;
}

/** The raw values of an element's label attributes, in a fixed order. */
function labelValues(attributes: Map<string, string>): string[] {
  const values: string[] = [];
  for (const name of labelAttributes) {
    const value = attributes.get(name);
    if (value !== undefined) values.push(value);
  }
  return values;
}

/** Each `<a>` and `<area>` start tag that has an `href`, in document order. */
function* htmlLinkTags(html: string, withText = false): Generator<LinkTag> {
  // The text read so far, cut back now and then so that keeping it stays linear.
  let recent = "";
  for (const token of htmlTokens(html)) {
    if (token.kind === "start" && linkElements.has(token.name)) {
      const href = token.attributes.get("href");
      if (href !== undefined)
        yield {
          name: token.name,
          href: decodeAttributeValue(href),
          labels: labelValues(token.attributes),
          before: recent.slice(-LINK_EXTRACTION_LIMITS.recentText),
          end: token.end,
        };
    }
    if (!withText) continue;
    // Visible text only: references decoded and whitespace collapsed, so indentation and
    // `&nbsp;` spacers do not push words out of reach.
    let piece =
      token.kind === "text" ? decodeAttributeValue(token.value).replace(/\s+/gu, " ") : " ";
    if (piece.startsWith(" ") && (recent === "" || recent.endsWith(" "))) piece = piece.slice(1);
    recent += piece;
    if (recent.length > LINK_EXTRACTION_LIMITS.recentText * 4)
      recent = recent.slice(-LINK_EXTRACTION_LIMITS.recentText);
  }
}

/** The text of an HTML part a reader sees or hears: its text and the `alt`,
 * `aria-label`, `title` and `value` of its elements, with tags read as spaces, comments
 * and raw-text element content left out, character references decoded and whitespace
 * collapsed. */
export function htmlText(html: string): string {
  let text = "";
  for (const token of htmlTokens(html)) {
    if (token.kind === "text") text += decodeAttributeValue(token.value);
    else if (token.kind === "start")
      for (const value of labelValues(token.attributes)) text += ` ${decodeAttributeValue(value)}`;
    text += " ";
  }
  return text.replace(/\s+/gu, " ");
}

function* htmlHrefs(html: string): Generator<string> {
  for (const tag of htmlLinkTags(html)) yield tag.href;
}

// Elements that end the run of text read after a hyperlink.
const blockElements = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "br",
  "center",
  "dd",
  "div",
  "dl",
  "dt",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

/** Decode character references in text a reader sees and collapse whitespace. Named
 * references that `decodeAttributeValue` does not know (`&rsquo;`, `&eacute;`) stay
 * literal: a label with one is neither a sign-in phrase nor neutral, and the exclusion
 * check reads such references several ways. */
function decodeLabel(value: string): string {
  return decodeAttributeValue(value).replace(/\s+/gu, " ").trim();
}

/** What a reader sees for a hyperlink. */
export interface HtmlAnchorLabels {
  /** The text between `<a>` and `</a>` (comments and the content of `script` and `style`
   * left out), the `alt`, `aria-label`, `title` and `value` of each element inside, and
   * the link's own, each with character references decoded and whitespace collapsed.
   * Empty strings are left out. */
  own: string[];
  /** The file name of each image inside the link (the last path segment of its `src`),
   * which may say what the image shows. */
  images: string[];
  /** Up to 200 characters of text in front of the link, tags read as spaces. */
  before: string;
  /** Up to 200 characters of text after the link, up to the next block element (such as
   * `<p>`, `<td>` or `<br>`) or hyperlink. */
  after: string;
}

/** A hyperlink and the texts a reader sees or hears for it. */
export interface HtmlAnchor {
  /** The decoded `href`, not yet parsed or normalized. */
  href: string;
  /** Its labels, read only when called. `null` when they cannot be read: no `</a>` (or
   * next `<a>`) within 4,096 characters, a raw-text element other than `script` and
   * `style` inside, or a label over 4,096 characters. */
  labels: () => HtmlAnchorLabels | null;
}

/** The last path segment of an image URL, with character references decoded. */
function imageName(src: string): string {
  const path = decodeAttributeValue(src).split(/[?#]/u)[0] ?? "";
  return path.slice(path.lastIndexOf("/") + 1).slice(0, LINK_EXTRACTION_LIMITS.labelWindow);
}

function anchorLabels(html: string, tag: LinkTag): HtmlAnchorLabels | null {
  const own = [...tag.labels];
  const images: string[] = [];
  let after = "";
  if (tag.name === "a") {
    let text = "";
    let closed = false;
    for (const token of htmlTokens(
      html.slice(tag.end, tag.end + LINK_EXTRACTION_LIMITS.labelWindow),
    )) {
      if (closed) {
        // After `</a>`: the text up to the next block element or hyperlink.
        if (token.kind === "text") after += token.value;
        else if (blockElements.has(token.name) || linkElements.has(token.name)) break;
        else after += " ";
        if (after.length > LINK_EXTRACTION_LIMITS.contextCharacters * 4) break;
        continue;
      }
      if (token.kind === "text") {
        text += token.value;
        continue;
      }
      // `</a>`, or another `<a>`, which ends this one.
      if (token.name === "a") {
        closed = true;
        if (token.kind === "start") break;
        continue;
      }
      if (token.kind === "start") {
        // The tokenizer skips the content of raw-text elements; inside a link, `title`,
        // `textarea` or `noscript` text may be what a reader sees, so it is unreadable.
        if (rawTextElements.has(token.name) && token.name !== "script" && token.name !== "style")
          return null;
        own.push(...labelValues(token.attributes));
        const src = token.name === "img" ? token.attributes.get("src") : undefined;
        if (src !== undefined) images.push(imageName(src));
      }
      text += " ";
    }
    if (!closed) return null;
    own.unshift(text);
  }
  if (own.some((label) => label.length > LINK_EXTRACTION_LIMITS.labelWindow)) return null;
  return {
    own: own.map(decodeLabel).filter(Boolean),
    images,
    before: tag.before.slice(-LINK_EXTRACTION_LIMITS.contextCharacters).trim(),
    after: decodeLabel(after).slice(0, LINK_EXTRACTION_LIMITS.contextCharacters),
  };
}

/** Each `<a>` and `<area>` hyperlink of an HTML part, in document order. */
export function* htmlAnchors(html: string): Generator<HtmlAnchor> {
  for (const tag of htmlLinkTags(html, true))
    yield { href: tag.href, labels: () => anchorLabels(html, tag) };
}

/** A URL written in plain text and the texts a reader sees for it. */
export interface TextLink {
  href: string;
  /** Read only when called: the rest of its own line, the two nearest non-empty lines
   * before it (nearest first) and the nearest one after it. `null` when one of them is
   * over 4,096 characters. */
  labels: () => { own: string; before: string[]; after: string[] } | null;
}

/** Each URL written in plain text, in document order. */
export function* textLinks(text: string): Generator<TextLink> {
  const lines = text.split(/\r?\n/u);
  // The nearest non-empty line before and after each line, computed once on first use.
  let previous: Int32Array | undefined;
  let next: Int32Array | undefined;
  const neighbours = () => {
    if (previous && next) return { previous, next };
    previous = new Int32Array(lines.length);
    next = new Int32Array(lines.length);
    let last = -1;
    for (let index = 0; index < lines.length; index++) {
      previous[index] = last;
      if (lines[index]!.trim() !== "") last = index;
    }
    last = -1;
    for (let index = lines.length - 1; index >= 0; index--) {
      next[index] = last;
      if (lines[index]!.trim() !== "") last = index;
    }
    return { previous, next };
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    for (const href of textUrls(line))
      yield {
        href,
        labels: () => {
          const { previous: above, next: below } = neighbours();
          const before: string[] = [];
          for (let back = above[index]!; back >= 0 && before.length < 2; back = above[back]!)
            before.push(lines[back]!);
          const after = below[index]! >= 0 ? [lines[below[index]!]!] : [];
          return [line, ...before, ...after].some(
            (item) => item.length > LINK_EXTRACTION_LIMITS.labelWindow,
          )
            ? null
            : { own: line.replace(href, " "), before, after };
        },
      };
  }
}

/**
 * Extract an indexed, deduplicated list of http(s) candidate URLs from text
 * bodies and HTML hyperlinks. Text URLs come first, then HTML ones, each in
 * document order. The result contains no other mail content.
 */
export function extractLinkCandidates(body: MailBody): LinkExtraction {
  const candidates: LinkCandidate[] = [];
  const byUrl = new Map<string, LinkCandidate>();
  let truncated = false;
  let tooLong = 0;
  const add = (raw: string, source: LinkSource) => {
    // Reject very long input before parsing; normalization can shorten it by
    // removing whitespace, userinfo and the fragment, so allow some slack.
    if (raw.length > LINK_EXTRACTION_LIMITS.urlLength * 4) {
      tooLong++;
      return;
    }
    const url = normalizeLinkUrl(raw);
    if (!url) return;
    const href = url.href;
    if (href.length > LINK_EXTRACTION_LIMITS.urlLength) {
      tooLong++;
      return;
    }
    const existing = byUrl.get(href);
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      return;
    }
    if (candidates.length >= LINK_EXTRACTION_LIMITS.candidates) {
      truncated = true;
      return;
    }
    const candidate = { index: candidates.length, url: href, sources: [source] };
    candidates.push(candidate);
    byUrl.set(href, candidate);
  };
  if (body.text) for (const raw of textUrls(body.text)) add(raw, "text");
  if (body.html) for (const raw of htmlHrefs(body.html)) add(raw, "html");
  return { candidates, truncated, tooLong };
}
