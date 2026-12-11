const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatter(timeZone: string) {
  const options = {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  } as const;
  try {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone });
  } catch {
    // The Worker checked the zone against its own list; a browser may know fewer.
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });
  }
}

function parts(time: number, timeZone: string) {
  const fields = formatter(timeZone).formatToParts(time);
  // Only the numbers are taken: whether a formatter pads them differs between engines.
  const field = (type: Intl.DateTimeFormatPartTypes) =>
    Number(fields.find((part) => part.type === type)?.value);
  const two = (value: number) => String(value).padStart(2, "0");
  return {
    year: String(field("year")),
    month: MONTHS[field("month") - 1] ?? "",
    day: String(field("day")),
    clock: `${two(field("hour"))}:${two(field("minute"))}`,
  };
}

/** `16:41`, in the given zone. */
export function clockTime(time: number, timeZone: string): string {
  return parts(time, timeZone).clock;
}

/**
 * When a mail arrived, as a list shows it: the time for today, the day for this year,
 * and the day with its year before that; `full` has all of it. The words are put
 * together here from numbers, so the Worker and the browser write the same text.
 */
export function receivedTime(
  iso: string | null,
  now: number,
  timeZone: string,
): { short: string; full: string } | null {
  const time = iso === null ? Number.NaN : Date.parse(iso);
  if (Number.isNaN(time)) return null;
  const at = parts(time, timeZone);
  const today = parts(now, timeZone);
  const day = `${at.day} ${at.month}`;
  return {
    short:
      at.year !== today.year
        ? `${day} ${at.year}`
        : at.month === today.month && at.day === today.day
          ? at.clock
          : day,
    full: `${day} ${at.year}, ${at.clock}`,
  };
}
