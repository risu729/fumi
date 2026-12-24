/**
 * Plain text from a stored HTML body (`derived/mime-v1/<sha256>/body-html/<sha256>`),
 * for reading mail that has no text/plain part. It keeps the text a reader sees,
 * image `alt` text and line breaks at block elements, and drops markup, link
 * targets, scripts, styles and the document head.
 *
 * A small tokenizer in the style of `htmlHrefs` in `link-extraction.ts`: comments
 * and raw-text elements are skipped, attribute values may be quoted or unquoted,
 * and character references are decoded with the full HTML table.
 *
 * Known gaps, rare in mail: text inside `svg` and `math` (such as `<text>`) is not
 * kept, and CSS such as `display:none` is not applied, so hidden text is kept.
 */
import { decodeHTML, decodeHTMLAttribute } from "entities/decode";

// Elements whose content is not markup and not shown. Their text is skipped up to the
// matching end tag. `noscript` is not among them: mail clients run no scripts, so its
// content is shown and parsed as markup.
export const rawTextElements = new Set([
  "script",
  "style",
  "iframe",
  "noembed",
  "noframes",
  "title",
]);
// Elements whose content is not markup but is shown as text: `xmp` literally,
// `textarea` with character references decoded, `plaintext` up to the end of input.
const shownRawTextElements = new Set(["xmp", "textarea", "plaintext"]);
// Markup that is never shown as text. Its content is skipped up to the end tag.
const hiddenElements = new Set(["template", "svg", "math"]);
// HTML start tags that end foreign content (`svg`, `math`) left open, as in the HTML
// parser ("breakout" elements).
const breakoutElements = new Set([
  "b",
  "big",
  "blockquote",
  "body",
  "br",
  "center",
  "code",
  "dd",
  "div",
  "dl",
  "dt",
  "em",
  "embed",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "hr",
  "i",
  "img",
  "li",
  "listing",
  "menu",
  "meta",
  "nobr",
  "ol",
  "p",
  "pre",
  "ruby",
  "s",
  "small",
  "span",
  "strong",
  "strike",
  "sub",
  "sup",
  "table",
  "tt",
  "u",
  "ul",
  "var",
]);
// Elements the HTML parser keeps in `<head>`. Any other start tag, or text that is
// not whitespace, ends a head whose end tag is missing.
const headElements = new Set([
  "base",
  "basefont",
  "bgsound",
  "link",
  "meta",
  "noscript",
  "noframes",
  "script",
  "style",
  "template",
  "title",
]);
// Elements that start and end on their own line.
const blockElements = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "caption",
  "center",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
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
  "summary",
  "table",
  "tbody",
  "tfoot",
  "thead",
  "tr",
  "ul",
]);
// Block elements set apart by an empty line.
const paragraphElements = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6"]);
const cellElements = new Set(["td", "th"]);
// Private-use markers for a block boundary and a paragraph boundary. Adjacent
// boundaries merge, so nested blocks do not stack empty lines.
const LINE = "\ue000";
const PARAGRAPH = "\ue001";
const boundary = (name: string) => (paragraphElements.has(name) ? PARAGRAPH : LINE);
/** Mail text never legitimately carries the boundary markers. */
const withoutMarkers = (value: string) => value.replace(/[\ue000\ue001]/gu, "");

/** An HTML start tag that ends open foreign content: a breakout element, or `font`
 * with `color`, `face` or `size`. */
function breaksOut(tag: Tag): boolean {
  return (
    breakoutElements.has(tag.name) ||
    (tag.name === "font" && ["color", "face", "size"].some((name) => tag.attributes.has(name)))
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

export interface Tag {
  name: string;
  end: boolean;
  selfClosing: boolean;
  attributes: Map<string, string>;
  /** Index just after `>`, or -1 when the input ends inside the tag. */
  next: number;
}

/** Read the tag that starts at `open` (`html[open] === "<"`), or null for text. */
export function readTag(html: string, open: number): Tag | null {
  const length = html.length;
  const end = html[open + 1] === "/";
  const nameStart = open + (end ? 2 : 1);
  if (!/[A-Za-z]/u.test(html[nameStart] ?? "")) return null;
  let cursor = nameStart;
  while (cursor < length && !isSpace(html[cursor]) && html[cursor] !== "/" && html[cursor] !== ">")
    cursor++;
  const name = html.slice(nameStart, cursor).toLowerCase();
  const attributes = new Map<string, string>();
  let selfClosing = false;
  while (cursor < length && html[cursor] !== ">") {
    const character = html[cursor] ?? "";
    if (isSpace(character) || character === "/") {
      selfClosing = character === "/" && html[cursor + 1] === ">";
      cursor++;
      continue;
    }
    const attributeStart = cursor;
    // An `=` that starts a name is part of it (HTML parse error recovery).
    cursor++;
    while (cursor < length) {
      const next = html[cursor] ?? "";
      if (isSpace(next) || next === "/" || next === ">" || next === "=") break;
      cursor++;
    }
    const attribute = html.slice(attributeStart, cursor).toLowerCase();
    let rawValue = "";
    let afterName = cursor;
    while (afterName < length && isSpace(html[afterName])) afterName++;
    if (html[afterName] === "=") {
      cursor = afterName + 1;
      while (cursor < length && isSpace(html[cursor])) cursor++;
      const quote = html[cursor];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, cursor + 1);
        rawValue = html.slice(cursor + 1, close === -1 ? length : close);
        cursor = close === -1 ? length : close + 1;
      } else {
        const valueStart = cursor;
        while (cursor < length && !isSpace(html[cursor]) && html[cursor] !== ">") cursor++;
        rawValue = html.slice(valueStart, cursor);
      }
    }
    if (!attributes.has(attribute)) attributes.set(attribute, rawValue);
  }
  return { name, end, selfClosing, attributes, next: cursor < length ? cursor + 1 : -1 };
}

