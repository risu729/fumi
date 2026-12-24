import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { type MouseEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Kind } from "./filters.tsx";
import { listReads, readQuery } from "./search-query.ts";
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
import { SearchTop } from "./search-top.tsx";
import { Column } from "./shell.tsx";
import { useStateNews, withNews } from "./state-news.ts";
import { Searching, WaitingList, WaitingRows } from "./waiting.tsx";
import { listPane, useWide } from "./wide.ts";

/** What the screen's loader read (web/routes/_panes.mail.tsx). */
export type AllMailData =
  | { reader: "list"; list: ListAnswer }
  | { reader: "sms" }
  | { reader: "search"; found: Found };

/**
 * All mail: the one screen of the list and the search (owner, 2026-12-18 15:24 UTC). The
 * query `q` says what it shows. With nothing, or only State and Handling, the list
 * reads live mail and SMS itself, newest first, both ways and kept up to date; with words
 * or any other filter, the search reads live and imported mail (docs/web-client.md, "One
 * screen"). `data` is null while it is read.
 */
export function AllMail({ data, search }: { data: AllMailData | null; search: ListSearch }) {
  const q = queryOf(search);
  const kind = kindOf(search);
  const read = data?.reader === "list" ? data.list : data?.reader === "search" ? data.found : null;
  return (
    <Column>
      {/* It stays while the list under it gives way to another, with the choices open in
          it. */}
      <Top q={q} kind={kind} now={read?.status === "ready" ? read.now : null} />
      {data ? (
        <List data={data} search={search} />
      ) : listReads(q) ? (
        <WaitingList words={kind === "sms" ? "Loading SMS" : "Loading mail"} />
      ) : (
        <Searching />
      )}
    </Column>
  );
}

/** One list for each query, kind and starting position; another one starts afresh. */
function List({ data, search }: { data: AllMailData; search: ListSearch }) {
  const q = queryOf(search);
  const kind = kindOf(search);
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

interface Entry {
  state: { __TSR_index: number };
}
/**
 * Whether an entry of the history lies after the one on screen: a search that has not
 * answered yet. Another takes its place, as the owner never saw it, so that neither Cancel nor
 * Back leads to it. One that Back is on its way to was seen, and stays.
 */
const isAhead = ({ state: { __TSR_index: at } }: Entry, { state: { __TSR_index: shown } }: Entry) =>
  at > shown;

/**
 * The top of the screen, the same for the list and the search: the search box and the
 * conditions, which write the query (docs/web-client.md, "Conditions").
 */
function Top(props: { q: string; kind: Kind | null; now: number | null }) {
  // The query asked for last, while its answer is on its way: a choice shows at once, and
  // the next one is added to it. Beside an open mail the address says nothing of the list.
  const asked = useLocation({
    select: ({ pathname, search }) => (pathname === "/mail" ? (search as ListSearch) : null),
  });
  const router = useRouter();
  const navigate = useNavigate();
  return (
    <SearchTop
      q={asked ? queryOf(asked) : props.q}
      kind={asked ? kindOf(asked) : props.kind}
      now={props.now}
      onSearch={(query, only) => {
        const { location, resolvedLocation } = router.state;
        const replace = resolvedLocation !== undefined && isAhead(location, resolvedLocation);
        void navigate({ to: "/mail", search: here(query, only), replace });
      }}
    />
  );
}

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
    <>
      {view && stale ? <Stale time={view.now} timeZone={view.timeZone} /> : null}
      {view ? <Pull onPull={update} /> : null}
      <div aria-busy={updating}>
        {view ? (
          <>
            {kind === null ? (
              <p className="px-4 pt-1.5 pb-1 text-[13px] text-muted">
                Mail only. Search does not cover SMS yet.
              </p>
            ) : null}
            <MailList
              sections={[{ key: "results", heading: null, rows: view.rows }]}
              words={view.words}
              fileNames={readQuery(q).filters.attachment}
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
                  className={`block text-center font-semibold ${busy && !failed ? "" : "px-4 py-4"}`}
                >
                  {failed ? (
                    "More results could not be loaded. Try again"
                  ) : busy ? (
                    <>
                      <WaitingRows rows={3} />
                      <span className="sr-only">More results</span>
                    </>
                  ) : (
                    "More results"
                  )}
                </Link>
              </p>
            )}
          </>
        ) : status === "sms" ? (
          <p className="px-4 py-6 text-sm text-muted">
            SMS are found by State and Handling alone.{" "}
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
    </>
  );
}
