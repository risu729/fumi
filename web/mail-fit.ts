/**
 * Fitting a mail's HTML to the width of its frame, so the mail never scrolls sideways
 * in it (owner, 2026-12-12 04:43 UTC). Mail written for a fixed width (a 600 px
 * newsletter table, two 292 px columns) cannot be reflowed safely, so the frame's
 * document is laid out at that width and scaled down until it fits, as mail apps do. A line that only stays long
 * because the mail keeps it from wrapping (`white-space: pre` or `nowrap`), or because
 * of a very long word, is let wrap first, so its text is not made smaller than it
 * need be.
 */

/**
 * Lets an element wrap that is, or could be, wider than the frame because of its text:
 * text the mail keeps on one line gets `text-wrap-mode: wrap` (spaces and line breaks
 * the mail keeps stay kept: `pre` becomes `pre-wrap`), and text with a run of 30 or
 * more characters without a space (a 440-character token in a table cell widened one
 * mail to 4,100 px) gets `overflow-wrap: anywhere`, which breaks a word only where it
 * would not fit a line, and leaves the mail's own `word-break` as it is. Both are set
 * inline with `!important`, where the mail's style sheet cannot undo them. Run once,
 * when the mail has loaded, before `fitWidth`; a long run is looked for in any element
 * wider than a narrow phone, so a frame made narrower later is covered too.
 */
export function wrapLongLines(document: Document, width: number): void {
  const view = document.defaultView;
  if (!view || !document.body || width <= 0) return;
  // All read before any is written, so one change does not move what is measured next.
  const kept: HTMLElement[] = [];
  const words: HTMLElement[] = [];
  for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
    const wide = Math.max(element.getBoundingClientRect().width, element.scrollWidth);
    if (wide <= Math.min(width, NARROW)) continue;
    if (
      wide > width &&
      view.getComputedStyle(element).getPropertyValue("text-wrap-mode") === "nowrap"
    )
      kept.push(element);
    // Its whole text: a run split across inline elements counts.
    if (LONG_RUN.test(element.textContent ?? "")) words.push(element);
  }
  for (const element of kept) element.style.setProperty("text-wrap-mode", "wrap", "important");
  for (const element of words) element.style.setProperty("overflow-wrap", "anywhere", "important");
}

/** The narrowest frame a phone gives, in CSS px. */
const NARROW = 320;

/**
 * A run of 30 or more characters that a line cannot break in: no ASCII space, tab or
 * line break (a no-break space joins words into one run).
 */
const LONG_RUN = /[^ \t\n\r\f]{30}/;

/** The widest layout a mail is laid out at to be scaled down, in CSS px. */
const DESIGN_MAX = 800;

/** A width given in px: `600`, `600px`. */
const PIXELS = /^\s*(\d+(?:\.\d+)?)(?:px)?\s*$/i;

/** A `width` declaration in px, or one in other units, in a `style` attribute. */
const STYLE_WIDTH = /(?:^|[;{\s])width\s*:\s*([^;!]+)/i;

/**
 * The width the mail was laid out for, in CSS px: the widest fixed width up to 800 px
 * that its tables, cells, blocks and images name, as a `width` attribute or a `width`
 * in px in their own `style`, or 0 when they name none. A width the element's own style
 * makes fluid (`width: 100%`) or caps (`max-width`) is not one, as such mail is written
 * to reflow; wider than 800 px is taken for a page-wide box, not a layout.
 */
export function designWidth(document: Document): number {
  let widest = 0;
  for (const element of document.querySelectorAll<HTMLElement>("table, td, th, div, center, img")) {
    const style = element.getAttribute("style") ?? "";
    if (/max-width\s*:/i.test(style)) continue;
    const declared = STYLE_WIDTH.exec(style)?.[1];
    const value = declared ?? element.getAttribute("width") ?? "";
    const pixels = PIXELS.exec(value);
    if (!pixels) continue;
    const width = Number(pixels[1]);
    if (width <= DESIGN_MAX && width > widest) widest = width;
  }
  return Math.ceil(widest);
}

/** The properties `fitWidth` set on an element, so that it clears only its own. */
const set = new WeakMap<HTMLElement, Set<string>>();

function own(element: HTMLElement, property: string, value: string): void {
  element.style.setProperty(property, value, "important");
  set.set(element, (set.get(element) ?? new Set()).add(property));
}

function clear(element: HTMLElement, property: string): void {
  if (!set.get(element)?.delete(property)) return;
  element.style.removeProperty(property);
}

/**
 * Scales the document down (CSS `zoom` on its root) so that it is no wider than the
 * frame, `width` px (the frame element's own width: a scroll bar the frame shows while
 * it is still short does not count), and returns the scale: 1 when it fits as written.
 * What scaling cannot bring in, because it grows with the frame (a box of `width: 100%`
 * with padding beside it), is cut off at the frame's edge, and the scale fits only what
 * does not grow; when nothing else would stick out, the mail is left unscaled. It
 * measures the mail unscaled each time, so it can be called again whenever the frame or
 * the mail changes size; it clears only what it set itself.
 */
export function fitWidth(document: Document, width: number): number {
  const root = document.documentElement;
  const body = document.body;
  clear(root, "zoom");
  clear(root, "overflow-x");
  clear(root, "min-width");
  if (body) clear(body, "overflow-x");
  // Mail written for a fixed width is laid out at that width and scaled down, as Gmail
  // shows it, rather than squeezed into a phone's width (owner, 2026-12-12 09:57 UTC).
  const design = designWidth(document);
  if (width > 0 && design > width) own(root, "min-width", `${design}px`);
  // The body's own width is read unscaled. A mail that hides the overflow of its body
  // is measured by what it hides, not cut off.
  const wide = (zoom: number) =>
    Math.max(root.scrollWidth, Math.ceil((body?.scrollWidth ?? 0) * zoom));
  const mail = wide(1);
  if (width <= 0 || mail <= width) return 1;
  let zoom = width / mail;
  own(root, "zoom", String(zoom));
  // A pixel more is rounding: the scale was taken from the mail's own width.
  const left = wide(zoom) - width;
  if (left <= 1) {
    if (left > 0) own(root, "overflow-x", "hidden");
    return zoom;
  }
  // What still sticks out grows with the frame, by `grows` px past it. In a frame that
  // much narrower it fits; what is still wider than the frame then is fixed and needs
  // the scale, else scaling would only make the text smaller. The frame element itself
  // is narrowed, so that boxes sized by the window shrink too.
  const grows = left / zoom;
  clear(root, "zoom");
  // The frame element is the page's, of another realm: no `instanceof` here.
  const narrowed = (document.defaultView?.frameElement as HTMLElement | null) ?? null;
  const before = narrowed?.style.width ?? "";
  if (narrowed) narrowed.style.width = `${Math.max(1, width - grows)}px`;
  else own(root, "width", `${Math.max(1, width - grows)}px`);
  const rest = wide(1);
  if (narrowed) narrowed.style.width = before;
  else clear(root, "width");
  if (rest > width + 1) {
    zoom = width / rest;
    own(root, "zoom", String(zoom));
  } else zoom = 1;
  own(root, "overflow-x", "hidden");
  // A body that scrolls by itself (`overflow: auto`) is cut off as well.
  const view = document.defaultView;
  if (
    body &&
    view &&
    !["visible", "hidden", "clip"].includes(view.getComputedStyle(body).overflowX)
  )
    own(body, "overflow-x", "hidden");
  return zoom;
}

/** Cuts the mail off at the frame's right edge: nothing in it scrolls sideways. */
export function cutSideways(document: Document): void {
  own(document.documentElement, "overflow-x", "hidden");
}
