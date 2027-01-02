/**
 * Reservations that a mail's HTML states about itself in schema.org vocabulary
 * (docs/reservations.md): flights and events, as JSON-LD in a script element or as
 * Microdata in the markup's attributes.
 *
 * This module is pure: it parses the HTML and returns text and times. Every value is the
 * sender's. It returns no URL and no action, and the caller decides whether the sender is
 * trusted enough to show any of it.
 */
import { decodeHTML, decodeHTMLAttribute } from "entities/decode";
import { airportTimeZone } from "./airport-time-zones.ts";
import { endTagIndex, lowerAscii, rawTextElements, readTag } from "./html-text.ts";

export const RESERVATION_LIMITS = {
  /** Bytes of the HTML part read for reservations.
   * Choice: the data stands in the head of a mail, or around its first table. */
  htmlBytes: 1024 * 1024,
  /** Bookings kept for one mail. Choice: a mail confirms one, or a trip of some. */
  bookings: 8,
  /** Flights kept in one booking. Choice: a return trip of a family with changes. */
  flights: 24,
  /** References kept of one booking.
   * Choice: a ticket shop may give each ticket its own, and sells some ten at once. */
  references: 20,
  /** Characters kept of one value. Choice: one line of the page. */
  value: 200,
  /** Nodes of the mail's data read. A mail with more shows no reservation, rather than one cut
   * in the middle.
   * Choice: far more than a booking has, so this only stops data made to be slow. */
  nodes: 10_000,
  /** How deep they may nest. Choice: a flight in a graph nests a few levels. */
  depth: 16,
  /** How far up an element left open is looked for.
   * Choice: the tables of a mail nest far less deep. */
  impliedEndLevels: 64,
} as const;

/**
 * A wall-clock time: `2027-01-15T22:05`, or `2027-01-15` when only a date is stated.
 * `zone` is null when it is the local time of the place, else the offset it is written in
 * (`GMT+9`).
 */
export interface ReservationTime {
  local: string;
  zone: string | null;
}
export interface ReservationAirport {
  /** The IATA code, such as `HND`. */
  code: string | null;
  name: string | null;
}
export interface ReservationFlight {
  /** The flight number with its airline's code when the mail states it: `QF 1`. */
  number: string;
  airline: string | null;
  from: ReservationAirport;
  to: ReservationAirport;
  departs: ReservationTime | null;
  arrives: ReservationTime | null;
  /** Its own: one flight of a booking can be cancelled. */
  status: ReservationStatus;
}
/** Null when the mail states none, or one fumi does not know. */
export type ReservationStatus = "confirmed" | "pending" | "cancelled" | "postponed" | null;
export type Reservation = {
  references: string[];
  /** The mail states more than fumi keeps (`RESERVATION_LIMITS`). */
  more: boolean;
} & (
  | { kind: "flight"; flights: ReservationFlight[] }
  | {
      kind: "event";
      status: ReservationStatus;
      name: string;
      starts: ReservationTime | null;
      ends: ReservationTime | null;
      venue: string | null;
      address: string | null;
    }
);

/** An item of either syntax: its types and, by property name, its values in order. */
interface Item {
  types: string[];
  properties: Map<string, Value[]>;
}
type Value = string | Item;

