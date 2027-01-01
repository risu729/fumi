import ArrowRight from "lucide-react/icons/arrow-right";
import Calendar from "lucide-react/icons/calendar";
import Check from "lucide-react/icons/check";
import Copy from "lucide-react/icons/copy";
import MapPin from "lucide-react/icons/map-pin";
import Plane from "lucide-react/icons/plane";
import Ticket from "lucide-react/icons/ticket";
import type {
  Reservation,
  ReservationAirport,
  ReservationFlight,
  ReservationStatus,
} from "../src/extraction/reservation.ts";
import { useCopy } from "./mail-parts.tsx";
import { reservationSpan, reservationWhen } from "./reservation-time.ts";

/**
 * The flights and events a mail states about itself (docs/reservations.md), above its
 * body: number, local times and booking reference (owner, 2026-12-24 12:01 UTC). Every
 * word here is the sender's, written as text only; nothing in it is a link.
 */
export function Reservations({ reservations, now }: { reservations: Reservation[]; now: number }) {
  return reservations.map((reservation, index) => (
    <section
      // The list never changes while the page is shown.
      // oxlint-disable-next-line react/no-array-index-key
      key={index}
      aria-label={[
        reservation.kind === "flight" ? "Flights in this mail" : "Event in this mail",
        ...(reservations.length > 1 ? reservation.references.slice(0, 1) : []),
      ].join(", ")}
      className="mt-3 max-w-[440px] rounded-2xl bg-hover"
    >
      {reservation.kind === "event" ? <Status status={reservation.status} /> : null}
      {reservation.kind === "flight" ? (
        <ol className="divide-y divide-line">
          {reservation.flights.map((flight, place) => (
            // oxlint-disable-next-line react/no-array-index-key -- As above.
            <Flight key={place} flight={flight} now={now} />
          ))}
        </ol>
      ) : (
        <Event event={reservation} now={now} />
      )}
      {reservation.references.map((reference) => (
        <Reference key={reference} value={reference} />
      ))}
      {reservation.more ? (
        <p className="border-t border-line px-4 py-2.5 text-sm text-muted">More in the mail</p>
      ) : null}
    </section>
  ));
}

/** Only what changes what the owner would do: a confirmed booking needs no word. */
function Status({ status }: { status: ReservationStatus }) {
  if (status === null || status === "confirmed") return null;
  return (
    <p className="px-4 pt-3.5 text-[15px] font-semibold text-warn">
      {{ cancelled: "Cancelled", postponed: "Postponed", pending: "Not confirmed yet" }[status]}
    </p>
  );
}

function Flight({ flight, now }: { flight: ReservationFlight; now: number }) {
  const times = [flight.departs, flight.arrives].filter((time) => time !== null);
  const local = times.length > 0 && times.every((time) => time.zone === null);
  return (
    <li>
      <Status status={flight.status} />
      <div className="px-4 py-3.5">
        <p className="flex items-center gap-2 pb-2 text-sm">
          <Plane aria-hidden="true" size={17} strokeWidth={1.8} className="shrink-0" />
          <span className="sr-only">Flight </span>
          <b className="min-w-0 truncate font-semibold">{flight.number}</b>
          <span className="min-w-0 flex-1 truncate text-muted">{flight.airline}</span>
          {local ? <span className="shrink-0 text-[13px] text-muted">Local times</span> : null}
        </p>
        <div className="flex gap-3">
          <End word="Departs" at={flight.departs} airport={flight.from} now={now} />
          <ArrowRight
            aria-hidden="true"
            size={19}
            strokeWidth={1.8}
            className="mt-1.5 shrink-0 text-muted"
          />
          <End word="Arrives" at={flight.arrives} airport={flight.to} now={now} right />
        </div>
      </div>
    </li>
  );
}

function End({
  word,
  at,
  airport,
  now,
  right = false,
}: {
  word: string;
  at: ReservationFlight["departs"];
  airport: ReservationAirport;
  now: number;
  right?: boolean;
}) {
  const when = at && reservationWhen(at, now);
  return (
    <div className={`min-w-0 flex-1 ${right ? "text-right" : ""}`}>
      <span className="sr-only">{`${word} `}</span>
      {when ? (
        <p className="text-[26px]/8 font-semibold tabular-nums">
          {when.clock ?? when.date}
          {when.zone ? <span className="text-[13px] text-muted">{` ${when.zone}`}</span> : null}
        </p>
      ) : null}
      <p className="text-sm wrap-anywhere">
        <b className="font-semibold">{airport.code}</b>
        {airport.name ? ` ${airport.name}` : null}
      </p>
      {when?.clock ? <p className="text-[13px] text-muted">{when.date}</p> : null}
    </div>
  );
}

function Event({ event, now }: { event: Extract<Reservation, { kind: "event" }>; now: number }) {
  const when = reservationSpan(event.starts, event.ends, now);
  return (
    <div className="px-4 py-3.5">
      <p className="flex gap-2 text-[17px]/6 font-semibold">
        <Ticket aria-hidden="true" size={18} strokeWidth={1.8} className="mt-[3px] shrink-0" />
        <span className="min-w-0 wrap-anywhere">{event.name}</span>
      </p>
      {when ? (
        <p className="flex gap-2 pt-2.5 text-[15px]/[21px]">
          <Calendar
            aria-hidden="true"
            size={18}
            strokeWidth={1.8}
            className="mt-px shrink-0 text-muted"
          />
          <span>{when}</span>
        </p>
      ) : null}
      {(event.venue ?? event.address) ? (
        <p className="flex gap-2 pt-1.5 text-[15px]/[21px]">
          <MapPin
            aria-hidden="true"
            size={18}
            strokeWidth={1.8}
            className="mt-px shrink-0 text-muted"
          />
          <span className="min-w-0 wrap-anywhere">
            {event.venue}
            {event.address && event.address !== event.venue ? (
              <span className="block text-[13px]/[19px] text-muted">{event.address}</span>
            ) : null}
          </span>
        </p>
      ) : null}
    </div>
  );
}

function Reference({ value }: { value: string }) {
  const { result, copy } = useCopy(value);
  return (
    <div className="flex min-h-14 items-center gap-2 border-t border-line pr-1.5 pl-4">
      <p className="min-w-0 flex-1">
        <span className="block text-[13px]/[18px] text-muted">Booking reference</span>
        <span className="block font-mono text-[17px]/6 font-semibold wrap-anywhere">{value}</span>
      </p>
      {/* Outside the button, whose name stays the action: a status is read out. */}
      <output className="shrink-0 text-sm text-muted">
        {result === null ? "" : result.copied ? "Copied" : "Not copied"}
      </output>
      <button
        type="button"
        aria-label={`Copy booking reference ${value}`}
        title={`Copy booking reference ${value}`}
        onClick={() => void copy()}
        className="flex size-11 shrink-0 items-center justify-center rounded-xl hover:bg-line"
      >
        {result?.copied ? (
          <Check aria-hidden="true" size={19} strokeWidth={1.8} />
        ) : (
          <Copy aria-hidden="true" size={19} strokeWidth={1.8} />
        )}
      </button>
    </div>
  );
}
