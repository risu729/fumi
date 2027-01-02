// A mail's HTML for the web client's mail page (ADR 0013): cleaned on the Worker against
// an allow-list and served as its own document, with its own policy, inside a frame that
// runs no scripts. The policy and the frame stop scripts, remote loads and forms even if
// the cleaner misses something; the cleaner alone decides which links stay and how they
// open, and keeps no link to fumi's own host. docs/web-client.md has the rules.
import { decodeHTMLAttribute } from "entities/decode";
import {
  DATA_IMAGE,
  DIRECT_IMAGES,
  directImage,
  imageKey,
  MAIL_IMAGE_LIMITS,
  imagesInStyle,
  inlinePart,
  mailImagePrefix,
  mailInlinePrefix,
  remoteImage,
  trackingAddress,
  trackingImage,
} from "./mail-image.ts";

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

/** Where the cleaner writes a mail's remote images, and the addresses it found. */
interface Images {
  mailId: string;
  /** Address by key, for the image route (ADR 0016). */
  found: Map<string, string>;
  /** The mail's image parts by Content-ID, for `cid:` images (ADR 0013). */
  inline: ReadonlyMap<string, number>;
  remote: RemoteImages;
  /** Keys of images whose senders refused fumi; those that look shared load directly. */
  refused: ReadonlySet<string>;
  /** Addresses the frame asks their senders for itself. */
  direct: Set<string>;
}

/**
 * How a frame shows remote images (ADR 0019 decision 5): `load` through fumi's route,
 * `held` not at all (a mail treated as spam, or one whose stored images R2 has deleted), or,
 * after the owner asked for them, through paths marked `?shown` that the route asks for
 * then: `shown` for spam, whose senders are never asked by the browser itself, and `again`
 * for deleted ones.
 */
export type RemoteImages = "load" | "held" | "shown" | "again";

/** Marks an image path of a held mail's frame that the owner asked to show. */
export const SHOWN_IMAGE = "shown";

/** fumi's path for a remote image, or null when the address stays out (ADR 0016). */
async function imagePath(value: string, ownHost: string, images: Images): Promise<string | null> {
  if (/^\s*cid:/i.test(value)) {
    const part = inlinePart(value, images.inline);
    return part === null ? null : mailInlinePrefix(images.mailId) + part;
  }
  const address = remoteImage(value, ownHost);
  // Also for a style's or a table's image, which the image rules do not see.
  if (address === null || trackingAddress(address)) return null;
  if (images.remote === "held") return null;
  const key = await imageKey(address);
  if (
    images.remote !== "shown" &&
    images.refused.has(key) &&
    directImage(address) &&
    (images.direct.has(address) || images.direct.size < DIRECT_IMAGES.perFrame)
  ) {
    images.direct.add(address);
    return address;
  }
  images.found.set(key, address);
  return mailImagePrefix(images.mailId) + key + (images.remote === "load" ? "" : `?${SHOWN_IMAGE}`);
}

/** `src` of an image that stays: one written into the mail itself, or a remote one. */
async function keptSrc(value: string, ownHost: string, images: Images): Promise<string | null> {
  const src = value.trim();
  return DATA_IMAGE.test(src) ? src : imagePath(src, ownHost, images);
}

/** Elements whose `background` attribute names an image, as old mail layouts use it. */
const BACKGROUND = new Set(["body", "table", "tr", "td", "th"]);

/**
 * Shown before the mail: a white page, since mail is written for one (the mail page's
 * script recolours it in the dark scheme, web/mail-dark.ts), long words wrapped instead
 * of widening the frame, and Gmail's text where the mail names none (Arial or the
 * system's sans-serif, not the browser's serif, on the root, where any rule of the mail
 * overrides it; `small`, 13 px, on the body, which keeps `rem` at 16 px; owner,
 * 2026-12-12 09:57 UTC).
 */
const PREFACE = `<!DOCTYPE html><meta charset="utf-8"><style>:root{color-scheme:light;background:#fff;color:#000}html{font-family:Arial,Helvetica,sans-serif}body{margin:0;overflow-wrap:anywhere;font-size:small}img{max-width:100%;height:auto}</style>`;

