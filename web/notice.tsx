import { useSyncExternalStore } from "react";
import { useSelection } from "./selection.ts";

/** How long what was done, and the offer to take it back, stay on screen. */
const NOTICE_MS = 6000;

/**
 * What the last action did, over the foot of the screen: a problem, or a change with its
 * Undo. One line for the whole app, and one for a send, so that it outlives the screen it was made on: Done on a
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

/** A send that can still be taken back keeps its place whatever is done meanwhile. */
type Slot = "send" | "deed";
const SLOTS = ["send", "deed"] as const;

// Only what the owner does sets them, in the browser alone: the Worker's copy stays empty.
let lines: Readonly<Record<Slot, Said | null>> = { send: null, deed: null };
const NONE = lines;
const listeners = new Set<() => void>();

const timers: Partial<Record<Slot, ReturnType<typeof setTimeout>>> = {};
export function say(next: Said | null, slot: Slot = "deed") {
  clearTimeout(timers[slot]);
  // Counted here, so that it also ends on a screen that does not show it.
  if (next) timers[slot] = setTimeout(() => say(null, slot), next.ms ?? NOTICE_MS);
  lines = { ...lines, [slot]: next };
  for (const listener of listeners) listener();
}
/** The page of a mail is left, and what was said of it alone with it. */
export const hush = (of: string) => {
  if (lines.deed?.of === of) say(null);
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function Notice() {
  const shown = useSyncExternalStore(
    subscribe,
    () => lines,
    () => NONE,
  );
  // Over the bar for the chosen rows, which stays when some of them could not be set.
  const { picked } = useSelection();
  const said = SLOTS.flatMap((slot) => (shown[slot] ? [{ slot, ...shown[slot] }] : []));
  return (
    // Always there, so that a screen reader hears what is put in it.
    <output
      className={
        said.length > 0
          ? `fixed inset-x-4 z-20 mx-auto flex max-w-md flex-col gap-2 lg:inset-x-auto lg:left-55 lg:w-84 xl:w-100 print:hidden ${picked ? "bottom-24 lg:bottom-22" : "bottom-20 lg:bottom-6"}`
          : undefined
      }
    >
      {said.map(({ slot, text, undo }) => (
        <span
          key={slot}
          className="flex min-h-12 items-center gap-3 rounded-xl bg-text pr-1 pl-4 text-sm text-on"
        >
          <span className="min-w-0 flex-1 py-2">{text}</span>
          {undo ? (
            <button
              type="button"
              onClick={undo}
              className="h-11 shrink-0 rounded-lg px-3 font-semibold"
            >
              Undo
            </button>
          ) : null}
        </span>
      ))}
    </output>
  );
}