/** The last part of a schema.org name: `http://schema.org/Flight` is `Flight`. */
const term = (name: string) => name.trim().replace(/^.*[/#:]/s, "");

/** A value as one line of text without control and format characters, or null when empty. */
function clean(value: string): string | null {
  const line = value
    .slice(0, RESERVATION_LIMITS.value * 8)
    .replace(/[\p{Cc}\s]+/gu, " ")
    .replace(/[\p{Cf}\p{Cs}]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
  return line === "" ? null : [...line].slice(0, RESERVATION_LIMITS.value).join("");
}

// JSON-LD.

/** The items of a parsed JSON-LD value; `budget` bounds the nodes visited. */
function jsonValues(value: unknown, budget: { left: number }, depth = 0): Value[] {
  if (budget.left-- <= 0 || depth > RESERVATION_LIMITS.depth) return [];
  // Some senders write HTML character references inside their JSON.
  if (typeof value === "string") return [decodeHTML(value)];
  if (typeof value === "number") return [String(value)];
  if (Array.isArray(value)) return value.flatMap((entry) => jsonValues(entry, budget, depth + 1));
  if (typeof value !== "object" || value === null) return [];
  const entries = value as Record<string, unknown>;
  const text = entries["@value"];
  if (typeof text === "string" || typeof text === "number") return [decodeHTML(String(text))];
  const types = [entries["@type"]].flat().filter((type) => typeof type === "string");
  const properties = new Map<string, Value[]>();
  for (const [name, entry] of Object.entries(entries)) {
    if (name.startsWith("@") && name !== "@graph") continue;
    const values = jsonValues(entry, budget, depth + 1);
    if (values.length > 0) properties.set(name === "@graph" ? name : term(name), values);
  }
  return [{ types: types.map(term), properties }];
}

function jsonItems(source: string, budget: { left: number }): Value[] {
  try {
    return jsonValues(JSON.parse(source), budget);
  } catch {
    // Not JSON: the mail reads without it.
    return [];
  }
}

// Microdata.

const voidElements = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" "),
);
/** The attribute that holds an element's Microdata value; other elements hold text. */
const valueAttributes: Record<string, string> = {
  meta: "content",
  a: "href",
  area: "href",
  link: "href",
  img: "src",
  audio: "src",
  embed: "src",
  iframe: "src",
  source: "src",
  track: "src",
  video: "src",
  object: "data",
  data: "value",
  meter: "value",
  time: "datetime",
};

/** What a start tag ends when its own end tag was left out, up to the element that holds it. */
const impliedEnds: Record<string, { closes: string[]; within: string[] }> = {
  td: { closes: ["td", "th"], within: ["tr", "table"] },
  th: { closes: ["td", "th"], within: ["tr", "table"] },
  tr: { closes: ["tr"], within: ["table"] },
  li: { closes: ["li"], within: ["ul", "ol", "menu"] },
};

/** An element still open: what closing it ends. */
interface Open {
  name: string;
  /** The item this element starts. */
  item: Item | null;
  /** A property whose value is this element's text. */
  text: { item: Item; names: string[]; value: string } | null;
}

function add(item: Item, names: string[], value: Value) {
  for (const name of names) {
    const values = item.properties.get(name);
    if (values) values.push(value);
    else item.properties.set(name, [value]);
  }
}

/**
 * Every item of the HTML: the top-level Microdata items and what its JSON-LD holds. A small
 * reader of tags beside `htmlToText`: an end tag closes the elements left open inside its
 * own, and one that matches nothing is skipped, which is enough for the markup mail holds.
 */
function readItems(html: string, budget: { left: number }): Value[] {
  const lower = lowerAscii(html);
  const found: Value[] = [];
  const stack: Open[] = [];
  // Open elements by name, so an end tag without its start costs nothing.
  const open = new Map<string, number>();
  const items: Item[] = [];
  const texts: NonNullable<Open["text"]>[] = [];
  const text = (raw: string) => {
    if (texts.length === 0 || raw === "") return;
    const decoded = decodeHTML(raw);
    for (const entry of texts)
      if (entry.value.length < RESERVATION_LIMITS.value * 8) entry.value += decoded;
  };
  const close = () => {
    const element = stack.pop()!;
    open.set(element.name, open.get(element.name)! - 1);
    if (element.item) items.pop();
    if (element.text) {
      texts.pop();
      add(element.text.item, element.text.names, element.text.value);
    }
  };
  const closeImplied = (name: string) => {
    const implied = impliedEnds[name];
    if (!implied?.closes.some((closed) => (open.get(closed) ?? 0) > 0)) return;
    const last = Math.max(0, stack.length - RESERVATION_LIMITS.impliedEndLevels);
    for (let index = stack.length - 1; index >= last; index -= 1) {
      const above = stack[index]!.name;
      if (implied.closes.includes(above)) {
        while (stack.length > index) close();
        return;
      }
      if (implied.within.includes(above)) return;
    }
  };
  let position = 0;
  while (position < html.length) {
    const start = html.indexOf("<", position);
    if (start === -1) {
      text(html.slice(position));
      break;
    }
    text(html.slice(position, start));
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 2);
      if (end === -1) break;
      position = end + 3;
      continue;
    }
    const tag = readTag(html, start);
    if (!tag) {
      position = start + 1;
      continue;
    }
    if (tag.next === -1) break;
    position = tag.next;
    const { name } = tag;
    if (tag.end) {
      if ((open.get(name) ?? 0) > 0) {
        while (stack.at(-1)!.name !== name) close();
        close();
      }
      // A word does not run into the next cell or line.
      if (name !== "a" && name !== "b" && name !== "span") text(" ");
      continue;
    }
    if (rawTextElements.has(name)) {
      const end = endTagIndex(html, lower, name, position);
      const type = decodeHTMLAttribute(tag.attributes.get("type") ?? "");
      if (name === "script" && /^\s*application\/ld\+json\s*(?:;|$)/i.test(type))
        found.push(...jsonItems(html.slice(position, end === -1 ? html.length : end), budget));
      if (end === -1) break;
      position = end;
      continue;
    }
    closeImplied(name);
    const parent = items.at(-1);
    const names = parent
      ? decodeHTMLAttribute(tag.attributes.get("itemprop") ?? "")
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 4)
          .map(term)
      : [];
    const scoped =
      tag.attributes.has("itemscope") && items.length < RESERVATION_LIMITS.depth
        ? budget.left-- > 0
        : false;
    const element: Open = { name, item: null, text: null };
    if (scoped) {
      const item: Item = {
        types: decodeHTMLAttribute(tag.attributes.get("itemtype") ?? "")
          .split(/\s+/)
          .filter(Boolean)
          .map(term),
        properties: new Map(),
      };
      element.item = item;
      // Under one name only: an item shared by several would be walked once for each, at
      // every level. An item without a name is one of its own, as in the specification.
      if (parent && names.length > 0) add(parent, names.slice(0, 1), item);
      else found.push(item);
    } else if (parent && names.length > 0 && budget.left-- > 0) {
      const attribute = valueAttributes[name];
      // `content` belongs to `meta` only, but senders write it on other elements too.
      const value =
        tag.attributes.get("content") ??
        (attribute === undefined ? undefined : tag.attributes.get(attribute));
      if (value !== undefined) add(parent, names, decodeHTMLAttribute(value));
      else if (!voidElements.has(name) && texts.length < RESERVATION_LIMITS.depth)
        element.text = { item: parent, names, value: "" };
    }
    if (voidElements.has(name)) {
      if (name === "br") text(" ");
      continue;
    }
    stack.push(element);
    open.set(name, (open.get(name) ?? 0) + 1);
    if (element.item) items.push(element.item);
    if (element.text) texts.push(element.text);
  }
  while (stack.length > 0) close();
  return found;
}

