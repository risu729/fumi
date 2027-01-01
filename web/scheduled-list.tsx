import { Link } from "@tanstack/react-router";
import Clock from "lucide-react/icons/clock";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import { useEffect } from "react";
import type { WaitingRow } from "../src/web/web-context.ts";
import { SentBar } from "./drafts-list.tsx";
import { Glyph } from "./mail-parts.tsx";
import { useOwnZone } from "./own-zone.ts";
import { setReadingOrder } from "./reading-order.ts";
import { useReturnToRow } from "./row-focus.ts";
import { comingTime, receivedTime } from "./time.ts";
import { WaitingList } from "./waiting.tsx";
import type { getWaiting } from "./writing.ts";

export type ScheduledData = Awaited<ReturnType<typeof getWaiting>>;

/** Mail that could not go at its time, then mail that waits for it. `loaded` is null while
 * they are read. */
export function ScheduledList({ loaded }: { loaded: ScheduledData | null }) {
  // The arrows of an opened mail follow no list that is not beside it.
  useEffect(() => setReadingOrder([]), []);
  useReturnToRow(loaded?.status === "ready");
  return (
    <div className="mx-auto max-w-3xl">
      <SentBar />
      {loaded === null ? (
        <WaitingList words="Loading scheduled mail" />
      ) : loaded.status === "not_allowed" ? (
        <p className="px-4 py-6 text-sm text-muted">This sign-in may not write mail.</p>
      ) : loaded.status !== "ready" ? (
        <p className="px-4 py-6 text-sm text-muted">
          Scheduled mail could not be loaded. Reload to try again.
        </p>
      ) : loaded.rows.length === 0 ? (
        <p className="px-4 py-6 text-sm text-muted">
          Nothing waits to be sent. The clock beside Send gives a mail its time.
        </p>
      ) : (
        <>
          <ul>
            {loaded.rows.map((mail) => (
              <Row key={mail.id} mail={mail} now={loaded.now} timeZone={loaded.timeZone} />
            ))}
          </ul>
          {loaded.more ? (
            <p className="px-4 py-4 text-sm text-muted">There are more than are listed here.</p>
          ) : null}
        </>
      )}
    </div>
  );
}

/** One mail with its time. React writes every text here as text only. */
function Row({ mail, now, ...row }: { mail: WaitingRow; now: number; timeZone: string }) {
  const timeZone = useOwnZone(row.timeZone);
  const at = receivedTime(mail.at, now, timeZone);
  return (
    <li data-waiting={mail.id} className="border-b border-line">
      <Link
        to="/sent/$id"
        params={{ id: mail.id }}
        className="block px-4 py-[7px] hover:bg-hover aria-[current]:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text"
      >
        <span className="flex items-baseline justify-between gap-3">
          <span className="truncate text-[15px] leading-5 font-semibold">
            {mail.to ? (
              `To ${mail.to.address}${mail.to.others > 0 ? ` and ${mail.to.others} more` : ""}`
            ) : (
              <span className="text-muted">Its text is no longer kept</span>
            )}
          </span>
          <time
            dateTime={mail.at}
            title={at?.full}
            className={`shrink-0 text-xs tabular-nums ${mail.held === null ? "text-muted" : "text-faint"}`}
          >
            {mail.held === null ? comingTime(mail.at, now, timeZone) : at?.short}
          </time>
        </span>
        <span className="flex items-center gap-2 text-sm leading-5">
          <span className="min-w-0 flex-1 truncate text-faint">
            <span className="text-text">{mail.subject || "(no subject)"}</span>
            {mail.preview ? `\u2002${mail.preview}` : null}
          </span>
          {mail.held === null ? (
            <Glyph icon={Clock} word="Waits for its time" className="shrink-0 text-faint" />
          ) : (
            <Glyph
              icon={TriangleAlert}
              word="Not sent"
              alone
              className="shrink-0 text-[13px] font-semibold text-warn"
            />
          )}
        </span>
      </Link>
    </li>
  );
}