export interface CleanMail {
  document: string;
  /** The remote images the document names, address by key (ADR 0016). */
  images: Map<string, string>;
  /** The addresses it asks their senders for, for `mailDocumentHeaders`. */
  direct: string[];
}

/**
 * The indexes of the image parts the mail's frame shows by `cid:`: the parts the cleaned
 * document loads from fumi's inline route, read from its output as the frame gets it. The
 * mail page does not list these again as attachments (owner, 2026-12-11 17:05 UTC). No
 * host is given: fumi's own host decides only which links and remote images stay, and
 * neither is read here. Throws as `cleanMailHtml` does.
 */
export async function partsShownInFrame(
  html: string,
  mailId: string,
  inline: ReadonlyMap<string, number>,
): Promise<Set<number>> {
  const shown = new Set<number>();
  if (inline.size === 0) return shown;
  const { document } = await cleanMailHtml(html, "", mailId, inline);
  const prefix = mailInlinePrefix(mailId);
  for (let at = document.indexOf(prefix); at !== -1; at = document.indexOf(prefix, at + 1)) {
    const index = /^\d+/.exec(document.slice(at + prefix.length, at + prefix.length + 8));
    if (index) shown.add(Number(index[0]));
  }
  return shown;
}

/**
 * The mail's HTML with only allowed elements and attributes, and the remote images it
 * names. `ownHost` is the host of fumi's own origin, whose links are removed: a
 * navigation from the frame counts as same-origin. `mailId` names the mail in its image
 * paths; `inline` holds its image parts by Content-ID, which `cid:` images name; `remote`
 * says whether remote images get paths; `refused` holds the keys of images whose senders
 * refused fumi, which the frame loads itself when they look shared. Throws when
 * HTMLRewriter cannot parse the document.
 */
