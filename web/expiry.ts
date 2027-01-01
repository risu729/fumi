import { useSyncExternalStore } from "react";
import { type ExpiryPhase, expiryPhase } from "../src/extraction/expiry.ts";

/**
 * The clock of codes and sign-in links that expire
 * (docs/verification-codes.md#expiry, docs/sign-in-links.md#in-the-web-client): shown
 * until they expire, then for 12 hours as expired, then not at all.
 */

/**
 * The time now, in whole seconds: `initial` (the server's) while the page hydrates, so
 * the first render matches the server's HTML, then the browser's clock, read again every
 * second. A list or page restored from an earlier read is judged by the clock, not by
 * the time it was read.
 */
export function useNow(initial: number) {
  return useSyncExternalStore(everySecond, nowInSeconds, () => Math.floor(initial / 1000) * 1000);
}
const everySecond = (changed: () => void) => {
  const timer = setInterval(changed, 1000);
  return () => clearInterval(timer);
};
const nowInSeconds = () => Math.floor(Date.now() / 1000) * 1000;

export type Phase = ExpiryPhase;
/** Where something that expires at `expiresAt` (ISO 8601) is at `now`. */
export const phase = (thing: { expiresAt: string }, now: number): Phase =>
  expiryPhase(Date.parse(thing.expiresAt), now);

/** "4 min", "1 h 5 min", or "less than 1 min". */
export function span(ms: number) {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "less than 1 min";
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}
/** "just now" or "4 min ago", or null without a time. */
export const ago = (from: string | null, now: number) => {
  const at = from === null ? Number.NaN : Date.parse(from);
  if (!Number.isFinite(at)) return null;
  return now - at < 60_000 ? "just now" : `${span(now - at)} ago`;
};
