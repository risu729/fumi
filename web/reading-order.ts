import { useSyncExternalStore } from "react";
import type { StateNews } from "./state-news.ts";

/** A mail or SMS of the list last on screen, as its row showed it. */
export interface Stop {
  id: string;
  sms: boolean;
  state: StateNews["state"] | null;
}

// The rows of the list a mail was opened from, in their order: the page of a mail goes to
// the ones before and after it. A phone shows the mail in place of the list, so it is kept
// here. Only effects set it, and effects run in the browser alone.
const NONE: Stop[] = [];
let order: Stop[] = NONE;
const listeners = new Set<() => void>();
const set = (next: Stop[]) => {
  order = next;
  for (const listener of listeners) listener();
};

export function setReadingOrder(next: Stop[]) {
  const same =
    next.length === order.length &&
    next.every((stop, index) => {
      const other = order[index]!;
      return stop.id === other.id && stop.state === other.state && stop.sms === other.sms;
    });
  if (!same) set(next);
}

/** States set on a mail's page while its list is not on screen. */
export const markReadingOrder = (news: StateNews[]) => {
  const told = new Map(news.map(({ id, state }) => [id, state]));
  setReadingOrder(order.map((stop) => ({ ...stop, state: told.get(stop.id) ?? stop.state })));
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * The mail before or after another in that list, for a key: it can be pressed again before the
 * mail it asked for is on screen.
 */
export const nextTo = (id: string, way: "previous" | "next") => around(order, id)[way];
/** Whether it is in that list still: To do loses what is done. */
export const isListed = (id: string) => order.some((stop) => stop.id === id);

/** What stands around a mail in the list it was opened from. */
export interface Around {
  previous: Stop | null;
  next: Stop | null;
  /** The nearest one on which something is still owed: after it, else before it. */
  owed: Stop | null;
}

export function around(stops: Stop[], id: string): Around {
  const at = stops.findIndex((stop) => stop.id === id);
  if (at < 0) return { previous: null, next: null, owed: null };
  const owed = (stop: Stop) => stop.state === "new" || stop.state === "kept";
  return {
    previous: stops[at - 1] ?? null,
    next: stops[at + 1] ?? null,
    owed: stops.slice(at + 1).find(owed) ?? stops.slice(0, at).findLast(owed) ?? null,
  };
}

export const useAround = (id: string) =>
  around(
    useSyncExternalStore(
      subscribe,
      () => order,
      () => NONE,
    ),
    id,
  );
