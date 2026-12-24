import { useSyncExternalStore } from "react";

// What waits, was sent or is kept as a draft has changed: the list of it that stands beside
// what is open is read again (web/routes/_panes.tsx). Only what the owner does says so, in the
// browser alone.
let changes = 0;
const listeners = new Set<() => void>();

export function outboxChanged() {
  changes += 1;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
/** How many times it has. */
export const useOutboxChanges = () =>
  useSyncExternalStore(
    subscribe,
    () => changes,
    () => 0,
  );
