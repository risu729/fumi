import { Link } from "@tanstack/react-router";
import Archive from "lucide-react/icons/archive";
import { useEffect } from "react";
import type { SentListRow } from "../src/web/web-context.ts";
import { Glyph } from "./mail-parts.tsx";
import type { getSentList } from "./mail.ts";
import { setOpenings } from "./opening.ts";
import { setReadingOrder } from "./reading-order.ts";
import { useReturnToRow } from "./row-focus.ts";
import { Delivery } from "./sent-parts.tsx";
import { SentBar } from "./drafts-list.tsx";
import { receivedTime } from "./time.ts";
import { WaitingList } from "./waiting.tsx";

export type SentData = Awaited<ReturnType<typeof getSentList>>;

/**
 * Mail that was sent, newest first; `later`: a page that starts below the newest. `loaded` is
 * null while it is read.
 */
export function SentList({ loaded, later }: { loaded: SentData | null; later: boolean }) {
  // The arrows of an opened mail follow no list that is not beside it.
  useEffect(() => setReadingOrder([]), []);
  useReturnToRow(loaded?.status === "ready");
  useEffect(() => {
    if (loaded?.status !== "ready") return;
    setOpenings(
      loaded.rows.map((mail) => ({
        id: mail.id,
        // The row says who it went to, its page first who sent it.
        who: null,
        subject: mail.subject,
        logo: null,
        at: mail.sentAt,
      })),
      loaded.timeZone,
    );
  }, [loaded]);
  return (
    <div className="mx-auto max-w-3xl">
      <SentBar />
      <div>
        {loaded === null ? (
          <WaitingList words="Loading sent mail" />
        ) : loaded.status === "ready" ? (
          <>
            {later ? (
              <p className="border-b border-line px-4 text-sm">
                <Link to="/sent" className="inline-flex min-h-11 items-center text-text">
                  Newest sent mail
                </Link>
              </p>
            ) : null}
            {loaded.rows.length === 0 ? (
              <p className="px-4 py-6 text-sm text-muted">No sent mail.</p>
            ) : (
              <ul>
                {loaded.rows.map((mail) => (
                  <Row key={mail.id} mail={mail} now={loaded.now} timeZone={loaded.timeZone} />
                ))}
              </ul>
            )}
            {loaded.older === null ? null : (
              <p className="px-4 py-2 text-sm">
                <Link
                  to="/sent"
                  search={{ page: loaded.older }}
                  className="inline-flex min-h-11 items-center text-text"
                >
                  Older sent mail
                </Link>
              </p>
            )}
          </>
        ) : loaded.status === "not_allowed" ? (
          <p className="px-4 py-6 text-sm text-muted">This sign-in may not read mail.</p>
        ) : loaded.status === "page_gone" ? (
          <p className="px-4 py-6 text-sm text-muted">
            This page is no longer available.{" "}
            <Link to="/sent" className="inline-flex min-h-11 items-center text-text">
              Newest sent mail
            </Link>
          </p>
        ) : (
          <p className="px-4 py-6 text-sm text-muted">
            Sent mail could not be loaded. Reload to try again.
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * One sent mail. A send through fumi opens its own page; imported sent mail is a mail
 * like any other and opens the mail page. Every text here is the sender's or a
 * recipient's: React writes it as text only. The link is the whole row.
 */
function Row(props: { mail: SentListRow; now: number; timeZone: string }) {
  const { mail } = props;
  const sent = receivedTime(mail.sentAt, props.now, props.timeZone);
  const link =
    "block px-4 py-[7px] hover:bg-hover aria-[current]:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text";
  const text = (
    <>
      <span className="flex items-baseline justify-between gap-3">
        <span className="truncate text-[15px] leading-5 font-semibold">
          {mail.to ? (
            `To ${mail.to.address}${mail.to.others > 0 ? ` and ${mail.to.others} more` : ""}`
          ) : (
            <span className="text-muted">No recipients</span>
          )}
        </span>
        {sent && mail.sentAt ? (
          <time
            dateTime={mail.sentAt}
            title={sent.full}
            className="shrink-0 text-xs text-faint tabular-nums"
          >
            {sent.short}
          </time>
        ) : null}
      </span>
      <span className="flex items-center gap-2 text-sm leading-5">
        <span className="min-w-0 flex-1 truncate text-faint">
          <span className="text-text">{mail.subject || "(no subject)"}</span>
          {mail.preview ? `\u2002${mail.preview}` : null}
        </span>
        {mail.imported ? (
          <Glyph icon={Archive} word="Imported" className="shrink-0 text-faint" />
        ) : null}
        {mail.delivery ? <Delivery delivery={mail.delivery} /> : null}
      </span>
    </>
  );
  return (
    <li data-sent={mail.id} className="border-b border-line">
      {mail.imported ? (
        <Link to="/m/$id" params={{ id: mail.id }} className={link}>
          {text}
        </Link>
      ) : (
        <Link to="/sent/$id" params={{ id: mail.id }} className={link}>
          {text}
        </Link>
      )}
    </li>
  );
}
