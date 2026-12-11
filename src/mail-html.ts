// A mail's HTML for the web client's mail page (ADR 0013): cleaned on the Worker against
// an allow-list and served as its own document, with its own policy, inside a frame that
// runs no scripts. The policy and the frame stop scripts, remote loads and forms even if
// the cleaner misses something; the cleaner alone decides which links stay and how they
// open, and keeps no link to fumi's own host. docs/web-client.md has the rules.
import { decodeHTMLAttribute } from "entities/decode";
import { MAIL_IMAGE_PATH, proxiedImage, proxiedStyle, trackingImage } from "./mail-image.ts";

/**
 * Elements removed with their content. The content of each is not markup to a parser
 * (`script`, `xmp`, `textarea`, `title`, `noscript` in a frame that runs no scripts…),
 * would be hidden, or is a page, object or form control of its own. Unwrapping these
 * would let their text become markup in the frame, past the cleaner.
 */
const REMOVED = new Set([
  "script",
  "noscript",
  "template",
  "xmp",
  "plaintext",
  "textarea",
  "title",
  "iframe",
  "frame",
  "frameset",
  "noembed",
  "noframes",
  "object",
  "embed",
  "applet",
  "param",
  "select",
  "datalist",
  "audio",
  "video",
  "canvas",
  "dialog",
]);

/**
 * Elements kept with their allowed attributes. Any other element, also one fumi does not
 * know (`o:p`, `custom-element`, `form`, `button`, `marquee`), is unwrapped: its tags
 * go and its content stays, cleaned the same way.
 */
const ELEMENTS = new Set([
  "html",
  "head",
  "body",
  "style",
  "a",
  "abbr",
  "address",
  "article",
  "aside",
  "b",
  "bdi",
  "bdo",
  "big",
  "blockquote",
  "br",
  "caption",
  "center",
  "cite",
  "code",
  "col",
  "colgroup",
  "dd",
  "del",
  "details",
  "dfn",
  "div",
  "dl",
  "dt",
  "em",
  "fieldset",
  "figcaption",
  "figure",
  "font",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "i",
  "img",
  "ins",
  "kbd",
  "label",
  "legend",
  "li",
  "main",
  "mark",
  "nav",
  "ol",
  "p",
  "pre",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "section",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "tt",
  "u",
  "ul",
  "var",
  "wbr",
]);

/**
 * Attributes kept on any kept element, besides `aria-*` and `data-*`. None of them names
 * a URL or runs anything.
 */
const ATTRIBUTES = new Set([
  "abbr",
  "align",
  "alt",
  "axis",
  "bgcolor",
  "border",
  "bordercolor",
  "cellpadding",
  "cellspacing",
  "char",
  "charoff",
  "class",
  "clear",
  "color",
  "cols",
  "colspan",
  "compact",
  "datetime",
  "dir",
  "face",
  "frame",
  "headers",
  "height",
  "hidden",
  "hspace",
  "id",
  "lang",
  "name",
  "noshade",
  "nowrap",
  "open",
  "reversed",
  "role",
  "rows",
  "rowspan",
  "rules",
  "scope",
  "size",
  "span",
  "start",
  "style",
  "summary",
  "title",
  "translate",
  "type",
  "valign",
  "value",
  "vspace",
  "width",
  "xml:lang",
]);
const keptAttribute = (name: string) =>
  ATTRIBUTES.has(name) || /^(?:aria|data)-[a-z0-9_.-]+$/.test(name);

/**
 * `href` of a link that stays: mail, a phone number, a place in the mail itself, or the
 * web on another host than fumi's own.
 */
function keptHref(value: string, ownHost: string): string | null {
  // `#top`: moves within the frame's own document.
  if (/^#[^\s"'<>]*$/.test(value.trim())) return value.trim();
  let url: URL;
  try {
    // No base: a relative link has nothing to be relative to.
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol === "mailto:" || url.protocol === "tel:") return url.href;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // `fumi.example.` is the same host as `fumi.example`.
  if (withoutRootDot(url.host) === withoutRootDot(ownHost)) return null;
  return url.href;
}
const withoutRootDot = (host: string) => host.toLowerCase().replace(/\.(?=:\d+$|$)/, "");

/**
 * `src` of an image that stays: one written into the mail itself, or a remote one
 * requested through fumi (ADR 0015).
 */
function keptSrc(value: string, ownHost: string): string | null {
  const src = value.trim();
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]*$/i.test(src)) return src;
  return proxiedImage(src, ownHost);
}

/** Elements whose `background` attribute names an image, as old mail layouts use it. */
const BACKGROUND = new Set(["body", "table", "tr", "td", "th"]);

