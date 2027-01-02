// The logo half of the BIMI check (ADR 0018, docs/bimi.md): an SVG Tiny PS logo, from a
// mark certificate or from a record's `l=`, read by a strict XML reader of fumi's own,
// checked against an allow-list, written out again from the checked tree, and drawn
// into a PNG. Only the PNG is ever served, so no difference between this reader and a
// browser's can let content through, and ADR 0016's "never SVG" stands.

import { Resvg, initWasm } from "@resvg/resvg-wasm";
import wasm from "@resvg/resvg-wasm/index_bg.wasm";

export const BIMI_LOGO_LIMITS = {
  /** The PNG's width and height.
   * From: the largest that a page shows, 64 CSS pixels, on a screen with four pixels for each. */
  pngSize: 256,
  /** How deep the elements of the SVG may nest.
   * Choice: a drawing nests a few groups, and the parser calls itself for each. */
  depth: 32,
  /** Elements of the SVG. From: 32 KB hold no more than that at 8 bytes each. */
  elements: 4096,
  /** Elements a logo may draw once every `use` is expanded: a cap on the rendering cost.
   * Choice: a logo has some dozen shapes. */
  nodes: 2000,
} as const;

export type LogoFailure =
  | "logo_not_svg"
  | "logo_not_tiny_ps"
  | "logo_unsafe"
  | "logo_too_complex"
  | "logo_render";

interface Element {
  name: string;
  attributes: [string, string][];
  children: (Element | string)[];
}

class Rejected extends Error {
  readonly reason: LogoFailure;
  constructor(reason: LogoFailure) {
    super(reason);
    this.reason = reason;
  }
}

/** Elements of SVG Tiny 1.2 a logo may use; any other is dropped with its content. */
const ELEMENTS = new Set([
  "svg",
  "title",
  "desc",
  "g",
  "defs",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "linearGradient",
  "radialGradient",
  "stop",
  "solidColor",
  "use",
]);
/** Elements whose presence rejects the logo: they run code, load content or animate. */
const FORBIDDEN = new Set([
  "script",
  "foreignObject",
  "image",
  "video",
  "audio",
  "iframe",
  "animation",
  "animate",
  "animateColor",
  "animateMotion",
  "animateTransform",
  "set",
  "discard",
  "handler",
  "listener",
  "style",
  "a",
  "switch",
  "font",
  "font-face",
  "prefetch",
]);
/** Attributes kept; any other is dropped. Event attributes (`on…`) reject the logo. */
const ATTRIBUTES = new Set([
  "id",
  "version",
  "baseProfile",
  "xmlns",
  "xmlns:xlink",
  "viewBox",
  "preserveAspectRatio",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "fx",
  "fy",
  "d",
  "points",
  "transform",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-opacity",
  "opacity",
  "color",
  "display",
  "visibility",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "offset",
  "stop-color",
  "stop-opacity",
  "solid-color",
  "solid-opacity",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "text-anchor",
  "xml:space",
  "href",
  "xlink:href",
]);
const NAME = /^[A-Za-z_][\w.:-]*$/;
const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** Text with only the predefined and numeric references, decoded; throws on any other. */
function decodeText(text: string): string {
  return text.replace(/&([^;\s&]{0,10});/g, (_, reference: string) => {
    if (reference in ENTITIES) return ENTITIES[reference]!;
    const numeric = /^#(?:x([0-9a-f]{1,6})|([0-9]{1,7}))$/i.exec(reference);
    const code = numeric ? Number.parseInt(numeric[1] ?? numeric[2]!, numeric[1] ? 16 : 10) : -1;
    if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
      throw new Rejected("logo_unsafe");
    return String.fromCodePoint(code);
  });
}