// What an item says.

const isItem = (value: Value | undefined): value is Item => typeof value === "object";
const itemOf = (item: Item | undefined, name: string) => item?.properties.get(name)?.find(isItem);
/** The first text of a property; of an item in its place, that item's name. */
function textOf(item: Item | undefined, name: string): string | null {
  for (const value of item?.properties.get(name) ?? []) {
    const text = isItem(value) ? textOf(value, "name") : clean(value);
    if (text !== null) return text;
  }
  return null;
}

/** Every item of a type `wanted` accepts, wherever it is; one is not looked into further. */
function findItems(values: Value[], wanted: (type: string) => boolean): Item[] {
  return values.filter(isItem).flatMap((item) => {
    if (item.types.some(wanted)) return [item];
    return findItems([...item.properties.values()].flat(), wanted);
  });
}

const DATE_TIME =
  /^(\d{4})-?(\d{2})-?(\d{2})(?:[T ]\s*(\d{2}):?(\d{2})(?::?\d{2}(?:[.,]\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/** `GMT+9` for a wall clock that is that far from UTC. */
function offsetName(local: string, instant: number): string {
  const minutes = Math.round((Date.parse(`${local}Z`) - instant) / 60_000);
  if (minutes === 0) return "GMT";
  const [hours, rest] = [Math.floor(Math.abs(minutes) / 60), Math.abs(minutes) % 60];
  return `GMT${minutes < 0 ? "-" : "+"}${hours}${rest === 0 ? "" : `:${String(rest).padStart(2, "0")}`}`;
}

/** Each zone's formatter: making one costs more than using it. */
const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall clock of `instant` in a zone, as `2027-01-15T22:05`. */
function wallClock(instant: number, timeZone: string): string {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    formatters.set(timeZone, formatter);
  }
  const parts = new Map(
    formatter.formatToParts(instant).map((part) => [part.type, part.value] as const),
  );
  return `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}T${parts.get("hour")}:${parts.get("minute")}`;
}

/**
 * An ISO 8601 time as senders write it, in its extended (`2027-03-05T19:00:00+11:00`) or
 * basic (`20270115T130500Z`) form. A time with an offset is a moment: it is given in the
 * place's own zone when that is known. Without that zone, an offset other than zero is
 * taken as the place's, and a moment in UTC is given in the reader's zone, with its offset. A time
 * without an offset is the place's own clock.
 */
export function reservationTime(
  value: string | null,
  placeZone: string | null,
  readerZone: string,
): ReservationTime | null {
  const match = value === null ? null : DATE_TIME.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, offset] = match;
  // An empty date of a sender's own system, such as `0001-01-01T00:00:00Z`, is none.
  if (Number(year) < 1990 || Number(year) > 2199) return null;
  const date = `${year}-${month}-${day}`;
  const written = hour === undefined ? date : `${date}T${hour}:${minute}`;
  const asUtc = Date.parse(hour === undefined ? `${date}T00:00Z` : `${written}Z`);
  // `Date.parse` moves 30 February to March; such a date is none.
  if (!Number.isFinite(asUtc) || new Date(asUtc).toISOString().slice(0, 10) !== date) return null;
  if (hour === undefined || offset === undefined) return { local: written, zone: null };
  const digits = offset.toUpperCase() === "Z" ? "0000" : offset.slice(1).replace(":", "");
  const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || "0");
  if (minutes > 14 * 60) return null;
  const instant = asUtc - (offset.startsWith("-") ? -minutes : minutes) * 60_000;
  if (placeZone !== null) return { local: wallClock(instant, placeZone), zone: null };
  if (minutes !== 0) return { local: written, zone: null };
  const local = wallClock(instant, readerZone);
  return { local, zone: offsetName(local, instant) };
}

