import { useSyncExternalStore } from "react";

/**
 * From this width a list and what it opens stand side by side (ADR 0030): Tailwind's `lg`,
 * which the classes of web/routes/_panes.tsx use.
 */
export const WIDE = "(min-width: 64rem)";

const subscribe = (changed: () => void) => {
  const query = matchMedia(WIDE);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
};

/** Whether the window is that wide; the Worker does not know, so its HTML is for neither. */
export const useWide = () =>
  useSyncExternalStore(
    subscribe,
    () => matchMedia(WIDE).matches,
    () => false,
  );

/** The pane the list scrolls in, on a wide window; null where the page itself scrolls. */
export const listPane = () =>
  typeof document === "undefined" || !matchMedia(WIDE).matches
    ? null
    : document.querySelector<HTMLElement>("[data-list-pane]");

/** The pane an opened mail scrolls in, on a wide window; null where the page itself does. */
export const openPane = () =>
  matchMedia(WIDE).matches ? document.querySelector<HTMLElement>("[data-open-pane]") : null;

/** How far the list is scrolled down. */
export const listScroll = () => listPane()?.scrollTop ?? window.scrollY;