/** A strict reader of the XML a logo is written in; throws on DTDs, entities, PIs, CDATA. */
function parseXml(source: string): Element {
  let index = 0;
  let count = 0;
  const skipSpace = () => {
    while (/\s/.test(source[index] ?? "")) index++;
  };
  // The XML declaration only, at the very start (after a byte order mark).
  if (source.startsWith("﻿")) index = 1;
  if (source.startsWith("<?xml", index)) {
    const end = source.indexOf("?>", index);
    if (end === -1 || !/^<\?xml\s[^<>]*$/.test(source.slice(index, end)))
      throw new Rejected("logo_not_svg");
    index = end + 2;
  }
  const skipMisc = () => {
    for (;;) {
      skipSpace();
      if (source.startsWith("<!--", index)) {
        const end = source.indexOf("-->", index + 4);
        if (end === -1) throw new Rejected("logo_not_svg");
        index = end + 3;
      } else if (source.startsWith("<!", index) || source.startsWith("<?", index)) {
        throw new Rejected("logo_unsafe");
      } else return;
    }
  };
  const element = (depth: number): Element => {
    if (depth > BIMI_LOGO_LIMITS.depth || ++count > BIMI_LOGO_LIMITS.elements)
      throw new Rejected("logo_unsafe");
    const nameMatch = /^<([A-Za-z_][\w.:-]*)/.exec(source.slice(index, index + 200));
    if (!nameMatch) throw new Rejected("logo_not_svg");
    const node: Element = { name: nameMatch[1]!, attributes: [], children: [] };
    index += nameMatch[0].length;
    const seen = new Set<string>();
    for (;;) {
      skipSpace();
      if (source.startsWith("/>", index)) {
        index += 2;
        return node;
      }
      if (source[index] === ">") {
        index++;
        break;
      }
      const attribute = /^([A-Za-z_][\w.:-]*)\s*=\s*("([^"<]*)"|'([^'<]*)')/.exec(
        source.slice(index, index + 64 * 1024),
      );
      if (!attribute) throw new Rejected("logo_not_svg");
      const name = attribute[1]!;
      if (seen.has(name)) throw new Rejected("logo_not_svg");
      seen.add(name);
      node.attributes.push([name, decodeText(attribute[3] ?? attribute[4] ?? "")]);
      index += attribute[0].length;
    }
    for (;;) {
      const next = source.indexOf("<", index);
      if (next === -1) throw new Rejected("logo_not_svg");
      if (next > index) node.children.push(decodeText(source.slice(index, next)));
      index = next;
      if (source.startsWith("</", index)) {
        const close = /^<\/([A-Za-z_][\w.:-]*)\s*>/.exec(source.slice(index, index + 200));
        if (!close || close[1] !== node.name) throw new Rejected("logo_not_svg");
        index += close[0].length;
        return node;
      }
      if (source.startsWith("<!--", index)) {
        const end = source.indexOf("-->", index + 4);
        if (end === -1) throw new Rejected("logo_not_svg");
        index = end + 3;
        continue;
      }
      if (source.startsWith("<!", index) || source.startsWith("<?", index))
        throw new Rejected("logo_unsafe");
      node.children.push(element(depth + 1));
    }
  };
  skipMisc();
  const root = element(0);
  skipMisc();
  if (index !== source.length) throw new Rejected("logo_not_svg");
  return root;
}