/** A status as its last word, lowercase. */
const statusWord = (item: Item, name: string) => term(textOf(item, name) ?? "").toLowerCase();

/** The status of what is booked, from the word of its reservation and its own. */
function statusOf(word: string, about: Item): ReservationStatus {
  const event = statusWord(about, "eventStatus");
  if (/cancel/.test(word) || /cancel/.test(event)) return "cancelled";
  if (/postponed$/.test(event)) return "postponed";
  if (/^(?:reservation)?confirmed$/.test(word)) return "confirmed";
  return /(?:hold|pending)$/.test(word) ? "pending" : null;
}

function airport(flight: Item, name: string): ReservationAirport {
  const place = itemOf(flight, name);
  const text = textOf(flight, name);
  const stated = textOf(place, "iataCode")?.toUpperCase() ?? "";
  const bare = place === undefined && text !== null && /^[A-Z]{3}$/.test(text) ? text : null;
  const code = /^[A-Z]{3}$/.test(stated) ? stated : bare;
  return { code, name: text === code ? null : text };
}

function flightOf(
  flight: Item,
  status: ReservationStatus,
  readerZone: string,
): ReservationFlight | null {
  const airline = itemOf(flight, "airline") ?? itemOf(flight, "provider");
  const iata = textOf(airline, "iataCode")?.toUpperCase() ?? "";
  const code = /^[A-Z0-9]{2}$/.test(iata) ? iata : null;
  const stated = textOf(flight, "flightNumber");
  if (stated === null) return null;
  // `1`, `QF1` and `QF 001` are the same flight of QF.
  const parts = /^([A-Z][A-Z0-9]|\d[A-Z])?0*(\d{1,4}[A-Z]?)$/.exec(
    stated.toUpperCase().replaceAll(" ", ""),
  );
  const prefix = parts?.[1] ?? code;
  const from = airport(flight, "departureAirport");
  const to = airport(flight, "arrivalAirport");
  const departs = reservationTime(
    textOf(flight, "departureTime"),
    airportTimeZone(from.code),
    readerZone,
  );
  // A flight without its time and without its route says nothing the mail does not.
  if (departs === null && (from.code ?? from.name ?? to.code ?? to.name) === null) return null;
  return {
    number: parts ? [prefix, parts[2]].filter(Boolean).join(" ") : stated,
    airline: textOf(airline, "name") ?? (airline ? null : textOf(flight, "airline")),
    from,
    to,
    departs,
    arrives: reservationTime(textOf(flight, "arrivalTime"), airportTimeZone(to.code), readerZone),
    status,
  };
}

function addressOf(place: Item | undefined): string | null {
  const address = itemOf(place, "address");
  if (!address) return textOf(place, "address");
  const parts = ["streetAddress", "addressLocality", "addressRegion", "postalCode"]
    .map((name) => textOf(address, name))
    .filter((part) => part !== null);
  return parts.length > 0 ? clean([...new Set(parts)].join(", ")) : textOf(address, "name");
}

/** Two airports that cannot be one: by code, or by name when a code is missing. */
const differ = (one: ReservationAirport, other: ReservationAirport) =>
  one.code !== null && other.code !== null
    ? one.code !== other.code
    : one.name !== null && other.name !== null && one.name !== other.name;
/** The same flight stated again; a flight number may name several legs of one day. */
const sameFlight = (one: ReservationFlight, other: ReservationFlight) =>
  one.number === other.number &&
  one.departs?.local === other.departs?.local &&
  !differ(one.from, other.from) &&
  !differ(one.to, other.to);

