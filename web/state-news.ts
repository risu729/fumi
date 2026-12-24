import { useEffect, useRef } from "react";

/** A state this page set on a mail or SMS, from a row of the list or from the mail itself. */
export interface StateNews {
  id: string;
  state: "new" | "kept" | "done";
  note: string | null;
}

// Only effects add to it, and effects run in the browser alone.
const listeners = new Set<(news: StateNews[]) => void>();

/** What was set at once is told at once, so that a list draws it in one step. */
export function tellStates(news: StateNews[]) {
  if (news.length === 0) return;
  for (const listener of listeners) listener(news);
}

/** Hears the states that are set, so that a list beside an open mail shows it at once. */
export function useStateNews(onNews: (news: StateNews[]) => void) {
  const latest = useRef(onNews);
  useEffect(() => {
    latest.current = onNews;
  });
  useEffect(() => {
    const listener = (news: StateNews[]) => latest.current(news);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
}

/** The rows with the states that were set on some of them. */
export function withNews<Row extends { id: string; state: StateNews["state"] | null }>(
  rows: Row[],
  news: StateNews[],
): Row[] {
  const told = new Map(news.map((item) => [item.id, item]));
  return rows.map((row) => {
    const set = told.get(row.id);
    return set ? { ...row, state: set.state, note: set.note } : row;
  });
}
