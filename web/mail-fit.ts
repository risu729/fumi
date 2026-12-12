/**
 * Fitting a mail's HTML to the width of its frame, so the page never scrolls sideways
 * (owner, 2026-12-12 04:43 UTC). Mail written for a fixed width (a 600 px newsletter
 * table, two 292 px columns) cannot be reflowed safely, so the frame's document is
 * scaled down until it fits, as mail apps do. A line that only stays long because the
 * mail keeps it from wrapping (`white-space: pre` or `nowrap`) is let wrap first, so its
 * text is not made smaller than it need be.
 */

/**
 * Lets an element wrap whose text the mail keeps on one line and that is wider than the
 * frame: `pre` becomes `pre-wrap` (spaces and line breaks kept) and `nowrap` `normal`.
 * Measured as the mail is laid out unscaled, so called before `fitWidth`.
 */
export function wrapLongLines(document: Document): void {
  const view = document.defaultView;
  const width = document.documentElement.clientWidth;
  if (!view || !document.body || width <= 0) return;
  // All read before any is written, so one change does not move what is measured next.
  const long: [HTMLElement, string][] = [];
  for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
    const { whiteSpace } = view.getComputedStyle(element);
    if (whiteSpace !== "pre" && whiteSpace !== "nowrap") continue;
    if (Math.max(element.getBoundingClientRect().width, element.scrollWidth) > width)
      long.push([element, whiteSpace === "pre" ? "pre-wrap" : "normal"]);
  }
  for (const [element, wrap] of long) element.style.setProperty("white-space", wrap, "important");
}

/**
 * Scales the document down (CSS `zoom` on its root) so that it is no wider than the
 * frame, and returns the scale: 1 when it fits as written. It measures the mail
 * unscaled each time, so it can be called again whenever the frame or the mail changes
 * size.
 */
export function fitWidth(document: Document): number {
  const root = document.documentElement;
  root.style.removeProperty("zoom");
  const frame = root.clientWidth;
  const mail = root.scrollWidth;
  if (frame <= 0 || mail <= frame) return 1;
  const zoom = frame / mail;
  root.style.setProperty("zoom", String(zoom), "important");
  return zoom;
}