/**
 * Shown before the mail: a white page in the frame whatever the app's colour scheme,
 * since mail is written for one, and long words wrapped instead of widening the frame.
 */
const PREFACE = `<!DOCTYPE html><meta charset="utf-8"><style>:root{color-scheme:light;background:#fff;color:#000}body{margin:0;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>`;

/**
 * The mail's HTML with only allowed elements and attributes. `ownHost` is the host of
 * fumi's own origin, whose links are removed: a navigation from the frame counts as
 * same-origin. Throws when HTMLRewriter cannot parse the document.
 */
export async function cleanMailHtml(html: string, ownHost: string): Promise<string> {
  const rewriter = new HTMLRewriter()
    // The mail's own doctype stays: after the preface's, a parser ignores it.
    .onDocument({
      comments(comment) {
        comment.remove();
      },
      // HTMLRewriter passes a `<` it reads as text through as it is: in `<<!---->img`,
      // removing the comment would join the two into a tag that no handler saw. Text
      // never holds a raw `<` here, so nothing that is removed or unwrapped can make one.
      // In `style` it is `&lt;` literally, which only spoils the rule that has it.
      text(text) {
        if (text.text.includes("<"))
          text.replace(text.text.replaceAll("<", "&lt;"), { html: true });
      },
    })
    .on("*", {
      element(element) {
        const name = element.tagName.toLowerCase();
        // `svg` and `math` with all they hold: their parsing rules differ from HTML's.
        if (element.namespaceURI !== "http://www.w3.org/1999/xhtml" || REMOVED.has(name)) {
          element.remove();
          return;
        }
        if (!ELEMENTS.has(name)) {
          element.removeAndKeepContent();
          return;
        }
        // Copied first: removing while iterating would skip attributes.
        const attributes = [...element.attributes];
        if (name === "img") {
          // An image plainly there to report the opening goes, before anything asks
          // for it (ADR 0015).
          const decoded = new Map(
            attributes.map(([attribute = "", value = ""]) => [
              attribute.toLowerCase(),
              decodeHTMLAttribute(value),
            ]),
          );
          const src = decoded.get("src");
          if (src !== undefined && !src.trim().startsWith("data:") && trackingImage(decoded, src)) {
            element.remove();
            return;
          }
        }
        for (const [attribute = "", value = ""] of attributes) {
          const lower = attribute.toLowerCase();
          if (name === "a" && lower === "href") {
            // HTMLRewriter gives the value as written; a browser decodes its character
            // references (`&sol;`, `&commat;`) before it reads the URL. setAttribute
            // escapes quotes but not `&`.
            const href = keptHref(decodeHTMLAttribute(value), ownHost);
            if (href === null) element.removeAttribute(attribute);
            else element.setAttribute(attribute, href.replaceAll("&", "&amp;"));
          } else if (
            (name === "img" && lower === "src") ||
            (BACKGROUND.has(name) && lower === "background")
          ) {
            const src = keptSrc(decodeHTMLAttribute(value), ownHost);
            if (src === null) element.removeAttribute(attribute);
            else element.setAttribute(attribute, src.replaceAll("&", "&amp;"));
          } else if (lower === "style" && /url\s*\(/i.test(decodeHTMLAttribute(value))) {
            // Images in inline CSS go through fumi too; the frame's policy refuses any
            // that this misses.
            const style = proxiedStyle(decodeHTMLAttribute(value), ownHost);
            element.setAttribute(attribute, style.replaceAll("&", "&amp;"));
          } else if (!keptAttribute(lower)) element.removeAttribute(attribute);
        }
        if (name === "a" && !element.getAttribute("href")?.startsWith("#")) {
          // Every other link opens outside the frame, and tells the site nothing of fumi.
          element.setAttribute("target", "_blank");
          element.setAttribute("rel", "noopener noreferrer");
        }
      },
    });
  return PREFACE + (await rewriter.transform(new Response(html)).text());
}

const escapeText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The text body as a document, for a mail whose HTML could not be cleaned. */
export function textDocument(text: string): string {
  return `${PREFACE}<pre style="white-space:pre-wrap;font:15px/1.6 system-ui,sans-serif;margin:0">${escapeText(text)}</pre>`;
}

/**
 * The mail document's headers (ADR 0013). Images come only from the mail itself and
 * from fumi's image route on `origin` (ADR 0015).
 */
export function mailDocumentHeaders(origin: string): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      `img-src data: ${origin}${MAIL_IMAGE_PATH}`,
      "form-action 'none'",
      "base-uri 'none'",
      "frame-ancestors 'self'",
      "sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox",
    ].join("; "),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
}
