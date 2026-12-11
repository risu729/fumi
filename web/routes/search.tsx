import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import ArrowLeft from "lucide-react/icons/arrow-left";
import SearchIcon from "lucide-react/icons/search";
import type { MailSearchInvalid } from "../../src/web-context.ts";
import { LoadFailed } from "../load-failed.tsx";
import { MailList } from "../mail-list.tsx";
import { searchMail } from "../mail.ts";
import { Shell } from "../shell.tsx";

/**
 * What the address holds of the search. The router reads each value of the address as
 * JSON where it can, so `?q=4821`, as a form sent before the page's script ran writes
 * it, arrives as a number: such a value is taken back as its text. (Quotes around the
 * whole text are lost that way; the page's own links keep them.)
 */
function query(search: Record<string, unknown>) {
  const value = search["q"];
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return value !== null && typeof value === "object" ? JSON.stringify(value) : "";
}
/** The position a "More results" link carries; anything else is none. */
const position = (search: Record<string, unknown>) =>
  typeof search["page"] === "string" && search["page"] !== "" ? search["page"] : null;

/** Why a search could not run, in words. */
const INVALID: Record<MailSearchInvalid, string> = {
  short: "Search for at least 3 characters.",
  long: "This search is too long.",
  characters: "This search has characters that cannot be searched for.",
  operator:
    "Use from:, to:, subject:, after:, before:, has:attachment, in:inbox or in:sent with a value.",
  date: "Write dates as YYYY-MM-DD, such as after:2026-12-01.",
  empty: "Type something to search for.",
};

export const Route = createFileRoute("/search")({
  validateSearch: (search: Record<string, unknown>): { q?: string; page?: string } => {
    const q = query(search);
    const page = position(search);
    return { ...(q === "" ? {} : { q }), ...(q === "" || page === null ? {} : { page }) };
  },
  loaderDeps: ({ search }) => ({ q: query(search), page: position(search) }),
  // An empty search box asks the Worker nothing.
  loader: ({ deps }) =>
    deps.q === "" ? null : searchMail({ data: { query: deps.q, page: deps.page } }),
  component: Search,
  errorComponent: LoadFailed,
});

function Search() {
  const found = Route.useLoaderData();
  const search = Route.useSearch();
  const q = query(search);
  const later = position(search) !== null;
  const navigate = useNavigate();
  return (
    <Shell>
      <div className="mx-auto max-w-3xl">
        <header className="sticky top-0 flex items-center gap-2 border-b border-line bg-surface px-3 py-3">
          <Link
            to="/"
            className="rounded p-2 text-muted hover:bg-hover"
            title="Mail"
            aria-label="Back to mail"
          >
            <ArrowLeft aria-hidden="true" size={20} strokeWidth={1.8} />
          </Link>
          {/* A form that works before the page's script runs; the script then moves within the app. */}
          <search className="min-w-0 flex-1">
            <form
              action="/search"
              method="get"
              className="flex items-center gap-2 rounded-full border border-line px-4 focus-within:border-accent"
              onSubmit={(event) => {
                event.preventDefault();
                const value = new FormData(event.currentTarget).get("q");
                const next = typeof value === "string" ? value.trim() : "";
                void navigate({ to: "/search", search: next === "" ? {} : { q: next } });
              }}
            >
              <SearchIcon aria-hidden="true" size={16} strokeWidth={1.8} className="text-muted" />
              <input
                // A new search starts with what the address holds.
                key={q}
                type="search"
                name="q"
                defaultValue={q}
                // oxlint-disable-next-line jsx-a11y/no-autofocus -- The screen is only the box until something is searched.
                autoFocus={q === ""}
                enterKeyHint="search"
                aria-label="Search mail"
                placeholder="Search mail"
                maxLength={1000}
                className="min-w-0 flex-1 bg-transparent py-2 text-[15px] outline-none placeholder:text-muted"
              />
            </form>
          </search>
        </header>
        <main>
          {found === null ? (
            <div className="space-y-2 px-5 py-6 text-sm text-muted">
              <p>
                Words are looked for in bodies and text attachments, as one phrase of at least 3
                characters, in live and imported mail.
              </p>
              <p>
                Narrow with <code>from:</code>, <code>to:</code>, <code>subject:</code>,{" "}
                <code>after:2026-12-01</code>, <code>before:</code>, <code>has:attachment</code>,{" "}
                <code>in:inbox</code> or <code>in:sent</code> (imported sent mail); these alone
                search the headers.
              </p>
            </div>
          ) : found.status === "ready" ? (
            <>
              {later ? (
                <p className="border-b border-line px-5 py-3 text-sm">
                  <Link to="/search" search={{ q }} className="text-accent">
                    First results
                  </Link>
                </p>
              ) : null}
              <MailList
                rows={found.rows}
                words={found.words}
                now={found.now}
                timeZone={found.timeZone}
                empty="Nothing found."
              />
              {found.older === null ? null : (
                <p className="px-5 py-4 text-sm">
                  <Link to="/search" search={{ q, page: found.older }} className="text-accent">
                    More results
                  </Link>
                </p>
              )}
            </>
          ) : found.status === "invalid" ? (
            <p className="px-5 py-6 text-sm text-muted">{INVALID[found.reason]}</p>
          ) : found.status === "not_allowed" ? (
            <p className="px-5 py-6 text-sm text-muted">This sign-in may not read mail.</p>
          ) : found.status === "unavailable" ? (
            <p className="px-5 py-6 text-sm text-muted">The search could not be run. Try again.</p>
          ) : (
            <p className="px-5 py-6 text-sm text-muted">
              These results are no longer available.{" "}
              <Link to="/search" search={{ q }} className="text-accent">
                First results
              </Link>
            </p>
          )}
        </main>
      </div>
    </Shell>
  );
}
