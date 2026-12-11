import { Link, createFileRoute } from "@tanstack/react-router";
import ArrowLeft from "lucide-react/icons/arrow-left";
import Archive from "lucide-react/icons/archive";
import type { SentListRow } from "../../src/web-context.ts";
import { LoadFailed } from "../load-failed.tsx";
import { Glyph } from "../mail-parts.tsx";
import { getSentList } from "../mail.ts";
import { Delivery } from "../sent-parts.tsx";
import { Shell } from "../shell.tsx";
import { receivedTime } from "../time.ts";

/** The position an "Older sent mail" link carries; anything else in the address is none. */
const position = (search: Record<string, unknown>) =>
  typeof search["page"] === "string" && search["page"] !== "" ? search["page"] : null;

export const Route = createFileRoute("/sent")({
  validateSearch: (search: Record<string, unknown>): { page?: string } => {
    const page = position(search);
    return page === null ? {} : { page };
  },
  loaderDeps: ({ search }) => ({ page: position(search) }),
  loader: ({ deps }) => getSentList({ data: { page: deps.page } }),
  component: Sent,
  errorComponent: LoadFailed,
});

function Sent() {
  const loaded = Route.useLoaderData();
  const later = position(Route.useSearch()) !== null;
  return (
    <Shell>
      <div className="mx-auto max-w-3xl">
        <header className="sticky top-0 z-[1] flex items-center gap-2 border-b border-line bg-surface px-3 py-1.5">
          <Link
            to="/"
            aria-label="Back to mail"
            title="Mail"
            className="flex size-11 items-center justify-center rounded-full text-muted hover:bg-hover"
          >
            <ArrowLeft aria-hidden="true" size={20} strokeWidth={1.8} />
          </Link>
          <h1 className="text-xl font-semibold">Sent</h1>
        </header>
        <main>
          {loaded.status === "ready" ? (
            <>
              {later ? (
                <p className="border-b border-line px-5 text-sm">
                  <Link to="/sent" className="inline-flex min-h-11 items-center text-accent">
                    Newest sent mail
                  </Link>
                </p>
              ) : null}
              {loaded.rows.length === 0 ? (
                <p className="px-5 py-6 text-sm text-muted">No sent mail.</p>
              ) : (
                <ul>
                  {loaded.rows.map((mail) => (
                    <Row key={mail.id} mail={mail} now={loaded.now} timeZone={loaded.timeZone} />
                  ))}
                </ul>
              )}
              {loaded.older === null ? null : (
                <p className="px-5 py-2 text-sm">
                  <Link
                    to="/sent"
                    search={{ page: loaded.older }}
                    className="inline-flex min-h-11 items-center text-accent"
                  >
                    Older sent mail
                  </Link>
                </p>
              )}
            </>
          ) : loaded.status === "not_allowed" ? (
            <p className="px-5 py-6 text-sm text-muted">This sign-in may not read mail.</p>
          ) : loaded.status === "page_gone" ? (
            <p className="px-5 py-6 text-sm text-muted">
              This page is no longer available.{" "}
              <Link to="/sent" className="inline-flex min-h-11 items-center text-accent">
                Newest sent mail
              </Link>
            </p>
          ) : (
            <p className="px-5 py-6 text-sm text-muted">
              Sent mail could not be loaded. Reload to try again.
            </p>
          )}
        </main>
      </div>
    </Shell>
  );
}

/**
 * One sent mail. A send through fumi opens its own page; imported sent mail is a mail
 * like any other and opens the mail page. Every text here is the sender's or a
 * recipient's: React writes it as text only. The link covers the whole row.
 */
function Row(props: { mail: SentListRow; now: number; timeZone: string }) {
  const { mail } = props;
  const sent = receivedTime(mail.sentAt, props.now, props.timeZone);
  const link =
    "block after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent";
  const text = (
    <>
      <span className="flex items-baseline justify-between gap-3">
        <span className="truncate text-[15px] font-semibold">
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
            className="shrink-0 text-[13px] text-muted tabular-nums"
          >
            {sent.short}
          </time>
        ) : null}
      </span>
      <span className="block truncate">{mail.subject || "(no subject)"}</span>
      {mail.preview ? (
        <span className="block truncate text-sm text-muted">{mail.preview}</span>
      ) : null}
    </>
  );
  return (
    <li data-sent={mail.id} className="relative border-b border-line px-5 py-3.5 hover:bg-hover">
      {mail.imported ? (
        <Link to="/m/$id" params={{ id: mail.id }} className={link}>
          {text}
        </Link>
      ) : (
        <Link to="/sent/$id" params={{ id: mail.id }} className={link}>
          {text}
        </Link>
      )}
      {mail.imported || mail.delivery ? (
        <p className="mt-1 flex gap-3 text-[13px] text-muted">
          {mail.imported ? <Glyph icon={Archive} word="Imported" alone /> : null}
          {mail.delivery ? <Delivery delivery={mail.delivery} /> : null}
        </p>
      ) : null}
    </li>
  );
}