export async function cleanMailHtml(
  html: string,
  ownHost: string,
  mailId: string,
  inline: ReadonlyMap<string, number> = new Map(),
  remote: RemoteImages = "load",
  refused: ReadonlySet<string> = new Set(),
): Promise<CleanMail> {
  const images: Images = {
    mailId,
    found: new Map(),
    inline,
    remote,
    refused,
    direct: new Set(),
  };
  /**
   * What an allowed element keeps of one attribute, as setAttribute writes it (it
   * escapes quotes but not `&`), or null to drop it. A URL is checked as a browser
   * reads it: decoded from its character references (`&sol;`, `&commat;`).
   */
  async function kept(
    name: string,
    attribute: string,
    value: string,
    quiet: boolean,
  ): Promise<string | null> {
    if (name === "a" && attribute === "href")
      return keptHref(decodeHTMLAttribute(value), ownHost)?.replaceAll("&", "&amp;") ?? null;
    if (
      (name === "img" && attribute === "src") ||
      (BACKGROUND.has(name) && attribute === "background")
    )
      return (
        (await keptSrc(decodeHTMLAttribute(value), ownHost, images))?.replaceAll("&", "&amp;") ??
        null
      );
    if (attribute === "style" && /url\s*\(/i.test(decodeHTMLAttribute(value)))
      // Images in inline CSS go through fumi too; the frame's policy refuses any that
      // this misses, unless it names one of this mail's image paths (ADR 0016).
      return (
        await imagesInStyle(decodeHTMLAttribute(value), async (address) =>
          quiet ? null : imagePath(address, ownHost, images),
        )
      ).replaceAll("&", "&amp;");
    return keptAttribute(attribute) ? value : null;
  }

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
      async element(element) {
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
        // Copied first: removing while iterating would skip attributes. A browser keeps
        // the first of two attributes with one name, so the cleaner reads that one.
        const attributes = [...element.attributes].map(
          ([attribute = "", value = ""]) => [attribute, value] as const,
        );
        const first = new Map<string, string>();
        for (const [attribute, value] of attributes)
          if (!first.has(attribute.toLowerCase())) first.set(attribute.toLowerCase(), value);
        // An image plainly there to report the opening goes, before anything asks for it
        // (ADR 0016). One whose source is in the mail (or that has none) reports nothing
        // and stays, but asks for no remote image of its style either.
        let quiet = false;
        if (name === "img") {
          const decoded = new Map(
            [...first].map(([attribute, value]) => [attribute, decodeHTMLAttribute(value)]),
          );
          const src = decoded.get("src");
          const local = src === undefined || /^\s*(?:data|cid):/i.test(src);
          if (trackingImage(decoded, local ? "" : src)) {
            if (!local) {
              element.remove();
              return;
            }
            quiet = true;
          }
        }
        const decided = new Map(
          await Promise.all(
            [...first].map(
              async ([attribute, value]) =>
                [attribute, await kept(name, attribute, value, quiet)] as const,
            ),
          ),
        );
        if (first.size === attributes.length) {
          for (const [attribute, value] of attributes) {
            const result = decided.get(attribute.toLowerCase()) ?? null;
            if (result === null) element.removeAttribute(attribute);
            else if (result !== value) element.setAttribute(attribute, result);
          }
        } else {
          // Every copy goes, then the first one's value is written once.
          for (const [attribute] of attributes)
            for (let left = attributes.length; left > 0 && element.hasAttribute(attribute); left--)
              element.removeAttribute(attribute);
          for (const [attribute, result] of decided)
            if (result !== null) element.setAttribute(attribute, result);
        }
        if (name === "img" && /^(?:\/|https:)/.test(element.getAttribute("src") ?? ""))
          // A remote image is asked for when it is about to be seen.
          element.setAttribute("loading", "lazy");
        if (name === "a" && !element.getAttribute("href")?.startsWith("#")) {
          // Every other link opens outside the frame, and tells the site nothing of fumi.
          element.setAttribute("target", "_blank");
          element.setAttribute("rel", "noopener noreferrer");
        }
      },
    });
  const document = PREFACE + (await rewriter.transform(new Response(html)).text());
  // HTMLRewriter runs handlers inside an element it removes too, so an image in a
  // removed `object` or `svg` was given a key: only the keys the document names stay.
  const named = new Set<string>();
  const direct = new Set<string>();
  const prefix = mailImagePrefix(mailId);
  const collect = (value: string | null) => {
    if (value === null) return;
    for (let at = value.indexOf(prefix); at >= 0; at = value.indexOf(prefix, at + 1)) {
      const key = value.slice(at + prefix.length, at + prefix.length + 32);
      // Only so many are served for one mail: each one is a fetch from its sender.
      if (named.size < MAIL_IMAGE_LIMITS.perMail) named.add(key);
    }
    for (const address of images.direct) if (value.includes(address)) direct.add(address);
  };

  await new HTMLRewriter()
    .on("[src], [background], [style]", {
      element(element) {
        for (const attribute of ["src", "background", "style"])
          collect(element.getAttribute(attribute));
      },
    })
    .transform(new Response(document))
    .text();
  return {
    document,
    images: new Map([...images.found].filter(([key]) => named.has(key))),
    direct: [...direct],
  };
}

const escapeText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The text body as a document, for a mail whose HTML could not be cleaned. */
export function textDocument(text: string): string {
  return `${PREFACE}<pre style="white-space:pre-wrap;font:15px/1.6 system-ui,sans-serif;margin:0">${escapeText(text)}</pre>`;
}

/**
 * The mail document's headers (ADR 0013). Images come only from the mail itself and
 * from fumi's route for this mail's remote images on `origin` (ADR 0016), and from the
 * exact `direct` addresses, whose senders refused fumi.
 */
export function mailDocumentHeaders(
  origin: string,
  mailId: string,
  remote: RemoteImages = "load",
  direct: readonly string[] = [],
): Record<string, string> {
  // A held frame may load the mail's own parts only, whatever its style sheet names.
  const remoteSource = remote === "held" ? "" : ` ${origin}${mailImagePrefix(mailId)}`;
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      ["img-src", `data:${remoteSource}`, `${origin}${mailInlinePrefix(mailId)}`, ...direct].join(
        " ",
      ),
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