/** Drops what is not allowed; throws on what makes the logo unsafe. */
function clean(node: Element, root: boolean): Element | null {
  if (FORBIDDEN.has(node.name)) throw new Rejected("logo_unsafe");
  if (!ELEMENTS.has(node.name) || (node.name === "svg" && !root)) return null;
  const attributes: [string, string][] = [];
  for (const [name, value] of node.attributes) {
    if (/^on/i.test(name)) throw new Rejected("logo_unsafe");
    if (!ATTRIBUTES.has(name)) continue;
    // A namespace is set on the root only: a child cannot leave SVG.
    if ((name === "xmlns" || name === "xmlns:xlink") && !root) continue;
    // Only references inside the logo; a value naming anything else is dropped.
    if (name === "href" || name === "xlink:href") {
      if (/^#[A-Za-z_][\w.:-]*$/.test(value)) attributes.push([name, value]);
      continue;
    }
    // No address of any kind in a kept value (`url(#id)` paints are allowed).
    if (/url\(\s*(?!#)|[<>]|javascript:|data:/i.test(value)) continue;
    attributes.push([name, value]);
  }
  const children: (Element | string)[] = [];
  for (const child of node.children) {
    if (typeof child === "string") {
      if (
        node.name === "title" ||
        node.name === "desc" ||
        node.name === "text" ||
        node.name === "tspan"
      )
        children.push(child);
      continue;
    }
    const kept = clean(child, false);
    if (kept) children.push(kept);
  }
  return { name: node.name, attributes, children };
}

/**
 * Throws unless the elements drawn, with every `use` expanded, stay within
 * `BIMI_LOGO_LIMITS.nodes`: a few hundred bytes of nested `use` can otherwise make the
 * renderer draw millions of shapes.
 */
function checkExpandedSize(root: Element) {
  const byId = new Map<string, Element>();
  const index = (node: Element) => {
    const id = node.attributes.find(([name]) => name === "id")?.[1];
    if (id !== undefined && !byId.has(id)) byId.set(id, node);
    for (const child of node.children) if (typeof child !== "string") index(child);
  };
  index(root);
  const sizes = new Map<Element, number>();
  const open = new Set<Element>();
  const size = (node: Element): number => {
    const known = sizes.get(node);
    if (known !== undefined) return known;
    if (open.has(node)) throw new Rejected("logo_too_complex");
    open.add(node);
    let total = 1;
    for (const child of node.children) if (typeof child !== "string") total += size(child);
    if (node.name === "use") {
      const href = node.attributes.find(([name]) => name === "href" || name === "xlink:href");
      const target = href && byId.get(href[1].slice(1));
      if (target) total += size(target);
    }
    open.delete(node);
    if (total > BIMI_LOGO_LIMITS.nodes) throw new Rejected("logo_too_complex");
    sizes.set(node, total);
    return total;
  };
  size(root);
}

const escapeText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const escapeAttribute = (text: string) => escapeText(text).replaceAll('"', "&quot;");

function serialize(node: Element): string {
  const attributes = node.attributes
    .map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`)
    .join("");
  const children = node.children
    .map((child) => (typeof child === "string" ? escapeText(child) : serialize(child)))
    .join("");
  return `<${node.name}${attributes}>${children}</${node.name}>`;
}

/**
 * The logo, checked and written out again: an `svg` root in the SVG namespace with
 * `baseProfile="tiny-ps"` and a `title` child (SVG Tiny PS), nothing that runs code,
 * loads content or animates.
 */
export function checkTinyPs(
  bytes: Uint8Array,
): { ok: true; svg: string } | { ok: false; reason: LogoFailure } {
  try {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    } catch {
      throw new Rejected("logo_not_svg");
    }
    const root = parseXml(text);
    if (root.name !== "svg") throw new Rejected("logo_not_svg");
    const attributes = new Map(root.attributes);
    if (attributes.get("xmlns") !== "http://www.w3.org/2000/svg")
      throw new Rejected("logo_not_svg");
    if (attributes.get("baseProfile") !== "tiny-ps") throw new Rejected("logo_not_tiny_ps");
    if (!root.children.some((child) => typeof child !== "string" && child.name === "title"))
      throw new Rejected("logo_not_tiny_ps");
    const cleaned = clean(root, true)!;
    if (!NAME.test(cleaned.name)) throw new Rejected("logo_not_svg");
    checkExpandedSize(cleaned);
    return { ok: true, svg: serialize(cleaned) };
  } catch (error) {
    if (error instanceof Rejected) return { ok: false, reason: error.reason };
    return { ok: false, reason: "logo_not_svg" };
  }
}

let ready: Promise<void> | null = null;

/**
 * The checked SVG drawn into a PNG whose longer side is BIMI_LOGO_LIMITS.pngSize (a square logo
 * gives 256 × 256), so a tall or wide `viewBox` cannot make a huge picture.
 */
export async function renderLogo(svg: string): Promise<Uint8Array | null> {
  ready ??= initWasm(wasm).catch((error: unknown) => {
    ready = null;
    throw error;
  });
  await ready;
  const font = { loadSystemFonts: false };
  try {
    // Its own size first, to pick the side to fit; resvg reads no file or address.
    const measured = new Resvg(svg, { fitTo: { mode: "original" }, font });
    const { width, height } = measured;
    measured.free();
    if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height)))
      return null;
    const resvg = new Resvg(svg, {
      fitTo: { mode: width >= height ? "width" : "height", value: BIMI_LOGO_LIMITS.pngSize },
      font,
    });
    try {
      const image = resvg.render();
      const png = image.asPng();
      image.free();
      return png.byteLength > 0 ? png : null;
    } finally {
      resvg.free();
    }
  } catch {
    return null;
  }
}
