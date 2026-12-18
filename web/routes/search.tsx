import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import ArrowLeft from "lucide-react/icons/arrow-left";
import { useState } from "react";
import type { MailSearchInvalid } from "../../src/web-context.ts";
import { FilterButton, FilterChips, FilterSheet } from "../filters.tsx";
import { LoadFailed } from "../load-failed.tsx";
import { MailList } from "../mail-list.tsx";
import { searchMail } from "../mail.ts";
import { SearchBox } from "../search-box.tsx";
import { hasFilters, readQuery, withTyped, writeQuery } from "../search-query.ts";
import { Shell } from "../shell.tsx";

/** What the address holds of the search, as typed (web/search-params.ts). */
const query = (search: Record<string, unknown>) =>
  typeof search["q"] === "string" ? search["q"].trim() : "";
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
  const { filters, rest } = readQuery(q);
  const go = (value: string) =>
    void navigate({ to: "/search", search: value === "" ? {} : { q: value } });
  // When the filter sheet was opened, which its "last days" count from; null when shut.
  const [sheetAt, setSheetAt] = useState<number | null>(null);
  const openSheet = () => setSheetAt(Date.now());
  return (
    <Shell>
      <div className="mx-auto max-w-3xl">
        <header className="sticky top-0 z-[2] flex items-center gap-2 bg-surface px-2 pt-2 pb-1">
          <Link
            to="/"
            className="rounded p-2 text-muted hover:bg-hover"
            title="Mail"
            aria-label="Back to mail"
          >
            <ArrowLeft aria-hidden="true" size={20} strokeWidth={1.8} />
          </Link>
          {/* The box holds the words; the filters show as chips below it (docs/web-client.md,
              "Filters"). */}
          <SearchBox
            value={rest}
            focus={q === ""}
            onSearch={(text) => go(withTyped(text, filters))}
          >
            <FilterButton on={hasFilters(filters)} onOpen={openSheet} />
          </SearchBox>
        </header>
        <FilterChips
          filters={filters}
          now={found !== null && found.status === "ready" ? found.now : null}
          onOpen={openSheet}
          onChange={(next) => go(writeQuery(rest, next))}
          withState
        />
        <FilterSheet
          open={sheetAt !== null}
          onClose={() => setSheetAt(null)}
          filters={filters}
          now={sheetAt ?? 0}
          onApply={(next) => {
            setSheetAt(null);
            go(writeQuery(rest, next));
          }}
        />
        <main className="border-t border-line">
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
                // A new search starts with no swipes or message of the last one.
                key={`${q}\n${search.page ?? ""}`}
                rows={found.rows}
                words={found.words}
                now={found.now}
                timeZone={found.timeZone}
                stateChange={found.stateChange}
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
