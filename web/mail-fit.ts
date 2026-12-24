/**
 * Fitting a mail's HTML to the width of its frame, so the mail never scrolls sideways
 * in it (owner, 2026-12-12 04:43 UTC). Mail written for a fixed width (a 600 px
 * newsletter table, two 292 px columns) cannot be reflowed safely, so the frame's
 * document is laid out at that width and scaled down until it fits, as mail apps do. A
 * line that only stays long because the mail keeps it from wrapping (`white-space: pre`
 * or `nowrap`), or because of a very long word, is let wrap first, so its text is not
 * made smaller than it need be.
 */

/**
 * Lets an element wrap that is, or could be, wider than the frame because of its text:
 * text the mail keeps on one line gets `text-wrap-mode: wrap` (spaces and line breaks
 * the mail keeps stay kept: `pre` becomes `pre-wrap`), and text with a run of 30 or
 * more characters without a space (a 440-character token in a table cell widened one
 * mail to 4,100 px) gets `overflow-wrap: anywhere`, which breaks a word only where it
 * would not fit a line, and leaves the mail's own `word-break` as it is. Both are set
 * inline with `!important`, where the mail's style sheet cannot undo them. Run
 * before `fitWidth`, when the mail's HTML has been read and, on the unscaled mail
 * (`unfit`), when its images have loaded; a long run is looked for in any element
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

/** Whether a style sheet of the mail has a query on the width that the frame matches now. */
function respondsToFrame(document: Document): boolean {
  const view = document.defaultView;
  if (!view) return false;
  const matches = (rules: CSSRuleList): boolean => {
    for (const rule of rules) {
      // Rules of the frame's realm: no `instanceof` here.
      const media = (rule as CSSMediaRule).media as MediaList | undefined;
      // Only a query on the width: `screen`, a dark scheme or a pixel ratio says
      // nothing of a phone layout.
      if (media)
        for (let index = 0; index < media.length; index++) {
          const query = media.item(index) ?? "";
          if (/width/i.test(query) && view.matchMedia(query).matches) return true;
        }
      const nested = (rule as CSSGroupingRule).cssRules as CSSRuleList | undefined;
      if (nested && matches(nested)) return true;
    }
    return false;
  };
  for (const sheet of document.styleSheets) {
    try {
      if (matches(sheet.cssRules)) return true;
    } catch {
      // A sheet whose rules cannot be read has no say.
    }
  }
  return false;
}

/**
 * The width the mail was laid out for, in CSS px: the widest fixed width up to 800 px
 * that a shown table, cell or block names, as a `width` attribute or a `width` in px in
 * its own `style`, or 0 when none does. Mail written to reflow has none: one with a
 * query on the width that the frame matches (its phone layout), and a width that its
 * own style makes fluid (`width: 100%`, `auto`), or that it or a box around it caps
 * with a `max-width` no wider (or in %), does not count. Images do not count either
 * (the frame's style already fits each to its box), and wider than 800 px is taken for
 * a page-wide box.
 */
export function designWidth(document: Document): number {
  const view = document.defaultView;
  if (!view || respondsToFrame(document)) return 0;
  // The narrowest cap on the element and the boxes around it, in px (a cap in % counts
  // as 0: it follows the frame), or Infinity without one.
  const caps = new Map<Element, number>();
  const cap = (element: Element | null): number => {
    if (!element || element === document.body) return Infinity;
    let known = caps.get(element);
    if (known === undefined) {
      const value = view.getComputedStyle(element).maxWidth;
      const pixels = value === "none" ? null : PIXELS.exec(value);
      known = Math.min(
        value === "none" ? Infinity : pixels ? Number(pixels[1]) : 0,
        cap(element.parentElement),
      );
      caps.set(element, known);
    }
    return known;
  };
  let widest = 0;
  for (const element of document.querySelectorAll<HTMLElement>("table, td, th, div, center")) {
    // The browser's reading of the element's own style: its last valid declaration.
    const declared = element.style.width;
    const value = declared || (element.getAttribute("width") ?? "");
    const pixels = PIXELS.exec(value);
    if (!pixels) continue;
    const width = Number(pixels[1]);
    if (width <= widest || width > DESIGN_MAX) continue;
    if (element.getClientRects().length === 0 || cap(element) <= width) continue;
    widest = width;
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

/** Clears what `fitWidth` set, so the mail can be measured as it is written. */
export function unfit(document: Document): void {
  const root = document.documentElement;
  clear(root, "zoom");
  clear(root, "overflow-x");
  clear(root, "min-width");
  if (document.body) clear(document.body, "overflow-x");
}

/**
 * Scales the document down (CSS `zoom` on its root) so that it is no wider than the
 * frame, `width` px (the frame element's own width: a scroll bar the frame shows while
 * it is still short does not count), and returns the scale: 1 when it fits as written.
 * Mail written for a fixed width (`designWidth`) is laid out at that width first.
 * What scaling cannot bring in, because it grows with the frame (a box of `width: 100%`
 * with padding beside it), is cut off at the frame's edge, and the scale fits only what
 * does not grow; when nothing else would stick out, the mail is left unscaled. It
 * measures the mail unscaled each time, so it can be called again whenever the frame or
 * the mail changes size; it clears only what it set itself.
 */
export function fitWidth(document: Document, width: number): number {
  const root = document.documentElement;
  const body = document.body;
  unfit(document);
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
