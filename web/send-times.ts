import { MONTHS } from "./time.ts";

// A time to send at is chosen on the clock of the device in hand.

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const two = (value: number) => String(value).padStart(2, "0");
const clock = (at: Date) => `${two(at.getHours())}:${two(at.getMinutes())}`;
/** When a morning is. */
const MORNING = 8;
/** How far ahead a mail can wait (src/outbound/outbound-schedule.ts). */
const DAYS_AHEAD = 30;

/** `Mon 08:00` */
export const shortTime = (at: Date) => `${DAYS[at.getDay()]} ${clock(at)}`;
/** `Mon 28 Dec, 08:00` */
export const timeWords = (at: Date) =>
  `${DAYS[at.getDay()]} ${at.getDate()} ${MONTHS[at.getMonth()]}, ${clock(at)}`;

/** The times one mostly wants, the next first. */
export function sendTimes(now: Date): { words: string; at: Date }[] {
  const morning = (days: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, MORNING);
  // Of this week or the next: on a Monday it would be another "Mon".
  const monday = (8 - now.getDay()) % 7;
  return [
    ...(now.getHours() < MORNING - 1 ? [{ words: "This morning", at: morning(0) }] : []),
    { words: "Tomorrow morning", at: morning(1) },
    ...(monday > 1 ? [{ words: "Monday morning", at: morning(monday) }] : []),
  ];
}

/** A time as the value of an `<input type="datetime-local">`. */
export const inputTime = (at: Date) =>
  `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${clock(at)}`;

/** What such a field starts with, the next hour, and how far it goes. */
export function pickedFrom(now: Date) {
  const next = new Date(now);
  next.setHours(now.getHours() + 1, 0, 0, 0);
  const last = new Date(now);
  last.setDate(now.getDate() + DAYS_AHEAD);
  return { first: inputTime(next), last: inputTime(last) };
}
