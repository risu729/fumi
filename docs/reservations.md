# Reservations

Some mail repeats what it says as data: a booking confirmation carries the
flight number, the times and the booking reference in the vocabulary of
[schema.org](https://schema.org/FlightReservation). fumi reads flights and
events from it and shows them above the mail's body, so the owner finds them
without reading the mail (owner, 2026-12-24 12:01 UTC: "yes, put it in", to the
proposal to show a flight's number, times and booking reference, read from the
mail, only for authenticated senders).

Status: implemented on the web client's mail page. The MCP tools do not return
reservations.

## What is read

`extractReservations` in `src/extraction/reservation.ts` reads the stored HTML
part, its first 1 MiB (`RESERVATION_LIMITS`), in both forms senders use:

- JSON-LD: `<script type="application/ld+json">`, as an object, an array or an
  `@graph`;
- Microdata: `itemscope`, `itemtype` and `itemprop` in the mail's markup.

Both are needed. Of the newest HTML mail of each of 1,395 sender addresses in
the 12 months to 2026-12-24, 51 carried schema.org data: 42 as Microdata and 9
as JSON-LD. No stored mail carries it as a MIME part of its own, the form a
draft of the IETF's `sml` working group proposes.

| Type | What is kept |
| --- | --- |
| `FlightReservation` | reference, and for each flight its status, number, airline, airports (IATA code and name), departure and arrival time |
| `EventReservation` | references, status, and the event's name, start, end, venue and address |

Everything else is ignored: other reservation types, which the measured mail did
not have, offers, and `ViewAction` buttons, whose links the body has already.
The flights of one reference form one block. A flight stated again for another
passenger, or in the other form, is shown once, and an event's tickets share one
block with a reference each. A block that leaves something out says "More in the
mail". Broken data is no data, and neither is data of more than 10,000 nodes:
the mail opens without a block.

## When it is shown

The block states the sender's words in fumi's own layout, so it appears only
when all of these hold (`readMailReservations` in `src/web/mail-queries.ts`,
`src/web/web-mail.ts`):

- fumi received the mail itself. Imported mail has no verdict of Cloudflare's;
- the From domain is [authenticated](dkim.md) by Cloudflare's verdict at
  receipt;
- its remote images would load by themselves (`mayLoadRemoteImages`): not for
  mail that routing flagged as spam or has not decided yet. Mail that never went
  to routing, such as mail from before it, passes, as it does for images.

Authentication proves the domain, not that the booking exists. So the block is
text only: no link, no button but the one that copies the reference, no address
from the data that fumi would load, and each value is cut to one line of at most
200 characters without control or direction characters.

## Times

Senders write one moment in several ways, and a flight is read in the airport's
time. `reservationTime` follows this order:

| Stated | Shown |
| --- | --- |
| no offset (`2027-01-15T22:05`), or a date alone | as written: the place's own clock |
| an offset or `Z`, at an airport fumi knows | that moment on the airport's clock |
| another offset than zero, elsewhere (`2027-03-05T19:00:00+1100`) | as written: the offset is taken as the place's |
| `Z` or `+00:00`, elsewhere | that moment in the owner's zone, with its offset (`GMT+9`) |

One airline writes both ends of a flight in UTC, in ISO 8601's basic form
(`20270115T130500Z`), so without the airport's zone the block would show a wrong
clock. `src/extraction/airport-time-zones.ts` lists Japan's airports, the larger
ones of Australia and New Zealand and the large ones elsewhere. An airport that
is missing falls to the rows below it, never to a wrong time without a label.

## Why it is read at opening

The page reads the HTML part when it opens, beside its other reads, and the
original's header only when the HTML states a reservation. Nothing is stored, so
a better reader applies to mail already received, and no table repeats booking
data. A search or a list of coming trips would need stored rows; nobody asked
for one.
