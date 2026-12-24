import { useSyncExternalStore } from "react";

/**
 * The rows chosen on the list on screen, to set the state of all of them (docs/web-client.md,
 * "Choosing several"). The list, the bar at its foot, the button over it and the places of the
 * app, which make room for the bar, all follow it.
 */
interface Selection {
  /** Whether the list on screen has rows whose state can be set. */
  offered: boolean;
  /** The IDs that are chosen; null while nothing is being chosen. */
  picked: ReadonlySet<string> | null;
}

// Only what the owner does and effects set it, in the browser alone.
const NONE: Selection = { offered: false, picked: null };
let selection = NONE;
const listeners = new Set<() => void>();
const set = (next: Selection) => {
  selection = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const offerSelection = (offered: boolean) => {
  if (selection.offered !== offered) set({ ...selection, offered });
};
/** Starts choosing, or chooses these alone. */
export const pick = (ids: Iterable<string>) => set({ ...selection, picked: new Set(ids) });
export const stopSelecting = () => {
  if (selection.picked !== null) set({ ...selection, picked: null });
};
/**
 * What was asked for the rows in `asked` is done: `again` stay chosen, and with none it ends.
 * Another list, or another choice begun since, is left alone.
 */
export const settleSelection = (asked: Selection["picked"], again: string[]) => {
  if (selection.picked !== asked) return;
  if (again.length > 0) pick(again);
  else stopSelecting();
};
/** Chooses a row or takes it back; the first one starts choosing. */
export const togglePick = (id: string) => {
  const picked = new Set(selection.picked);
  if (!picked.delete(id)) picked.add(id);
  pick(picked);
};

export const useSelection = () =>
  useSyncExternalStore(
    subscribe,
    () => selection,
    () => NONE,
  );
