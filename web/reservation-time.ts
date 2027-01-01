import type { ReservationTime } from "../src/extraction/reservation.ts";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A date further from now than this names its year. */
const NEAR_MS = 183 * 24 * 60 * 60_000;

/**
 * A reservation's time as its block shows it. The words are put together from the wall
 * clock's own digits, never through the viewer's zone. `clock` is null for a date alone;
 * `zone` is the offset (`GMT+9`) when the time is not the place's own.
 */
export function reservationWhen(at: ReservationTime, now: number) {
  const [date = "", clock] = at.local.split("T");
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  const midnight = Date.UTC(year, month - 1, day);
  const words = `${DAYS[new Date(midnight).getUTCDay()]} ${day} ${MONTHS[month - 1]}`;
  return {
    date: Math.abs(midnight - now) > NEAR_MS ? `${words} ${year}` : words,
    clock: clock ?? null,
    zone: at.zone,
  };
}

/** `Fri 5 Mar, 19:00 to 21:30`, or with both dates when it ends on another day. */
export function reservationSpan(
  starts: ReservationTime | null,
  ends: ReservationTime | null,
  now: number,
): string | null {
  const [from, to] = [starts, ends].map((time) => time && reservationWhen(time, now));
  const words = (when: ReturnType<typeof reservationWhen>, withDate: boolean) =>
    [withDate || when.clock === null ? when.date : null, when.clock].filter(Boolean).join(", ");
  const named = (text: string, zone: string | null) => (zone === null ? text : `${text} ${zone}`);
  if (!from) return to ? named(`Until ${words(to, true)}`, to.zone) : null;
  // An end before its start is the sender's mistake.
  if (
    starts &&
    ends &&
    starts.zone === ends.zone &&
    ends.local < starts.local.slice(0, ends.local.length)
  )
    return named(words(from, true), from.zone);
  const sameDay = to?.date === from.date;
  if (to && sameDay && from.clock === null && to.clock !== null)
    return named(`${from.date}, until ${to.clock}`, to.zone);
  if (!to || (sameDay && (to.clock === null || to.clock === from.clock)))
    return named(words(from, true), from.zone);
  // The zone once, after the span, when both ends are in the same one.
  const start = named(words(from, true), from.zone === to.zone ? null : from.zone);
  return `${start} to ${named(words(to, !sameDay), to.zone)}`;
}
