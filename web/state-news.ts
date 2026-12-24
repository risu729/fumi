import { useEffect, useRef } from "react";

/** A state this page set on a mail or SMS, from a row of the list or from the mail itself. */
export interface StateNews {
  id: string;
  state: "new" | "kept" | "done";
  note: string | null;
}

// Only effects add to it, and effects run in the browser alone.
const listeners = new Set<(news: StateNews) => void>();

export function tellState(news: StateNews) {
  for (const listener of listeners) listener(news);
}

/** Hears each state that is set, so that a list beside an open mail shows it at once. */
export function useStateNews(onNews: (news: StateNews) => void) {
  const latest = useRef(onNews);
  useEffect(() => {
    latest.current = onNews;
  });
  useEffect(() => {
    const listener = (news: StateNews) => latest.current(news);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
}

/** The rows with the state that was set on one of them. */
export const withNews = <Row extends { id: string; state: StateNews["state"] | null }>(
  rows: Row[],
  { id, state, note }: StateNews,
): Row[] => rows.map((row) => (row.id === id ? { ...row, state, note } : row));
