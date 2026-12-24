import { useSyncExternalStore } from "react";
import { useSelection } from "./selection.ts";

/** How long what was done, and the offer to take it back, stay on screen. */
const NOTICE_MS = 6000;

/**
 * What the last action did, over the foot of the screen: a problem, or a change with its
 * Undo. One for the whole app, so that it outlives the screen it was made on: Done on a
 * mail's page opens the next one.
 */
export interface Said {
  text: string;
  undo: (() => void) | null;
  /** The mail it is of alone: it goes as that mail's page does. */
  of?: string;
  /** How long it stays, when that is not as long as any other. */
  ms?: number;
}

// Only what the owner does sets it, in the browser alone: the Worker's copy stays null.
let said: Said | null = null;
const listeners = new Set<() => void>();

let timer: ReturnType<typeof setTimeout> | undefined;
export function say(next: Said | null) {
  clearTimeout(timer);
  // Counted here, so that it also ends on a screen that does not show it.
  if (next) timer = setTimeout(() => say(null), next.ms ?? NOTICE_MS);
  said = next;
  for (const listener of listeners) listener();
}
/** The page of a mail is left, and what was said of it alone with it. */
export const hush = (of: string) => {
  if (said?.of === of) say(null);
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function Notice() {
  const shown = useSyncExternalStore(
    subscribe,
    () => said,
    () => null,
  );
  // Over the bar for the chosen rows, which stays when some of them could not be set.
  const { picked } = useSelection();
  return (
    // Always there, so that a screen reader hears what is put in it.
    <output
      className={
        shown
          ? `fixed inset-x-4 z-20 mx-auto flex min-h-12 max-w-md items-center gap-3 rounded-xl bg-text pr-1 pl-4 text-sm text-on lg:inset-x-auto lg:left-55 lg:w-84 xl:w-100 print:hidden ${picked ? "bottom-24 lg:bottom-22" : "bottom-20 lg:bottom-6"}`
          : undefined
      }
    >
      {shown ? <span className="min-w-0 flex-1 py-2">{shown.text}</span> : null}
      {shown?.undo ? (
        <button
          type="button"
          onClick={shown.undo}
          className="h-11 shrink-0 rounded-lg px-3 font-semibold"
        >
          Undo
        </button>
      ) : null}
    </output>
  );
}
