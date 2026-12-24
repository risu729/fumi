import { useEffect, useRef } from "react";
import { focusedRow } from "./row-focus.ts";

/**
 * The keys of the lists and the mail opened from them (docs/web-client.md#keyboard-shortcuts):
 * single letters, as in other mail apps, so none while something is typed.
 */
const KEYS = ["j", "k", "e", "s", "f", "r", "x", "c", "/", "Escape"] as const;
type Key = (typeof KEYS)[number];

/** What a key does; `false` leaves it to the next place that knows it. */
type Shortcuts = Partial<Record<Key, () => boolean | void>>;

/**
 * Who hears a key first: the row that has the focus or the rows that are chosen, then the
 * opened mail, then the list as a whole, which is asked while a mail is open only for what that
 * mail left to it.
 */
const PLACES = ["row", "mail", "list", "app"] as const;
type Place = (typeof PLACES)[number];

// Only effects add to them, and effects run in the browser alone.
const known: Record<Place, Set<{ current: Shortcuts }>> = {
  row: new Set(),
  mail: new Set(),
  list: new Set(),
  app: new Set(),
};

/** Hears the keys while the component is on screen. */
export function useShortcuts(place: Place, shortcuts: Shortcuts) {
  const latest = useRef(shortcuts);
  useEffect(() => {
    latest.current = shortcuts;
  });
  useEffect(() => {
    known[place].add(latest);
    return () => {
      known[place].delete(latest);
    };
  }, [place]);
}

function run(key: Key): boolean {
  let left = known.mail.size === 0;
  for (const place of PLACES) {
    if (place === "list" && !left) continue;
    for (const shortcuts of known[place]) {
      const deed = shortcuts.current[key];
      if (!deed) continue;
      if (deed() !== false) return true;
      if (place === "mail") left = true;
    }
  }
  return false;
}

const TYPING = "input, textarea, select, [contenteditable]";

/** A key pressed on the page, or in the frame that shows a mail's HTML. */
export function onShortcut(event: KeyboardEvent) {
  // Keys that pick a word of an input method (Japanese) are its own, and a key with one of
  // these is the browser's.
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  // Caps Lock gives capitals too. Some keyboards have the slash on Shift.
  const pressed = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (event.shiftKey && pressed !== "/") return;
  const key = KEYS.find((one) => one === pressed);
  if (!key) return;
  // Held down, only the way through the rows goes on; opening a mail each time would read
  // every one of them.
  const rows = known.mail.size === 0 || focusedRow() !== null;
  if (event.repeat && !((key === "j" || key === "k") && rows)) return;
  // A mail's own document has other classes than the page's, so no `instanceof`.
  if ((event.target as Element | null)?.closest?.(TYPING)) return;
  // A sheet or the file viewer is open over all of it.
  if (document.querySelector("dialog[open]")) return;
  if (run(key)) event.preventDefault();
}

/** The search was asked for where it has no box: the box takes the focus once it is drawn. */
let wanted = false;
export const wantSearch = () => {
  wanted = true;
};
export const takeSearch = () => {
  const was = wanted;
  wanted = false;
  return was;
};

/** Listens for the keys; once, in the frame of the lists. */
export function useShortcutKeys() {
  useEffect(() => {
    // The page's own components have heard it by then, and prevented what they took.
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);
}