/** One airport stated twice, with what either lacks. */
const fuller = (one: ReservationAirport, other: ReservationAirport): ReservationAirport => ({
  code: one.code ?? other.code,
  name: one.name ?? other.name,
});

/** Whether the HTML can state a reservation at all: most mail does not. */
export const mayStateReservations = (html: string) => /(?:Flight|Event)Reservation/.test(html);

/**
 * The reservations the HTML states, in its order: the flights of one booking reference
 * together, and each event with the references of its tickets. A mail may repeat a flight
 * for every passenger and state its data in both syntaxes; each is kept once. `readerZone`
 * is the zone a time is given in when the mail states a moment in UTC and fumi does not
 * know the place's zone.
 */
export function extractReservations(html: string, readerZone: string): Reservation[] {
  if (!mayStateReservations(html)) return [];
  const budget = { left: RESERVATION_LIMITS.nodes };
  const items = findItems(readItems(html, budget), (type) =>
    /^(?:Flight|Event)Reservation$/.test(type),
  );
  if (budget.left < 0) return [];
  const bookings: Reservation[] = [];
  let left = false;
  /** Adds a block, or says that one was left out. */
  const block = (made: Reservation) => {
    if (bookings.length < RESERVATION_LIMITS.bookings) bookings.push(made);
    else left = true;
  };
  const addFlight = (reference: string | null, flight: ReservationFlight) => {
    const known = bookings.filter((booking) => booking.kind === "flight");
    // The flight stated again, in this booking or without a reference.
    for (const booking of known) {
      const [other] = booking.references;
      if (other !== undefined && reference !== null && other !== reference) continue;
      const same = booking.flights.find((entry) => sameFlight(entry, flight));
      if (!same) continue;
      same.airline ??= flight.airline;
      same.arrives ??= flight.arrives;
      same.from = fuller(same.from, flight.from);
      same.to = fuller(same.to, flight.to);
      if (same.status === null || flight.status === "cancelled") same.status = flight.status;
      if (other === undefined && reference !== null && booking.flights.length === 1)
        booking.references.push(reference);
      return;
    }
    const booking = known.find(({ references }) => (references[0] ?? null) === reference);
    if (!booking)
      block({
        kind: "flight",
        references: reference === null ? [] : [reference],
        more: false,
        flights: [flight],
      });
    else if (booking.flights.length < RESERVATION_LIMITS.flights) booking.flights.push(flight);
    else booking.more = true;
  };
  const addEvent = (reference: string | null, event: Extract<Reservation, { kind: "event" }>) => {
    const known = bookings.filter(
      (booking) =>
        booking.kind === "event" &&
        booking.name === event.name &&
        booking.starts?.local === event.starts?.local,
    ) as (typeof event)[];
    // The ticket stated again: a status it lacked is this one's, if the block is its alone.
    const again = known.find(({ references }) =>
      reference === null ? references.length === 0 : references.includes(reference),
    );
    if (
      again &&
      (again.status === event.status || again.status === null || event.status === null)
    ) {
      if (again.references.length <= 1) again.status ??= event.status;
      return;
    }
    // Another ticket: a cancelled one stays apart from those that are not.
    const booking = known.find(({ status }) => status === event.status);
    if (!booking) block({ ...event, references: reference === null ? [] : [reference] });
    else if (reference === null) return;
    else if (booking.references.length < RESERVATION_LIMITS.references)
      booking.references.push(reference);
    else booking.more = true;
  };
  for (const item of items) {
    const reference = textOf(item, "reservationNumber") ?? textOf(item, "reservationId");
    // Read once for all that the reservation is for.
    const word = statusWord(item, "reservationStatus");
    for (const about of item.properties.get("reservationFor")?.filter(isItem) ?? []) {
      const status = statusOf(word, about);
      if (item.types.includes("FlightReservation")) {
        const flight = flightOf(about, status, readerZone);
        if (flight) addFlight(reference, flight);
        continue;
      }
      const name = textOf(about, "name");
      if (name === null) continue;
      addEvent(reference, {
        kind: "event",
        references: [],
        more: false,
        status,
        name,
        starts: reservationTime(textOf(about, "startDate"), null, readerZone),
        ends: reservationTime(textOf(about, "endDate"), null, readerZone),
        venue: textOf(about, "location"),
        address: addressOf(itemOf(about, "location")),
      });
    }
  }
  const last = bookings.at(-1);
  if (left && last) last.more = true;
  return bookings;
}
