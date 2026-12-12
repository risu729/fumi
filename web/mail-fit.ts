/**
 * Fitting a mail's HTML to the width of its frame, so the mail never scrolls sideways
 * in it (owner, 2026-12-12 04:43 UTC). Mail written for a fixed width (a 600 px
 * newsletter table, two 292 px columns) cannot be reflowed safely, so the frame's
 * document is scaled down until it fits, as mail apps do. A line that only stays long
 * because the mail keeps it from wrapping (`white-space: pre` or `nowrap`), or because
 * of one very long word, is let wrap first, so its text is not made smaller than it
 * need be.
 */

/**
 * Lets an element wrap that is wider than the frame, `width` px, because of its text:
 * text the mail keeps on one line gets `text-wrap-mode: wrap` (spaces and line breaks
 * the mail keeps stay kept: `pre` becomes `pre-wrap`), and a word too long for a line
 * (a 440-character token in a table cell, which widened one mail to 4,100 px) gets
 * `word-break: break-word`, which breaks only such words. Measured as the mail is laid
 * out unscaled, so it is called once, when the mail has loaded, before `fitWidth`.
 */
export function wrapLongLines(document: Document, width: number): void {
  const view = document.defaultView;
  if (!view || !document.body || width <= 0) return;
  // All read before any is written, so one change does not move what is measured next.
  const kept: HTMLElement[] = [];
  const words: HTMLElement[] = [];
  for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
    if (Math.max(element.getBoundingClientRect().width, element.scrollWidth) <= width) continue;
    if (view.getComputedStyle(element).getPropertyValue("text-wrap-mode") === "nowrap")
      kept.push(element);
    if (
      [...element.childNodes].some(
        (node) => node.nodeType === node.TEXT_NODE && LONG_WORD.test(node.textContent ?? ""),
      )
    )
      words.push(element);
  }
  for (const element of kept) element.style.setProperty("text-wrap-mode", "wrap", "important");
  // `overflow-wrap: anywhere` did not narrow that cell in Chromium; this does.
  for (const element of words) element.style.setProperty("word-break", "break-word", "important");
}

/** A run of 30 or more characters with no space to break at. */
const LONG_WORD = /\S{30}/;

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
  if (body) clear(body, "overflow-x");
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
