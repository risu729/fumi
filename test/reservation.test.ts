import { describe, expect, it } from "vitest";
import {
  extractReservations,
  RESERVATION_LIMITS,
  type Reservation,
  reservationTime,
} from "../src/extraction/reservation.ts";
import { airportTimeZone } from "../src/extraction/airport-time-zones.ts";
import { reservationSpan, reservationWhen } from "../web/reservation-time.ts";

// Synthetic mail in the shapes senders use, found by reading the property names of real
// mail (2026-12-24): a JSON array with a flight for each leg and a trailing `{}`, times in
// ISO 8601's basic form in UTC, and offsets without a colon.
const script = (value: unknown, type = "application/ld+json") =>
  `<html><head><script type="${type}">${JSON.stringify(value)}</script></head><body><p>Hi</p></body></html>`;
const flight = (over: Record<string, unknown> = {}, reservation: Record<string, unknown> = {}) => ({
  "@context": "http://schema.org",
  "@type": "FlightReservation",
  reservationNumber: "K7Q2MX",
  reservationStatus: "http://schema.org/Confirmed",
  underName: { "@type": "Person", name: "Synthetic Passenger" },
  reservationFor: {
    "@type": "Flight",
    flightNumber: "21",
    airline: { "@type": "Airline", name: "Sora Air", iataCode: "S0" },
    departureAirport: { "@type": "Airport", name: "Tokyo Haneda", iataCode: "HND" },
    departureTime: "20270115T130500Z",
    arrivalAirport: { "@type": "Airport", name: "Sydney", iataCode: "SYD" },
    arrivalTime: "20270115T224000Z",
    ...over,
  },
  ...reservation,
});
const event = (over: Record<string, unknown> = {}, reservation: Record<string, unknown> = {}) => ({
  "@context": "https://schema.org",
  "@type": "EventReservation",
  reservationNumber: "TK-1",
  reservationStatus: "Confirmed",
  url: "https://tickets.example/manage",
  modifyReservationUrl: "https://tickets.example/change",
  reservationFor: {
    "@type": "MusicEvent",
    name: "Harbour Lights Orchestra",
    startDate: "2027-03-05T19:00:00+1100",
    endDate: "2027-03-05T21:30:00+1100",
    location: {
      "@type": "Place",
      name: "Aoba City Hall",
      address: {
        "@type": "PostalAddress",
        streetAddress: "1-2-3 Aoba",
        addressLocality: "Minato-cho",
        addressCountry: "AU",
      },
    },
    ...over,
  },
  ...reservation,
});
const read = (html: string) => extractReservations(html, "Asia/Tokyo");
const first = (html: string) => {
  const [reservation] = read(html);
  if (!reservation) throw new Error("no reservation");
  return reservation;
};
const flightsOf = (reservation: Reservation) =>
  reservation.kind === "flight" ? reservation.flights : [];

