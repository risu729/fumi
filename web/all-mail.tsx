import { Link, useNavigate } from "@tanstack/react-router";
import LoaderCircle from "lucide-react/icons/loader-circle";
import MailIcon from "lucide-react/icons/mail";
import MessageSquareText from "lucide-react/icons/message-square-text";
import X from "lucide-react/icons/x";
import {
  type ComponentType,
  type MouseEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { FilterButton, FilterChips, type FilterPanel, FilterSheet, type Kind } from "./filters.tsx";
import { here, kindOf, type ListSearch, pageOf, position, queryOf } from "./list-address.ts";
import {
  AHEAD,
  type Anchor,
  heldOnScreen,
  INVALID,
  LiveList,
  placeAt,
  Pull,
  Stale,
} from "./live-list.tsx";
import { byDay, MailList } from "./mail-list.tsx";
import { getMailList, type ListAnswer, searchMail } from "./mail.ts";
import { SearchBox } from "./search-box.tsx";
import { hasFilters, readQuery, smsQueryRest, withTyped, writeQuery } from "./search-query.ts";
import { useStateNews, withNews } from "./state-news.ts";
import { listPane, useWide } from "./wide.ts";

/**
 * The chip of a narrowing of the list itself, which takes it off: a link to the list
 * with `search`, the narrowing that stays.
 */
function Narrowing(props: {
  search: { q?: string; type?: Kind };
  icon: ComponentType<{ "aria-hidden"?: "true"; size?: number; strokeWidth?: number }>;
  label: string;
  /** What the list shows once the chip is off, for a screen reader. */
  rest: string;
}) {
  const Glyph = props.icon;
  return (
    <Link
      to="/mail"
      search={props.search}
      // It goes elsewhere than this list: no `aria-current` from a partial match.
      activeOptions={{ exact: true }}
      aria-label={`${props.label}: ${props.rest}`}
      className="relative flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-text bg-surface px-3 text-sm font-medium after:absolute after:inset-x-0 after:-inset-y-2 hover:bg-hover"
    >
      <Glyph aria-hidden="true" size={15} strokeWidth={1.8} />
      {props.label}
      <X aria-hidden="true" size={14} strokeWidth={2} />
    </Link>
  );
}

const top = (now: number | null, q: string, kind: Kind | null) => (
  <Top q={q} kind={kind} now={now} />
);

/** What the screen's loader read (web/routes/_panes.mail.tsx). */
export type AllMailData =
  | { reader: "list"; list: ListAnswer }
  | { reader: "sms" }
  | { reader: "search"; found: Found };

/**
 * All mail: the one screen of the list and the search (owner, 2026-12-18 15:24 UTC). The
 * query `q` says what it shows. With nothing, or only Status, Outcome and Spam, the list
 * reads live mail and SMS itself, newest first, both ways and kept up to date; with words
 * or any other filter, the search reads live and imported mail (docs/web-client.md, "One
 * screen").
 */
export function AllMail({ data, search }: { data: AllMailData; search: ListSearch }) {
  const q = queryOf(search);
  const kind = kindOf(search);
  // One list for each query, kind and starting position; another one starts afresh.
  if (data.reader === "list") {
    const key = JSON.stringify(["list", q, kind, position(search)]);
    const show = here(q, kind);
    return (
      <LiveList
        key={key}
        listKey={key}
        loaded={data.list}
        address={`/mail${Object.keys(show).length === 0 ? "" : `?${new URLSearchParams(show)}`}`}
        q={q}
        kind={kind}
        read={(page, newer) => getMailList({ data: { page, query: q, kind, newer } })}
        header={top}
        sections={(shown) => byDay(shown.rows, shown.now, shown.timeZone)}
        empty={q !== "" ? "Nothing found." : kind === "sms" ? "No SMS." : "No mail."}
      />
    );
  }
  const key = JSON.stringify(["search", q, kind, pageOf(search)]);
  return (
    <Results
      key={key}
      resultsKey={key}
      search={search}
      found={data.reader === "search" ? data.found : null}
    />
  );
}

/**
 * The top of the screen, the same for the list and the search: the search box with the
 * words of the query, and the filters as chips and a sheet, which write the query's
 * operators (docs/web-client.md, "Filters").
 */
function Top(props: { q: string; kind: Kind | null; now: number | null }) {
  const { q, kind } = props;
  const { filters, rest } = readQuery(q);
  const navigate = useNavigate();
  const go = (query: string, only: Kind | null) =>
    void navigate({ to: "/mail", search: here(query, only) });
  // When the filter sheet was opened, which its "last days" count from; null when shut.
  const [sheet, setSheet] = useState<{ panel: FilterPanel; now: number } | null>(null);
  const openSheet = (panel: FilterPanel) => setSheet({ panel, now: Date.now() });
  return (
    <>
      <header className="sticky top-0 z-[2] bg-surface px-4 pt-1.5 pb-1">
        <h1 className="sr-only">All mail</h1>
        <SearchBox value={rest} hint={HINT} onSearch={(text) => go(withTyped(text, filters), kind)}>
          <FilterButton on={hasFilters(filters) || kind !== null} onOpen={() => openSheet("all")} />
        </SearchBox>
      </header>
      {/* The filters of the query, the same chips and sheet whatever reads it. SMS have
          Status, Outcome and Spam alone: the others are mail's. */}
      <FilterChips
        filters={filters}
        mail={kind !== "sms"}
        now={props.now}
        onOpen={openSheet}
        onChange={(next) => go(writeQuery(rest, next), kind)}
      >
        {kind === null ? null : (
          <Narrowing
            search={here(q, null)}
            icon={kind === "sms" ? MessageSquareText : MailIcon}
            label={kind === "sms" ? "SMS" : "Mail"}
            rest={kind === "sms" ? "show mail too" : "show SMS too"}
          />
        )}
      </FilterChips>
      {sheet ? (
        <FilterSheet
          panel={sheet.panel}
          filters={filters}
          kind={kind}
          now={sheet.now}
          onApply={(next, only) => {
            setSheet(null);
            // An unchanged sheet must not reset a page reached by a cursor.
            if (only === kind && writeQuery(rest, next) === writeQuery(rest, filters)) return;
            go(writeQuery(only === "sms" ? smsQueryRest(rest) : rest, next), only);
          }}
        />
      ) : null}
    </>
  );
}

/** What the box says it takes, under it while it is empty and has the focus. */
const HINT = (
  <>
    <p>
      Words are looked for in bodies and text attachments, as one phrase of at least 3 characters,
      in live and imported mail.
    </p>
    <p>
      Narrow with <code>from:</code>, <code>to:</code>, <code>subject:</code>,{" "}
      <code>after:2026-12-01</code>, <code>before:</code>, <code>has:attachment</code>,{" "}
      <code>in:inbox</code>, <code>in:sent</code>, <code>is:todo</code> (<code>new</code>,{" "}
      <code>kept</code>, <code>done</code>, <code>unmarked</code>), <code>outcome:notified</code>{" "}
      (or <code>-outcome:</code>), <code>is:spam</code> or <code>-is:spam</code>. Use commas for
      alternatives like <code>is:new,done</code> or <code>outcome:ignored,none</code>.
    </p>
  </>
);

type Found = Awaited<ReturnType<typeof searchMail>>;
type FoundReady = Extract<Found, { status: "ready" }>;
/** The results on screen and the search's position of the next ones. */
interface ResultsView {
  rows: FoundReady["rows"];
  older: string | null;
  words: string | null;
  now: number;
  timeZone: string;
  stateChange: FoundReady["stateChange"];
}
const resultsOf = (found: FoundReady): ResultsView => ({
  rows: found.rows,
  older: found.older,
  words: found.words,
  now: found.now,
  timeZone: found.timeZone,
  stateChange: found.stateChange,
});
/** The results as they were last shown, kept as the list's are (web/live-list.tsx). */
let remembered: { key: string; view: ResultsView; anchor: Anchor | null } | null = null;

/**
 * What the search finds, on the same screen as the list: the rows scroll on downwards
 * as the list's do, a pull reads the first results again in their place,
 * and a return from a mail finds the rows and the place it left. The search is not read
 * again by itself: header searches read about a hundred catalog rows for each row.
 */
function Results(props: { resultsKey: string; search: ListSearch; found: Found | null }) {
  const { resultsKey, search, found } = props;
  const q = queryOf(search);
  const kind = kindOf(search);
  const [restored] = useState(() => (remembered?.key === resultsKey ? remembered : null));
  // A return finds the rows it left; a loader answer newer than them, read before the
  // screen was drawn again, puts its rows in their place, as the list does.
  const [view, setView] = useState<ResultsView | null>(() => {
    const ready = found?.status === "ready" ? found : null;
    if (!restored) return ready ? resultsOf(ready) : null;
    if (!ready || ready.now < restored.view.now) return restored.view;
    const byId = new Map(ready.rows.map((row) => [row.id, row]));
    return {
      ...restored.view,
      now: ready.now,
      rows: restored.view.rows.map((row) => byId.get(row.id) ?? row),
    };
  });
  // The loader's answer once more (a read after a return, or after a swipe): the rows
  // it has take their place, the others stay.
  const [base, setBase] = useState(found);
  if (base !== found) {
    setBase(found);
    if (found?.status === "ready")
      setView((current) => {
        if (!current) return resultsOf(found);
        const byId = new Map(found.rows.map((row) => [row.id, row]));
        return {
          ...current,
          now: found.now,
          rows: current.rows.map((row) => byId.get(row.id) ?? row),
        };
      });
  }
  const latest = useRef(view);
  useLayoutEffect(() => {
    latest.current = view;
  }, [view]);
  const onScreen = useRef(restored?.anchor ?? null);
  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        onScreen.current = heldOnScreen();
      });
    };
    // While it is captured, so that the scrolling of the list's own pane is heard too.
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll, { capture: true });
      if (latest.current)
        remembered = { key: resultsKey, view: latest.current, anchor: onScreen.current };
    };
  }, [resultsKey]);
  // On a return, once the router has placed the page itself.
  useLayoutEffect(() => {
    const anchor = restored?.anchor;
    if (!anchor) return undefined;
    const frame = requestAnimationFrame(() => placeAt(anchor));
    return () => cancelAnimationFrame(frame);
  }, [restored]);

  useStateNews((news) =>
    setView((current) => (current ? { ...current, rows: withNews(current.rows, news) } : current)),
  );
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  // More results when the screen nears their end, one read at a time.
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const reading = useRef(false);
  // Each update starts the results afresh: a read of more begun before it is
  // dropped, as its rows belong to the earlier snapshot.
  const generation = useRef(0);
  const more = async () => {
    const page = latest.current?.older;
    if (!page || reading.current) return;
    const started = generation.current;
    reading.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const next = await searchMail({ data: { query: q, page } });
      if (next?.status !== "ready") throw new Error(String(next?.status));
      if (!live.current || generation.current !== started) return;
      setView((current) => {
        if (!current) return current;
        const known = new Set(current.rows.map((row) => row.id));
        return {
          ...current,
          rows: [...current.rows, ...next.rows.filter((row) => !known.has(row.id))],
          older: next.older,
        };
      });
      // An end that stayed near while the read ran is not reported again: measured once
      // the rows are drawn.
      requestAnimationFrame(() => {
        const end = bottom.current;
        if (live.current && end && end.getBoundingClientRect().top < window.innerHeight + AHEAD)
          void moreRef.current();
      });
    } catch {
      if (live.current) setFailed(true);
    } finally {
      reading.current = false;
      if (live.current) setBusy(false);
    }
  };
  const bottom = useRef<HTMLParagraphElement>(null);
  const moreRef = useRef(more);
  useEffect(() => {
    moreRef.current = more;
  });
  const hasMore = view?.older != null;
  const wide = useWide();
  useEffect(() => {
    const element = bottom.current;
    if (!hasMore || !element) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void moreRef.current();
      },
      { root: wide ? listPane() : null, rootMargin: `${AHEAD}px 0px` },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasMore, wide]);

  // A pull reads the first results again; a search's positions hold a
  // snapshot, so the rows below them start afresh too.
  const [updating, setUpdating] = useState(false);
  const [stale, setStale] = useState(false);
  const update = async () => {
    if (updating || reading.current) return;
    generation.current += 1;
    setUpdating(true);
    try {
      const next = await searchMail({ data: { query: q, page: null } });
      if (next?.status !== "ready") throw new Error(String(next?.status));
      if (!live.current) return;
      setStale(false);
      setFailed(false);
      setView(resultsOf(next));
    } catch {
      if (live.current) setStale(true);
    } finally {
      if (live.current) setUpdating(false);
    }
  };

  const status = found === null ? "sms" : view ? "ready" : found.status;
  return (
    <div className="mx-auto min-h-dvh max-w-3xl pb-4">
      <Top q={q} kind={kind} now={view?.now ?? null} />
      {view && stale ? <Stale time={view.now} timeZone={view.timeZone} /> : null}
      {view ? <Pull onPull={update} /> : null}
      <div aria-busy={updating}>
        {view ? (
          <>
            {kind === null ? (
              <p className="px-4 pb-1 text-[13px] text-muted">
                Mail only. Search does not cover SMS yet.
              </p>
            ) : null}
            <MailList
              sections={[{ key: "results", heading: null, rows: view.rows }]}
              words={view.words}
              now={view.now}
              timeZone={view.timeZone}
              stateChange={view.stateChange}
              empty="Nothing found."
            />
            {view.older === null ? null : (
              <p ref={bottom} aria-live="polite" className="text-sm">
                <Link
                  to="/mail"
                  search={{ ...here(q, kind), page: view.older }}
                  activeOptions={{ exact: true }}
                  onClick={(event: MouseEvent) => {
                    if (
                      event.button !== 0 ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    )
                      return;
                    event.preventDefault();
                    void more();
                  }}
                  className="block px-4 py-4 text-center font-semibold"
                >
                  {failed ? (
                    "More results could not be loaded. Try again"
                  ) : busy ? (
                    <span className="flex justify-center text-muted">
                      <LoaderCircle
                        aria-hidden="true"
                        size={20}
                        strokeWidth={1.8}
                        className="animate-spin"
                      />
                      <span className="sr-only">More results</span>
                    </span>
                  ) : (
                    "More results"
                  )}
                </Link>
              </p>
            )}
          </>
        ) : status === "sms" ? (
          <p className="px-4 py-6 text-sm text-muted">
            SMS are found by Status, Outcome and Spam alone.{" "}
            <Link to="/mail" search={here(q, null)} className="font-semibold text-text">
              Search mail
            </Link>
          </p>
        ) : found?.status === "invalid" ? (
          <p className="px-4 py-6 text-sm text-muted">{INVALID[found.reason]}</p>
        ) : status === "not_allowed" ? (
          <p className="px-4 py-6 text-sm text-muted">This sign-in may not read mail.</p>
        ) : status === "unavailable" ? (
          <p className="px-4 py-6 text-sm text-muted">The search could not be run. Try again.</p>
        ) : (
          <p className="px-4 py-6 text-sm text-muted">
            These results are no longer available.{" "}
            <Link to="/mail" search={here(q, kind)} className="font-semibold text-text">
              First results
            </Link>
          </p>
        )}
      </div>
    </div>
  );
}