/** ASCII letters in lower case only, which keeps every index equal to `html`. */
export const lowerAscii = (html: string) => html.replace(/[A-Z]+/gu, (run) => run.toLowerCase());

/**
 * The start of the end tag `</name` followed by whitespace, `/` or `>`, or -1; `lower` is
 * `lowerAscii(html)`.
 */
export function endTagIndex(html: string, lower: string, name: string, from: number): number {
  let close = lower.indexOf(`</${name}`, from);
  while (close !== -1) {
    const after = html[close + name.length + 2];
    if (after === undefined || isSpace(after) || after === "/" || after === ">") return close;
    close = lower.indexOf(`</${name}`, close + 2);
  }
  return -1;
}

/**
 * The visible text of `html`: a line break at each block element and `<br>`, an
 * empty line around paragraphs and headings and for two `<br>` in a row, and never
 * more than one empty line. Whitespace runs become one space; inside `<pre>` only the
 * line breaks are kept. Format characters such as zero-width spaces and soft hyphens
 * are removed.
 */
export function htmlToText(html: string): string {
  const length = html.length;
  const lower = lowerAscii(html);
  const out: string[] = [];
  let inHead = false;
  let hidden: string | null = null;
  let hiddenDepth = 0;
  let pre = 0;
  const text = (raw: string, decode = true) => {
    if (!raw) return;
    if (inHead) {
      if (!/[^\t\n\f\r ]/u.test(raw)) return;
      inHead = false;
    }
    if (hidden) return;
    const decoded = withoutMarkers(decode ? decodeHTML(raw) : raw);
    out.push(pre > 0 ? decoded.replace(/\r\n?/gu, "\n") : decoded.replace(/\s+/gu, " "));
  };
  let position = 0;
  while (position < length) {
    const open = html.indexOf("<", position);
    if (open === -1) {
      text(html.slice(position));
      break;
    }
    text(html.slice(position, open));
    if (html.startsWith("<!--", open)) {
      // From `open + 2`, so `<!-->` and `<!--->` are complete empty comments, as in HTML.
      const close = html.indexOf("-->", open + 2);
      if (close === -1) break;
      position = close + 3;
      continue;
    }
    const first = html[open + 1] ?? "";
    if (
      first === "!" ||
      first === "?" ||
      (first === "/" && !/[A-Za-z]/u.test(html[open + 2] ?? ""))
    ) {
      // Doctype or bogus comment.
      const close = html.indexOf(">", open + 2);
      if (close === -1) break;
      position = close + 1;
      continue;
    }
    const tag = readTag(html, open);
    if (!tag) {
      text("<");
      position = open + 1;
      continue;
    }
    // A tag cut off by the end of input is dropped, as in HTML.
    if (tag.next === -1) break;
    position = tag.next;
    const { name } = tag;
    // Inside `svg` and `math` these are ordinary elements, not raw text.
    const foreign = hidden === "svg" || hidden === "math";
    if (!tag.end && !foreign && (rawTextElements.has(name) || shownRawTextElements.has(name))) {
      if (inHead && !headElements.has(name)) inHead = false;
      const close = name === "plaintext" ? -1 : endTagIndex(html, lower, name, position);
      if (shownRawTextElements.has(name)) {
        // `xmp` and `plaintext` are blocks; `textarea` is inline.
        const edge = name === "textarea" ? " " : LINE;
        out.push(edge);
        text(html.slice(position, close === -1 ? length : close), name === "textarea");
        out.push(edge);
      }
      if (close === -1) break;
      position = close;
      continue;
    }
    if (hidden) {
      const closing = name === hidden;
      if (closing) hiddenDepth += tag.end ? -1 : tag.selfClosing && hidden !== "template" ? 0 : 1;
      else if (!tag.end && hidden !== "template" && breaksOut(tag)) hiddenDepth = 0;
      if (hiddenDepth > 0) continue;
      hidden = null;
      // The end tag itself; a breakout start tag is handled below.
      if (closing) continue;
    }
    if (tag.end) {
      if (name === "head") inHead = false;
      else if (name === "pre") pre = Math.max(0, pre - 1);
      if (blockElements.has(name)) out.push(boundary(name));
      else if (cellElements.has(name)) out.push(" ");
      continue;
    }
    if (name === "head") {
      inHead = true;
      continue;
    }
    if (inHead && !headElements.has(name)) inHead = false;
    if (hiddenElements.has(name)) {
      // HTML ignores `/>` on `template`; only foreign elements (`svg`, `math`) close with it.
      if (name === "template" || !tag.selfClosing) {
        hidden = name;
        hiddenDepth = 1;
      }
      continue;
    }
    if (inHead) continue;
    if (name === "pre") pre++;
    if (name === "br") out.push("\n");
    else if (blockElements.has(name)) out.push(boundary(name));
    else if (cellElements.has(name)) out.push(" ");
    else if (name === "img") {
      const alt = withoutMarkers(decodeHTMLAttribute(tag.attributes.get("alt") ?? "")).trim();
      if (alt) out.push(` ${alt.replace(/\s+/gu, " ")} `);
    }
  }
  return out
    .join("")
    .replace(/[\p{Cf}\u034f]/gu, "")
    .replace(/[^\S\n]+/gu, " ")
    .replace(/ ?(?:[\n\ue000\ue001] ?)+/gu, (run) =>
      run.includes(PARAGRAPH) || run.split("\n").length > 2 ? "\n\n" : "\n",
    )
    .trim();
}