describe("reservations in a mail's HTML", () => {
  it("reads the flights of a booking from JSON-LD, in their airports' local times", () => {
    const back = flight({
      flightNumber: "S0705",
      departureAirport: { "@type": "Airport", name: "Sydney", iataCode: "SYD" },
      departureTime: "2027-01-16T12:15:00+11:00",
      arrivalAirport: { "@type": "Airport", name: "Hobart", iataCode: "HBA" },
      arrivalTime: "2027-01-16T14:05",
    });
    expect(read(script([flight(), back, {}]))).toEqual([
      {
        kind: "flight",
        references: ["K7Q2MX"],
        more: false,
        flights: [
          {
            number: "S0 21",
            airline: "Sora Air",
            from: { code: "HND", name: "Tokyo Haneda" },
            to: { code: "SYD", name: "Sydney" },
            departs: { local: "2027-01-15T22:05", zone: null },
            arrives: { local: "2027-01-16T09:40", zone: null },
            status: "confirmed",
          },
          {
            number: "S0 705",
            airline: "Sora Air",
            from: { code: "SYD", name: "Sydney" },
            to: { code: "HBA", name: "Hobart" },
            departs: { local: "2027-01-16T12:15", zone: null },
            arrives: { local: "2027-01-16T14:05", zone: null },
            status: "confirmed",
          },
        ],
      },
    ]);
  });

  it("reads an event, and nothing a link could be made of", () => {
    const html = script([event(), { "@type": "EmailMessage", potentialAction: { url: "x" } }]);
    expect(read(html)).toEqual([
      {
        kind: "event",
        references: ["TK-1"],
        more: false,
        status: "confirmed",
        name: "Harbour Lights Orchestra",
        starts: { local: "2027-03-05T19:00", zone: null },
        ends: { local: "2027-03-05T21:30", zone: null },
        venue: "Aoba City Hall",
        address: "1-2-3 Aoba, Minato-cho",
      },
    ]);
    expect(JSON.stringify(read(html))).not.toContain("https:");
  });

  it("reads Microdata: nested items, attributes and text", () => {
    const html = `<body><div itemscope itemtype="http://schema.org/FlightReservation">
      <meta itemprop="reservationNumber" content="A&amp;B12">
      <link itemprop="reservationStatus" href="http://schema.org/Confirmed"/>
      <table itemprop="reservationFor" itemscope itemtype="http://schema.org/Flight"><tr>
        <td><b itemprop="flightNumber">SO&nbsp;21</b> <!-- <b itemprop="flightNumber">no</b> -->
        <td itemprop="departureAirport" itemscope itemtype="http://schema.org/Airport">
          <span itemprop="name">Tokyo <i>Haneda</i></span><meta itemprop="iataCode" content="HND"></td>
        <td itemprop="arrivalAirport" itemscope itemtype="http://schema.org/Airport">
          <span itemprop="name">Sydney</span><meta itemprop="iataCode" content="SYD"></td>
        <td><time itemprop="departureTime" datetime="2027-01-15T22:05:00+09:00">tonight</time></i></td>
      </tr></table></div><p>After</p></body>`;
    expect(read(html)).toEqual([
      {
        kind: "flight",
        references: ["A&B12"],
        more: false,
        flights: [
          {
            number: "SO 21",
            airline: null,
            from: { code: "HND", name: "Tokyo Haneda" },
            to: { code: "SYD", name: "Sydney" },
            departs: { local: "2027-01-15T22:05", zone: null },
            arrives: null,
            status: "confirmed",
          },
        ],
      },
    ]);
  });

  it("finds reservations in a graph and under another item", () => {
    expect(read(script({ "@context": "https://schema.org", "@graph": [event()] }))).toHaveLength(1);
    expect(read(script({ "@type": "EmailMessage", about: event() }))).toHaveLength(1);
  });

  it("keeps a flight once for its passengers and an event's tickets together", () => {
    const passengers = [flight(), flight({}, { underName: { name: "Another Passenger" } })];
    expect(flightsOf(first(script(passengers)))).toHaveLength(1);
    const tickets = read(script([event(), event({}, { reservationNumber: "TK-2" }), event()]));
    expect(tickets).toHaveLength(1);
    expect(tickets[0]?.references).toEqual(["TK-1", "TK-2"]);
    // Two bookings in one mail stay two.
    expect(read(script([flight(), flight({}, { reservationNumber: "ZZ9" })]))).toHaveLength(2);
  });

  it.each([
    ["http://schema.org/ReservationConfirmed", "confirmed"],
    ["https://schema.org/ReservationCancelled", "cancelled"],
    ["Cancelled", "cancelled"],
    ["ReservationPending", "pending"],
    ["http://schema.org/ReservationHold", "pending"],
    ["Unconfirmed", null],
    [undefined, null],
  ])("reads the status %s as %s", (stated, status) => {
    const html = script(flight({}, { reservationStatus: stated }));
    expect(flightsOf(first(html))[0]?.status).toBe(status);
  });

  it("reads a cancelled event from the event's own status", () => {
    const html = script(event({ eventStatus: "https://schema.org/EventCancelled" }));
    expect(first(html)).toMatchObject({ status: "cancelled" });
    const later = script(event({ eventStatus: "https://schema.org/EventPostponed" }));
    expect(first(later)).toMatchObject({ status: "postponed" });
  });

  it.each([
    ["21", "QF", "QF 21"],
    ["QF21", "QF", "QF 21"],
    ["QF 0021", undefined, "QF 21"],
    ["3k512", undefined, "3K 512"],
    ["21", undefined, "21"],
    ["21A", "QF", "QF 21A"],
    ["ABC123", "QF", "ABC123"],
    ["Charter flight", "QF", "Charter flight"],
  ])("writes the flight number %s of %s as %s", (flightNumber, iataCode, number) => {
    const html = script(flight({ flightNumber, airline: { iataCode } }));
    expect(flightsOf(first(html))[0]?.number).toBe(number);
  });

  it("gives each flight its own status, and one stated again what it lacked", () => {
    const stated = (flightNumber: string, reservationStatus?: string, over = {}) =>
      flight({ flightNumber, ...over }, { reservationStatus });
    const cases: [ReturnType<typeof stated>[], [string, string | null][]][] = [
      [[stated("1"), stated("1", "Confirmed")], [["S0 1", "confirmed"]]],
      [
        [stated("1"), stated("2", "Cancelled")],
        [
          ["S0 1", null],
          ["S0 2", "cancelled"],
        ],
      ],
      [
        [stated("1"), stated("2", "Confirmed"), stated("1", "Cancelled")],
        [
          ["S0 1", "cancelled"],
          ["S0 2", "confirmed"],
        ],
      ],
    ];
    for (const [flights, expected] of cases) {
      const blocks = read(script(flights));
      expect(blocks).toHaveLength(1);
      expect(blocks.flatMap(flightsOf).map(({ number, status }) => [number, status])).toEqual(
        expected,
      );
    }
    const bare = flight(
      { airline: undefined, flightNumber: "S0 21", arrivalTime: undefined },
      { reservationNumber: undefined },
    );
    const [whole] = read(script([flight()]));
    expect(read(script([bare, flight()]))).toEqual([whole]);
    expect(read(script([flight(), bare]))).toEqual([whole]);
  });

  it("keeps a cancelled ticket apart from the others", () => {
    const ticket = (reservationNumber: string, reservationStatus?: string) =>
      event({}, { reservationNumber, reservationStatus });
    const blocks = (tickets: ReturnType<typeof ticket>[]) =>
      read(script(tickets)).map(({ references, ...rest }) => [
        references.join(" "),
        rest.kind === "event" ? rest.status : null,
      ]);
    expect(blocks([ticket("A"), ticket("B"), ticket("D", "Cancelled")])).toEqual([
      ["A B", null],
      ["D", "cancelled"],
    ]);
    expect(blocks([ticket("A"), ticket("A", "Confirmed"), ticket("B", "Confirmed")])).toEqual([
      ["A B", "confirmed"],
    ]);
  });

  it("keeps the legs of one flight number, and every flight of one reservation", () => {
    const leg = (from: string, to: string) =>
      flight({
        departureAirport: { iataCode: from },
        arrivalAirport: { iataCode: to },
        departureTime: "2027-01-15",
      });
    const legs = [leg("SYD", "SIN"), leg("SIN", "LHR"), leg("SYD", "SIN")];
    expect(flightsOf(first(script(legs)))).toHaveLength(2);
    const together = { ...legs[0], reservationFor: legs.map((entry) => entry?.reservationFor) };
    expect(flightsOf(first(script(together)))).toHaveLength(2);
  });

  it("says when the mail states more than it keeps, and shows no half of one", () => {
    const flights = Array.from({ length: RESERVATION_LIMITS.flights + 1 }, (_, index) =>
      flight({ flightNumber: String(index + 1) }),
    );
    expect(flightsOf(first(script(flights)))).toHaveLength(RESERVATION_LIMITS.flights);
    expect(first(script(flights)).more).toBe(true);
    expect(first(script(flights.slice(1))).more).toBe(false);
    const bookings = read(
      script(
        Array.from({ length: RESERVATION_LIMITS.bookings + 1 }, (_, index) =>
          flight({}, { reservationNumber: `R${index}` }),
        ),
      ),
    );
    expect(bookings).toHaveLength(RESERVATION_LIMITS.bookings);
    expect(bookings.map(({ more }) => more).lastIndexOf(true)).toBe(bookings.length - 1);
    const offers = Array.from({ length: RESERVATION_LIMITS.nodes }, () => ({ "@type": "Offer" }));
    expect(read(script([...offers, flight()]))).toEqual([]);
  });

  it("reads markup whose end tags are missing, and items nested without a name", () => {
    const item = (number: string, end: string) =>
      `<div itemscope itemtype="https://schema.org/FlightReservation">
        <span itemprop="reservationNumber" content="${number}">Booking</span>
        <table itemprop="reservationFor" itemscope itemtype="https://schema.org/Flight">
          <tr><td itemprop="flightNumber">SO 21<td itemprop="departureAirport" itemscope>
            <meta itemprop="iataCode" content="HND"><td itemprop="arrivalAirport" itemscope>
            <meta itemprop="iataCode" content="SYD">
          <tr><td itemprop="departureTime" content="2027-01-15T22:05">Friday</table>${end}`;
    const html = `<div itemscope itemtype="https://schema.org/EmailMessage">${item("A1", "")}${item("B2", "</div>")}</div>`;
    const reservations = read(html);
    expect(reservations.map(({ references }) => references)).toEqual([["A1"], ["B2"]]);
    for (const reservation of reservations)
      expect(flightsOf(reservation)).toMatchObject([
        {
          number: "SO 21",
          from: { code: "HND" },
          to: { code: "SYD" },
          departs: { local: "2027-01-15T22:05" },
        },
      ]);
  });

  it("shows nothing for data that is broken, of another kind or without a point", () => {
    for (const html of [
      "",
      "<p>A FlightReservation in words.</p>",
      '<script type="application/ld+json">{"@type":"FlightReservation",</script>',
      '<script type="application/ld+json">{"@type":"FlightReservation"',
      script(flight(), "text/javascript"),
      `<!-- ${script(flight())} -->`,
      script({ "@type": "HotelReservation", reservationFor: { name: "EventReservation" } }),
      script(flight({ flightNumber: "" })),
      script(
        flight({ departureTime: "soon", departureAirport: undefined, arrivalAirport: undefined }),
      ),
      script(event({ name: " " })),
      script({ "@type": "EventReservation", reservationNumber: "TK-1" }),
    ])
      expect(read(html)).toEqual([]);
  });

  it("keeps the sender's text to one short line without direction marks", () => {
    const name = `Late &amp;${String.fromCodePoint(0x202e)}\n  show ${"x".repeat(1000)}`;
    const reservation = first(script(event({ name })));
    const shown = reservation.kind === "event" ? reservation.name : "";
    expect(shown.startsWith("Late & show xxx")).toBe(true);
    expect([...shown]).toHaveLength(RESERVATION_LIMITS.value);
  });

  it("bounds what a hostile mail costs", () => {
    const marker = "<!-- FlightReservation -->";
    const started = Date.now();
    const size = 300_000;
    for (const html of [
      `${marker}${"<b>".repeat(size)}${"</i>".repeat(size)}`,
      `${marker}${"<div itemscope itemprop=x>".repeat(size / 10)}text`,
      `${marker}<div itemscope>${"<b itemprop=x>a".repeat(size / 10)}`,
      `${marker}${"<div itemscope itemprop='a b c d'>".repeat(40)}`,
      `<div itemscope itemtype=x/EventReservation>${"<b itemscope itemprop='reservationFor x/reservationFor name x/name'>".repeat(40)}`,
      `${marker}<tr><td><table>${"<div>".repeat(size / 10)}${"<tr></tr>".repeat(size / 10)}`,
      `${marker}${'<script type="application/ld+json">['.repeat(size / 10)}`,
      `${marker}<script type="application/ld+json">${"[".repeat(size)}${"]".repeat(size)}</script>`,
      script(flight({ flightNumber: "A".repeat(size) })),
      script({
        "@type": "FlightReservation",
        reservationStatus: Array.from({ length: 4900 }, () => " ".repeat(200)),
        reservationFor: Array.from({ length: 4900 }, () => ({})),
      }),
    ])
      read(html);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("reservation times", () => {
  it.each([
    // A moment, in the place's own zone when fumi knows it.
    ["20270115T130500Z", "Australia/Sydney", "2027-01-16T00:05", null],
    ["2027-01-15T13:05:00.000Z", "Asia/Tokyo", "2027-01-15T22:05", null],
    ["2027-01-15T22:05:00+09:00", "Australia/Sydney", "2027-01-16T00:05", null],
    // Without it, an offset is the place's; UTC says nothing about the place.
    ["2027-01-15T22:05:00+1100", null, "2027-01-15T22:05", null],
    ["2027-01-15T22:05-08", null, "2027-01-15T22:05", null],
    ["2027-01-15T13:05Z", null, "2027-01-15T22:05", "GMT+9"],
    ["2027-01-15T13:05+00:00", null, "2027-01-15T22:05", "GMT+9"],
    // The place's own clock.
    ["2027-01-15T22:05:00", "Australia/Sydney", "2027-01-15T22:05", null],
    ["2027-01-15 22:05", null, "2027-01-15T22:05", null],
    ["2027-01-15", "Australia/Sydney", "2027-01-15", null],
  ])("reads %s at %s as %s", (value, place, local, zone) => {
    expect(reservationTime(value, place, "Asia/Tokyo")).toEqual({ local, zone });
  });

  it.each([
    null,
    "",
    "15 January 2027",
    "2027-02-30",
    "0001-01-01T00:00:00Z",
    "9999-12-31T23:59:59Z",
    "2027-13-01T10:00Z",
    "2027-01-15T25:00",
    "2027-01-15T10:00+99:00",
  ])("reads %s as no time", (value) => {
    expect(reservationTime(value, null, "Asia/Tokyo")).toBeNull();
  });

  it("names the reader's offset at that moment, not at the day's start", () => {
    const at = (value: string, zone: string) => reservationTime(value, null, zone)?.zone;
    expect(at("2027-03-14T23:00Z", "America/New_York")).toBe("GMT-4");
    expect(at("2027-04-03T14:00Z", "Australia/Sydney")).toBe("GMT+11");
    expect(at("2027-01-15T13:05Z", "Asia/Kolkata")).toBe("GMT+5:30");
    expect(at("2027-01-15T13:05Z", "Europe/London")).toBe("GMT");
  });

  it("knows only zones the runtime has", () => {
    for (const code of ["HND", "SYD", "HBA", "HTI", "KEF", "YVR", "RAR"]) {
      const zone = airportTimeZone(code);
      expect(zone, code).not.toBeNull();
      expect(reservationTime("2027-01-15T13:05Z", zone, "UTC")?.zone, code).toBeNull();
    }
    expect(airportTimeZone("XXX")).toBeNull();
    expect(airportTimeZone(null)).toBeNull();
  });

  it("writes them for the page", () => {
    const now = Date.parse("2026-12-24T12:00:00Z");
    const at = (local: string, zone: string | null = null) => ({ local, zone });
    expect(reservationWhen(at("2027-01-15T22:05"), now)).toEqual({
      date: "Fri 15 Jan",
      clock: "22:05",
      zone: null,
    });
    expect(reservationWhen(at("2025-10-03"), now)).toEqual({
      date: "Fri 3 Oct 2025",
      clock: null,
      zone: null,
    });
    const starts = at("2027-03-05T19:00");
    expect(reservationSpan(starts, at("2027-03-05T21:30"), now)).toBe("Fri 5 Mar, 19:00 to 21:30");
    expect(reservationSpan(starts, at("2027-03-06T01:00"), now)).toBe(
      "Fri 5 Mar, 19:00 to Sat 6 Mar, 01:00",
    );
    expect(reservationSpan(starts, null, now)).toBe("Fri 5 Mar, 19:00");
    expect(reservationSpan(at("2027-03-05"), at("2027-03-05"), now)).toBe("Fri 5 Mar");
    expect(reservationSpan(at("2027-03-05"), at("2027-03-07"), now)).toBe("Fri 5 Mar to Sun 7 Mar");
    expect(
      reservationSpan(at("2027-03-05T19:00", "GMT+9"), at("2027-03-05T20:00", "GMT+9"), now),
    ).toBe("Fri 5 Mar, 19:00 to 20:00 GMT+9");
    expect(reservationSpan(at("2027-03-05"), at("2027-03-05T21:30"), now)).toBe(
      "Fri 5 Mar, until 21:30",
    );
    expect(reservationSpan(starts, at("2027-03-04T21:30"), now)).toBe("Fri 5 Mar, 19:00");
    expect(reservationSpan(null, null, now)).toBeNull();
  });
});
