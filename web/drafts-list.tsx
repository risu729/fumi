import { Link } from "@tanstack/react-router";
import { useEffect } from "react";
import type { DraftRow } from "../src/web/web-context.ts";
import { setReadingOrder } from "./reading-order.ts";
import { useReturnToRow } from "./row-focus.ts";
import { Bar, WriteButton } from "./shell.tsx";
import { receivedTime } from "./time.ts";
import { WaitingList } from "./waiting.tsx";
import type { getDrafts } from "./writing.ts";

export type DraftsData = Awaited<ReturnType<typeof getDrafts>>;

/** The top of Sent: what went out, what waits for its time, and what is not sent yet. */
export function SentBar() {
  const tab =
    "flex h-11 items-center border-b-2 border-transparent px-3 text-[15px] text-muted hover:text-text aria-[current]:border-text aria-[current]:font-semibold aria-[current]:text-text";
  return (
    <>
      <Bar title="Sent">
        <WriteButton />
      </Bar>
      <nav aria-label="Sent" className="flex border-b border-line px-1">
        <Link to="/sent" activeOptions={{ exact: true, includeSearch: false }} className={tab}>
          Sent
        </Link>
        <Link to="/scheduled" className={tab}>
          Scheduled
        </Link>
        <Link to="/drafts" className={tab}>
          Drafts
        </Link>
      </nav>
    </>
  );
}

/** Drafts not sent, the last changed first. `loaded` is null while they are read. */
export function DraftsList({ loaded }: { loaded: DraftsData | null }) {
  // The arrows of an opened mail follow no list that is not beside it.
  useEffect(() => setReadingOrder([]), []);
  useReturnToRow(loaded?.status === "ready");
  return (
    <div className="mx-auto max-w-3xl">
      <SentBar />
      {loaded === null ? (
        <WaitingList words="Loading drafts" />
      ) : loaded.status === "not_allowed" ? (
        <p className="px-4 py-6 text-sm text-muted">This sign-in may not write mail.</p>
      ) : loaded.status !== "ready" ? (
        <p className="px-4 py-6 text-sm text-muted">
          Drafts could not be loaded. Reload to try again.
        </p>
      ) : loaded.rows.length === 0 ? (
        <p className="px-4 py-6 text-sm text-muted">
          No drafts. What you or an agent write is kept here until it is sent.
        </p>
      ) : (
        <>
          <ul>
            {loaded.rows.map((draft) => (
              <Row key={draft.id} draft={draft} now={loaded.now} timeZone={loaded.timeZone} />
            ))}
          </ul>
          {loaded.more ? (
            <p className="px-4 py-4 text-sm text-muted">Older drafts are not listed here.</p>
          ) : null}
        </>
      )}
    </div>
  );
}

const HOW = { reply: "Reply", forward: "Forward" } as const;

/** One draft: whom it goes to and what it says. React writes every text here as text only. */
function Row({ draft, now, timeZone }: { draft: DraftRow; now: number; timeZone: string }) {
  const changed = receivedTime(draft.updatedAt, now, timeZone);
  return (
    <li data-draft={draft.id} className="border-b border-line">
      <Link
        to="/write"
        search={{ draft: draft.id }}
        className="block px-4 py-[7px] hover:bg-hover aria-[current]:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text"
      >
        <span className="flex items-baseline justify-between gap-3">
          <span className="truncate text-[15px] leading-5 font-semibold">
            {draft.to ? (
              `To ${draft.to.address}${draft.to.others > 0 ? ` and ${draft.to.others} more` : ""}`
            ) : (
              <span className="text-muted">No recipients yet</span>
            )}
          </span>
          {changed ? (
            <time
              dateTime={draft.updatedAt}
              title={changed.full}
              className="shrink-0 text-xs text-faint tabular-nums"
            >
              {changed.short}
            </time>
          ) : null}
        </span>
        <span className="flex items-center gap-2 text-sm leading-5">
          <span className="min-w-0 flex-1 truncate text-faint">
            <span className="text-text">{draft.subject || "(no subject)"}</span>
            {draft.preview ? `\u2002${draft.preview}` : null}
          </span>
          {draft.how ? <span className="shrink-0 text-xs text-faint">{HOW[draft.how]}</span> : null}
        </span>
      </Link>
    </li>
  );
}
