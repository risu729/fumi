// Where screens stood when they were left, which the router puts back (web/router.tsx). A
// screen that waits (web/waiting.tsx) stands between two of them and has no place of its own.
import { useLayoutEffect } from "react";

interface Entry {
  href: string;
  state: { __TSR_key?: string | undefined };
}
const nameOf = ({ href, state: { __TSR_key: name = href } }: Entry) => name;

// Only effects and the browser's router set them.
let waiting = false;
/** The history entry whose places were put back last. */
let placed: string | null = null;

/** The name an entry's places are kept under; what waits is not measured for the one before it. */
export const placesKey = (entry: Entry) => (waiting ? "waiting" : nameOf(entry));

/**
 * Whether to put an entry's places back: once for each one the browser goes to. The router
 * would also do so after a page was read again (Done, Keep), which undoes how the lists hold
 * their rows (web/live-list.tsx).
 */
export function putsBack(entry: Entry) {
  if (nameOf(entry) === placed) return false;
  placed = nameOf(entry);
  return true;
}

/**
 * What waits starts at the top of a phone's page, which the router sees to only once it has
 * an answer; and the screen before it goes back to its place if the owner returns to it.
 */
export function useWaitingScreen() {
  useLayoutEffect(() => {
    waiting = true;
    placed = null;
    window.scrollTo(0, 0);
    return () => {
      waiting = false;
    };
  }, []);
}
