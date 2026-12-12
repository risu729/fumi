/**
 * Fitting a mail's HTML to the width of its frame, so the mail never scrolls sideways
 * in it (owner, 2026-12-12 04:43 UTC). Mail written for a fixed width (a 600 px
 * newsletter table, two 292 px columns) cannot be reflowed safely, so the frame's
 * document is scaled down until it fits, as mail apps do. A line that only stays long
 * because the mail keeps it from wrapping (`white-space: pre` or `nowrap`) is let wrap
 * first, so its text is not made smaller than it need be.
 */

/**
 * Lets an element wrap whose text the mail keeps on one line and that is wider than the
 * frame, `width` px: its `text-wrap-mode` becomes `wrap` (spaces and line breaks the
 * mail keeps stay kept: `pre` becomes `pre-wrap`). Measured as the mail is laid out
 * unscaled, so it is called once, when the mail has loaded, before `fitWidth`.
 */
export function wrapLongLines(document: Document, width: number): void {
  const view = document.defaultView;
  if (!view || !document.body || width <= 0) return;
  // All read before any is written, so one change does not move what is measured next.
  const long: HTMLElement[] = [];
  for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
    if (view.getComputedStyle(element).getPropertyValue("text-wrap-mode") !== "nowrap") continue;
    if (Math.max(element.getBoundingClientRect().width, element.scrollWidth) > width)
      long.push(element);
  }
  for (const element of long) element.style.setProperty("text-wrap-mode", "wrap", "important");
}

/**
 * Scales the document down (CSS `zoom` on its root) so that it is no wider than the
 * frame, `width` px (the frame element's own width: a scroll bar the frame shows while
 * it is still short does not count), and returns the scale: 1 when it fits as written.
 * What scaling cannot bring in, because it grows with the frame (a box of `width: 100%`
 * with padding beside it), is cut off at the frame's edge; when nothing else would
 * stick out, the mail is left unscaled. It measures the mail unscaled each time, so it
 * can be called again whenever the frame or the mail changes size.
 */
export function fitWidth(document: Document, width: number): number {
  const root = document.documentElement;
  const body = document.body;
  root.style.removeProperty("zoom");
  root.style.removeProperty("overflow-x");
  body?.style.removeProperty("overflow-x");
  // The body's own width is read unscaled. A mail that hides the overflow of its body
  // is measured by what it hides, not cut off.
  const wide = (zoom: number) =>
    Math.max(root.scrollWidth, Math.ceil((body?.scrollWidth ?? 0) * zoom));
  const mail = wide(1);
  if (width <= 0 || mail <= width) return 1;
  let zoom = width / mail;
  root.style.setProperty("zoom", String(zoom), "important");
  const left = wide(zoom) - width;
  if (left <= 0) return zoom;
  // What still sticks out grows with the frame, by `grows` px past it. Laid out in a
  // root that much narrower, it fits; if the mail is still wider than the frame, the
  // rest is fixed and needs the scale, else scaling would only make the text smaller.
  const grows = left / zoom;
  root.style.removeProperty("zoom");
  root.style.setProperty("width", `${Math.max(1, width - grows)}px`, "important");
  const fixed = wide(1) > width + 1;
  root.style.removeProperty("width");
  if (fixed) root.style.setProperty("zoom", String(zoom), "important");
  else zoom = 1;
  root.style.setProperty("overflow-x", "hidden", "important");
  // A body that scrolls by itself (`overflow: auto`) is cut off as well.
  const view = document.defaultView;
  if (
    body &&
    view &&
    !["visible", "hidden", "clip"].includes(view.getComputedStyle(body).overflowX)
  )
    body.style.setProperty("overflow-x", "hidden", "important");
  return zoom;
}
