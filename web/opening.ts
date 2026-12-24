/** What a list's row says of its mail or SMS, for the page that opens before it is read. */
export interface Opening {
  id: string;
  /** Who wrote it; null where the row does not say. */
  who: string | null;
  /** Null for an SMS, which has none. */
  subject: string | null;
  logo: string | null;
  /** When it came or was sent. */
  at: string | null;
}

// The rows of the list last on screen and the zone of their times. A phone shows the mail in
// place of the list, so they are kept here. Only effects set them, and effects run in the
// browser alone.
let rows: Opening[] = [];
let zone = "UTC";

export function setOpenings(next: Opening[], timeZone: string) {
  rows = next;
  zone = timeZone;
}

/** What the list said of this mail; null for one it did not show. */
export function openingOf(id: string) {
  const row = rows.find((opening) => opening.id === id);
  return row ? { ...row, timeZone: zone } : null;
}
