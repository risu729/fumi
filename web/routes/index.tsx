import { Link, createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import LoaderCircle from "lucide-react/icons/loader-circle";
import MailIcon from "lucide-react/icons/mail";
import MessageSquareText from "lucide-react/icons/message-square-text";
import RefreshCw from "lucide-react/icons/refresh-cw";
import X from "lucide-react/icons/x";
import {
  type ComponentType,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { newestFirst } from "../../src/list-order.ts";
import type { MailListRow, MailSearchInvalid } from "../../src/web-context.ts";
import {
  FilterButton,
  FilterChips,
  FilterSheet,
  type FilterPanel,
  type Kind,
} from "../filters.tsx";
import { MailList } from "../mail-list.tsx";
import { getMailList, searchMail } from "../mail.ts";
import { followChanges, type Live } from "../live.ts";
import { LoadFailed } from "../load-failed.tsx";
import { SearchBox } from "../search-box.tsx";
import {
  hasFilters,
  listReads,
  readQuery,
  smsQueryRest,
  withTyped,
  writeQuery,
} from "../search-query.ts";
import { Shell } from "../shell.tsx";
import { clockTime } from "../time.ts";

/**
 * How often the newest page reads the list again while it is on screen. A change also
 * says so itself over the WebSocket (web/live.ts); this covers a notice that was lost.
 */
const REFRESH_MS = 60_000;
/**
 * How often instead while there is no WebSocket and the newest mail arrived less than
 * `FRESH_MS` ago: its preview, code and outcome follow it by about 20 s (owner,
 * 2026-12-11 16:38 UTC).
 */
const FAST_MS = 5_000;
const FRESH_MS = 60_000;
/** How far, in pixels, the list is pulled down at its top to read it again. */
const PULL = 72;

/** The position an "Older mail" link carries; anything else in the address is none. */
const position = (search: Record<string, unknown>) =>
  typeof search["before"] === "string" && search["before"] !== "" ? search["before"] : null;
/** The search's position a "More results" read carries; anything else is none. */
const pageOf = (search: Record<string, unknown>) =>
  typeof search["page"] === "string" && search["page"] !== "" ? search["page"] : null;
/** What the address holds of the query, as typed (web/search-params.ts). */
const queryOf = (search: Record<string, unknown>) =>
  typeof search["q"] === "string" ? search["q"].trim() : "";
/** `?type=mail` or `?type=sms` keeps that kind alone; any other value shows both. */
const kindOf = (search: Record<string, unknown>): Kind | null =>
  search["type"] === "mail" || search["type"] === "sms" ? search["type"] : null;
/**
 * The query of an address of the list from before it and the search became one screen:
 * `?show=todo` is `is:todo` and `?show=not-notified` is `-outcome:notified` (owner,
 * 2026-12-18 15:30 UTC).
 */
const LEGACY_SHOW: Record<string, string> = {
  todo: "is:todo",
  "not-notified": "-outcome:notified",
};
/** The address of the screen for a query and a kind, as its links carry them. */
const here = (q: string, kind: Kind | null): { q?: string; type?: Kind } => ({
  ...(q === "" ? {} : { q }),
  ...(kind === null ? {} : { type: kind }),
});

/**
 * The one screen of the list and the search (owner, 2026-12-18 15:24 UTC): the query
 * `q` says what it shows. With nothing, or only Status, Outcome and Spam, the list reads
 * live mail and SMS itself, newest first, both ways and kept up to date; with words or
 * any other filter, the search reads live and imported mail (docs/web-client.md, "One
 * screen").
 */
export const Route = createFileRoute("/")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { q?: string; type?: Kind; before?: string; page?: string; show?: string } => {
    const q = queryOf(search);
    const kind = kindOf(search);
    const before = position(search);
    const page = pageOf(search);
    const show = typeof search["show"] === "string" ? search["show"] : null;
    return {
      ...here(q, kind),
      ...(before === null ? {} : { before }),
      ...(page === null ? {} : { page }),
      ...(show !== null && Object.hasOwn(LEGACY_SHOW, show) ? { show } : {}),
    };
  },
  beforeLoad: ({ search }) => {
    // The router hands on the raw value beside the validated one, so it is checked again.
    const show: unknown = search.show;
    if (typeof show === "string" && Object.hasOwn(LEGACY_SHOW, show))
      throw redirect({
        to: "/",
        search: here(LEGACY_SHOW[show] ?? "", kindOf(search)),
        replace: true,
      });
  },
  // The router hands on what the address held beside the validated value, so each
  // value is taken with the same check everywhere it is read.
  loaderDeps: ({ search }) => ({
    q: queryOf(search),
    kind: kindOf(search),
    before: position(search),
    page: pageOf(search),
  }),
  loader: async ({ deps }) => {
    if (listReads(deps.q))
      return {
        reader: "list" as const,
        list: await getMailList({ data: { page: deps.before, query: deps.q, kind: deps.kind } }),
      };
    // SMS are not searched: they have no filter but Status, Outcome and Spam.
    if (deps.kind === "sms") return { reader: "sms" as const };
    return {
      reader: "search" as const,
      found: await searchMail({ data: { query: deps.q, page: deps.page } }),
    };
  },
  component: Mail,
  errorComponent: LoadFailed,
});

type Loaded = Awaited<ReturnType<typeof getMailList>>;
/** The rows on screen and where the list goes on above and below them. */
interface Shown {
  rows: MailListRow[];
  older: string | null;
  newer: string | null;
  now: number;
  timeZone: string;
}
const shownOf = (list: Extract<Loaded, { status: "ready" }>): Shown => ({
  rows: list.rows,
  older: list.older,
  newer: list.newer,
  now: list.now,
  timeZone: list.timeZone,
});
// The Worker's order of a page (mail before an SMS of the same time), or a row is skipped
// or shown twice where a fresh page ends.
const newerThan = (row: MailListRow, other: MailListRow) =>
  newestFirst({ time: row.receivedAt, id: row.id }, { time: other.receivedAt, id: other.id }) < 0;
/**
 * The rows on screen brought up to date with a fresh read of the newest page. While the
 * screen reaches the newest mail, that page is the truth for the rows it spans: new mail
 * comes on top and mail that left the list leaves, and the rows below it stay. Further
 * down, rows it has replace theirs. A fresh page that shares no row with the screen
 * while more follows it leaves a gap, so it replaces the screen.
 */
function merged(current: Shown, fresh: Shown): Shown {
  if (current.rows.length === 0) return current.newer === null ? fresh : current;
  const at = { ...current, now: fresh.now, timeZone: fresh.timeZone };
  const known = new Set(current.rows.map((row) => row.id));
  const overlaps = fresh.rows.some((row) => known.has(row.id));
  if (current.newer === null && fresh.newer === null) {
    if (!overlaps && fresh.older !== null) return fresh;
    const last = fresh.rows.at(-1);
    const below =
      fresh.older === null || !last ? [] : current.rows.filter((row) => newerThan(last, row));
    // Below the fresh rows, the screen's rows go on as far as they reached; when the
    // fresh page reaches further, its own position continues it.
    return {
      ...at,
      rows: [...fresh.rows, ...below],
      older: below.length > 0 ? current.older : fresh.older,
    };
  }
  const byId = new Map(fresh.rows.map((row) => [row.id, row]));
  return { ...at, rows: current.rows.map((row) => byId.get(row.id) ?? row) };
}

/**
 * The list as it was last shown, kept while the app is open: a return from a mail (or
 * any way back to the same list) finds the rows it had loaded and its place. Only an
 * effect writes it, and effects run in the browser alone, so the Worker's copy of this
 * module, which serves every request, never holds one.
 */
let kept: { key: string; shown: Shown; anchor: Anchor | null } | null = null;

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
      to="/"
      search={props.search}
      // It goes elsewhere than this list: no `aria-current` from a partial match.
      activeOptions={{ exact: true }}
      aria-label={`${props.label}: ${props.rest}`}
      className="relative flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-accent bg-surface px-3 text-sm font-medium text-accent after:absolute after:inset-x-0 after:-inset-y-2 hover:bg-hover"
    >
      <Glyph aria-hidden="true" size={15} strokeWidth={1.8} />
      {props.label}
      <X aria-hidden="true" size={14} strokeWidth={2} />
    </Link>
  );
}

function Mail() {
  const data = Route.useLoaderData();
  const search = Route.useSearch();
  const q = queryOf(search);
  const kind = kindOf(search);
  // One list for each query, kind and starting position; another one starts afresh.
  if (data.reader === "list") {
    const key = JSON.stringify(["list", q, kind, position(search)]);
    return <List key={key} listKey={key} loaded={data.list} />;
  }
  const key = JSON.stringify(["search", q, kind, pageOf(search)]);
  return (
    <Results key={key} resultsKey={key} found={data.reader === "search" ? data.found : null} />
  );
}

/**
 * The top of the screen, the same for the list and the search: the app's icon, which
 * leads to the whole list, the search box with the words of the query, the line under
 * it (`children`), and the filters as chips and a sheet, which write the query's
 * operators (docs/web-client.md, "Filters").
 */
function Top(props: { now: number | null; children?: ReactNode }) {
  const search = Route.useSearch();
  const q = queryOf(search);
  const kind = kindOf(search);
  const { filters, rest } = readQuery(q);
  const navigate = useNavigate();
  const go = (query: string, only: Kind | null) =>
    void navigate({ to: "/", search: here(query, only) });
  // When the filter sheet was opened, which its "last days" count from; null when shut.
  const [sheet, setSheet] = useState<{ panel: FilterPanel; now: number } | null>(null);
  const openSheet = (panel: FilterPanel) => setSheet({ panel, now: Date.now() });
  return (
    <>
      <header className="sticky top-0 z-[2] bg-page px-2 pt-2 pb-1">
        {/* The app's icon at the top left (owner, 2026-12-11 17:34 UTC), then the box. */}
        <div className="flex items-center gap-2">
          <Link
            to="/"
            activeOptions={{ exact: true, includeSearch: true }}
            aria-label="All mail"
            title="All mail"
            className="flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-hover"
          >
            <img src="/icon.svg" alt="" width={28} height={28} />
          </Link>
          <SearchBox
            value={rest}
            hint={HINT}
            onSearch={(text) => go(withTyped(text, filters), kind)}
          >
            <FilterButton
              on={hasFilters(filters) || kind !== null}
              onOpen={() => openSheet("all")}
            />
          </SearchBox>
        </div>
        {props.children}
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

/** How far beyond the screen, in pixels, a row is read before it comes into view. */
const AHEAD = 800;

interface Anchor {
  id: string;
  top: number;
}
const rowsOnScreen = () => [...document.querySelectorAll<HTMLElement>("li[data-mail]")];
/** The first row below the list's sticky header, and how far from the top it is. */
function firstOnScreen(): Anchor | null {
  if (typeof document === "undefined") return null;
  const below = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
  for (const row of rowsOnScreen()) {
    const box = row.getBoundingClientRect();
    if (box.bottom > below) return { id: row.dataset["mail"] ?? "", top: box.top };
  }
  return null;
}
/**
 * The row to hold in place while new mail arrives. At the very top there is none: new
 * mail put above is meant to be seen.
 */
const heldOnScreen = () =>
  typeof window === "undefined" || window.scrollY <= 0 ? null : firstOnScreen();
/** Scrolls so that the anchor's row is as far from the top as it was. */
function placeAt(anchor: Anchor) {
  const row = rowsOnScreen().find((element) => element.dataset["mail"] === anchor.id);
  const by = row ? row.getBoundingClientRect().top - anchor.top : 0;
  if (by !== 0) window.scrollBy(0, by);
}
/**
 * The row to hold for a new view of the list: the one given, else one that an earlier
 * view had yet to hold when this answer came.
 */
function held<View extends { anchor: Anchor | null }>(
  placed: { current: View | null },
  current: View,
  anchor: Anchor | null,
): Anchor | null {
  return anchor ?? (placed.current === current ? null : current.anchor);
}
/** Which end of the list, if either, is within reach of the screen. */
function nearEnd(top: HTMLElement | null, bottom: HTMLElement | null): "older" | "newer" | null {
  const above = top?.getBoundingClientRect();
  const below = bottom?.getBoundingClientRect();
  if (above && above.bottom > -AHEAD) return "newer";
  if (below && below.top < window.innerHeight + AHEAD) return "older";
  return null;
}

function List({ listKey, loaded }: { listKey: string; loaded: Loaded }) {
  const search = Route.useSearch();
  const q = queryOf(search);
  const kind = kindOf(search);
  const show = here(q, kind);
  // What the list's own words call its rows.
  const noun = kind === "sms" ? "SMS" : "mail";
  const [restored] = useState(() => (kept?.key === listKey ? kept : null));
  // The rows, and the row whose place on screen holds while rows come and go above it.
  const [view, setView] = useState<{ shown: Shown | null; anchor: Anchor | null }>(() => {
    if (!restored)
      return { shown: loaded.status === "ready" ? shownOf(loaded) : null, anchor: null };
    // The router shows the answer it kept from before until it has read again: one older
    // than the rows kept is no news.
    const fresh = loaded.status === "ready" && loaded.now >= restored.shown.now;
    return {
      shown: fresh ? merged(restored.shown, shownOf(loaded)) : restored.shown,
      anchor: restored.anchor,
    };
  });
  const shown = view.shown;
  // The view whose row was last held in place. Two answers can come before one render:
  // a row still to be held stays held when the next answer holds none.
  const placed = useRef<typeof view | null>(null);
  const hold = (current: typeof view, anchor: Anchor | null) => held(placed, current, anchor);
  // Rows added below the screen leave it where it is, with no scroll at all: a scroll
  // set by script can stop a phone's momentum.
  const change = (next: (current: Shown) => Shown, above = true) =>
    setView((current) =>
      current.shown
        ? { shown: next(current.shown), anchor: hold(current, above ? firstOnScreen() : null) }
        : current,
    );
  // The loader's answer once more (the read after a return): the screen takes what
  // changed.
  const [base, setBase] = useState(loaded);
  if (base !== loaded) {
    setBase(loaded);
    if (loaded.status === "ready")
      setView((current) =>
        !current.shown
          ? { shown: shownOf(loaded), anchor: null }
          : loaded.now >= current.shown.now
            ? {
                shown: merged(current.shown, shownOf(loaded)),
                anchor: hold(current, heldOnScreen()),
              }
            : current,
      );
  }

  // The rows, and the row at the top of the screen, kept for a return to this list.
  const latest = useRef(shown);
  // Before the browser draws, so that a read started by the next frame takes the new
  // positions. Declared before the effect that places the rows, which runs after it and
  // may start a read.
  useLayoutEffect(() => {
    latest.current = shown;
  }, [shown]);
  const onScreen = useRef(restored?.anchor ?? null);
  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        onScreen.current = heldOnScreen();
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
      if (latest.current) kept = { key: listKey, shown: latest.current, anchor: onScreen.current };
    };
  }, [listKey]);
  // Rows put above the screen move it down by their height: the screen moves back so
  // the row it showed stays where it was. After a read, the ends are measured once the
  // rows are in place: an end that came near while the read ran is not reported again
  // while it stays near.
  const measure = useRef(false);
  const top = useRef<HTMLParagraphElement>(null);
  const bottom = useRef<HTMLParagraphElement>(null);
  const loadRef = useRef<(direction: "older" | "newer") => Promise<void>>(async () => {});
  useLayoutEffect(() => {
    if (placed.current === view) return;
    placed.current = view;
    if (view.anchor) placeAt(view.anchor);
    if (!measure.current) return;
    measure.current = false;
    const end = nearEnd(top.current, bottom.current);
    if (end) void loadRef.current(end);
  }, [view, placed]);
  // On a return, once more after the router has placed the page itself.
  useLayoutEffect(() => {
    const anchor = restored?.anchor;
    if (!anchor) return undefined;
    const frame = requestAnimationFrame(() => placeAt(anchor));
    return () => cancelAnimationFrame(frame);
  }, [restored]);

  // More rows when the screen nears either end. One read at a time; a read that fails
  // offers itself again as a button.
  const [busy, setBusy] = useState<"older" | "newer" | null>(null);
  const [failed, setFailed] = useState<"older" | "newer" | null>(null);
  const reading = useRef(false);
  const load = async (direction: "older" | "newer") => {
    const page = direction === "older" ? latest.current?.older : latest.current?.newer;
    if (!page || reading.current) return;
    reading.current = true;
    setBusy(direction);
    setFailed(null);
    try {
      const next = await getMailList({
        data: { page, query: q, kind, newer: direction === "newer" },
      });
      if (next?.status !== "ready") throw new Error(String(next?.status));
      change((current) => {
        const known = new Set(current.rows.map((row) => row.id));
        const rows = next.rows.filter((row) => !known.has(row.id));
        return direction === "older"
          ? { ...current, rows: [...current.rows, ...rows], older: next.older }
          : { ...current, rows: [...rows, ...current.rows], newer: next.newer };
      }, direction === "newer");
      measure.current = true;
    } catch {
      setFailed(direction);
    } finally {
      reading.current = false;
      setBusy(null);
    }
  };
  const hasOlder = shown?.older != null;
  const hasNewer = shown?.newer != null;
  useEffect(() => {
    loadRef.current = load;
  });
  // The ends are there only while there is more to read that way.
  useEffect(() => {
    const ends = [hasNewer ? top.current : null, hasOlder ? bottom.current : null];
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries)
          if (entry.isIntersecting)
            void loadRef.current(entry.target === ends[0] ? "newer" : "older");
      },
      { rootMargin: `${AHEAD}px 0px` },
    );
    for (const element of ends) if (element) observer.observe(element);
    return () => observer.disconnect();
  }, [hasOlder, hasNewer]);

  // Reads the newest page again and merges it into the screen: when fumi says that
  // something changed and every 5 s or every minute (below) while the screen reaches the
  // newest mail and the page is on screen, when the window comes back to the front, and
  // when the owner pulls the list down at its top. Away from the
  // newest mail, a pull reads the next newer rows instead. A read that fails leaves the
  // rows as they are and says so beside the time of the last read.
  const newest = shown !== null && shown.newer === null;
  const [updating, setUpdating] = useState(false);
  const [stale, setStale] = useState(false);
  // For the timer, which reads it between renders: a failing read waits a minute.
  const failing = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      // An answer still on its way belongs to a screen that is gone.
      live.current = false;
    };
  }, []);
  const updatingRef = useRef(false);
  // A change that came while a read ran, which may have read before it.
  const again = useRef(false);
  const update = async (changed = false) => {
    if (!latest.current) return;
    if (latest.current.newer !== null) {
      await load("newer");
      return;
    }
    if (updatingRef.current) {
      if (changed) again.current = true;
      return;
    }
    updatingRef.current = true;
    again.current = false;
    setUpdating(true);
    try {
      const next = await getMailList({ data: { page: null, query: q, kind } });
      // Anything that is not the function's own answer (another server's page under
      // this address) counts as a failed read.
      if (next?.status !== "ready") throw new Error(String(next?.status));
      if (!live.current) return;
      failing.current = false;
      setStale(false);
      // An answer older than the rows (the router read again meanwhile) is no news.
      setView((current) =>
        current.shown && next.now >= current.shown.now
          ? {
              shown: merged(current.shown, shownOf(next)),
              anchor: held(placed, current, heldOnScreen()),
            }
          : current,
      );
    } catch {
      // Offline, or the sign-in ended: "Updated" keeps the time of the last read.
      failing.current = true;
      if (live.current) setStale(true);
    } finally {
      updatingRef.current = false;
      if (live.current) setUpdating(false);
    }
    if (again.current && live.current) await updateRef.current();
  };
  const updateRef = useRef(update);
  useEffect(() => {
    updateRef.current = update;
  });
  // The WebSocket is there only while the page is on screen and reaches the newest mail.
  const following = useRef<Live | null>(null);
  useEffect(() => {
    if (!newest) return undefined;
    const follow = () => {
      following.current?.stop();
      following.current =
        document.visibilityState === "visible"
          ? followChanges({
              connect: () => new WebSocket("/api/web/live"),
              onChange: () => void updateRef.current(true),
            })
          : null;
    };
    follow();
    document.addEventListener("visibilitychange", follow);
    return () => {
      document.removeEventListener("visibilitychange", follow);
      following.current?.stop();
      following.current = null;
    };
  }, [newest]);
  // Each read is timed from the end of the one before, by how new the newest row is; a
  // new newest row times the next read afresh. The faster turn passes without a read while
  // the WebSocket is there, and takes over as soon as it is lost.
  const newestAt = shown?.rows[0]?.receivedAt ?? null;
  useEffect(() => {
    if (!newest) return undefined;
    let timer = 0;
    let stopped = false;
    let lastRead = Date.now();
    const arm = () => {
      // By the server's clock of the last read, not the device's, which can be off.
      const now = latest.current?.now;
      const fresh =
        !failing.current &&
        newestAt !== null &&
        now !== undefined &&
        now - Date.parse(newestAt) < FRESH_MS;
      timer = window.setTimeout(() => void turn(fresh), fresh ? FAST_MS : REFRESH_MS);
    };
    const turn = async (fast: boolean) => {
      const told = fast && following.current?.connected() && Date.now() - lastRead < REFRESH_MS;
      if (document.visibilityState === "visible" && !told) {
        await updateRef.current();
        lastRead = Date.now();
      }
      if (!stopped) arm();
    };
    const visible = () => {
      if (document.visibilityState === "visible") void updateRef.current();
    };
    arm();
    document.addEventListener("visibilitychange", visible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [newest, newestAt]);

  // The links also work before the page's script runs; then they read the next rows.
  const more = (direction: "older" | "newer") => (event: MouseEvent) => {
    // A click that opens a new tab or window keeps the link's own address.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    void load(direction);
  };
  // While a read runs, a turning icon in place of the words, which stay for a screen
  // reader.
  const end = (direction: "older" | "newer") => {
    const words = `${direction === "older" ? "Older" : "Newer"} ${noun}`;
    if (failed === direction) return `${words} could not be loaded. Try again`;
    if (busy !== direction) return words;
    return (
      <span className="flex justify-center text-muted">
        <LoaderCircle aria-hidden="true" size={20} strokeWidth={1.8} className="animate-spin" />
        <span className="sr-only">{words}</span>
      </span>
    );
  };

  return (
    <Shell>
      <div className="mx-auto min-h-dvh max-w-3xl bg-page pb-4">
        <Top now={shown?.now ?? null}>
          {shown ? (
            <Updated
              time={shown.now}
              timeZone={shown.timeZone}
              updating={updating || busy === "newer"}
              stale={stale}
              onUpdate={() => void updateRef.current()}
            />
          ) : null}
        </Top>
        {/* Pulled down at the top, the list reads the newest mail again; the page's own
            gesture takes the place of the browser's reload (web/app.css). Without rows
            there is nothing to bring up to date: the browser's reload stays. */}
        {shown ? <Pull onPull={() => void updateRef.current()} /> : null}
        <main>
          {shown ? (
            <>
              {shown.newer === null ? null : (
                <p ref={top} aria-live="polite" className="text-sm">
                  <Link
                    to="/"
                    search={show}
                    activeOptions={{ exact: true }}
                    onClick={more("newer")}
                    className="block px-5 py-3 text-center text-accent"
                  >
                    {end("newer")}
                  </Link>
                </p>
              )}
              <MailList
                rows={shown.rows}
                now={shown.now}
                timeZone={shown.timeZone}
                stateChange={loaded.status === "ready" ? loaded.stateChange : null}
                {...(q !== ""
                  ? { empty: "Nothing found." }
                  : kind === "sms"
                    ? { empty: "No SMS." }
                    : {})}
              />
              {shown.older === null ? null : (
                <p ref={bottom} aria-live="polite" className="text-sm">
                  <Link
                    to="/"
                    search={{ ...show, before: shown.older }}
                    activeOptions={{ exact: true }}
                    onClick={more("older")}
                    className="block px-5 py-4 text-center text-accent"
                  >
                    {end("older")}
                  </Link>
                </p>
              )}
            </>
          ) : loaded.status === "not_allowed" ? (
            <p className="px-5 py-6 text-sm text-muted">This sign-in may not read mail.</p>
          ) : loaded.status === "invalid" ? (
            <p className="px-5 py-6 text-sm text-muted">{INVALID.operator}</p>
          ) : loaded.status === "unavailable" ? (
            <p className="px-5 py-6 text-sm text-muted">
              {`${kind === "sms" ? "SMS" : "Mail"} could not be loaded.`}{" "}
              {/* A reload, so that an ended sign-in goes through Access again. */}
              <a
                href={`/${Object.keys(show).length === 0 ? "" : `?${new URLSearchParams(show)}`}`}
                className="inline-flex min-h-11 items-center text-accent"
              >
                Try again
              </a>
            </p>
          ) : (
            <p className="px-5 py-6 text-sm text-muted">
              This part of the list is no longer available.{" "}
              <Link to="/" search={show} activeOptions={{ exact: true }} className="text-accent">
                {`Newest ${noun}`}
              </Link>
            </p>
          )}
        </main>
      </div>
    </Shell>
  );
}

/** Why a search could not run, in words. */
const INVALID: Record<MailSearchInvalid, string> = {
  short: "Search for at least 3 characters.",
  long: "This search is too long.",
  characters: "This search has characters that cannot be searched for.",
  operator:
    "Use from:, to:, subject:, after:, before:, has:attachment, in:inbox, in:sent, is:, outcome:, -outcome: or -is:spam with a value.",
  date: "Write dates as YYYY-MM-DD, such as after:2026-12-01.",
  empty: "Type something to search for.",
};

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
/** The results as they were last shown, kept as `kept` keeps the list's. */
let keptResults: { key: string; view: ResultsView; anchor: Anchor | null } | null = null;

/**
 * What the search finds, on the same screen as the list: the rows scroll on downwards
 * as the list's do, a pull or "Update now" reads the first results again in their place,
 * and a return from a mail finds the rows and the place it left. The search is not read
 * again by itself: header searches read about a hundred catalog rows for each row.
 */
function Results({ resultsKey, found }: { resultsKey: string; found: Found | null }) {
  const search = Route.useSearch();
  const q = queryOf(search);
  const kind = kindOf(search);
  const [restored] = useState(() => (keptResults?.key === resultsKey ? keptResults : null));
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
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
      if (latest.current)
        keptResults = { key: resultsKey, view: latest.current, anchor: onScreen.current };
    };
  }, [resultsKey]);
  // On a return, once the router has placed the page itself.
  useLayoutEffect(() => {
    const anchor = restored?.anchor;
    if (!anchor) return undefined;
    const frame = requestAnimationFrame(() => placeAt(anchor));
    return () => cancelAnimationFrame(frame);
  }, [restored]);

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
  // Each "Update now" starts the results afresh: a read of more begun before it is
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
  useEffect(() => {
    const element = bottom.current;
    if (!hasMore || !element) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void moreRef.current();
      },
      { rootMargin: `${AHEAD}px 0px` },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasMore]);

  // A pull or "Update now" reads the first results again; a search's positions hold a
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
    <Shell>
      <div className="mx-auto min-h-dvh max-w-3xl bg-page pb-4">
        <Top now={view?.now ?? null}>
          {view ? (
            <Updated
              time={view.now}
              timeZone={view.timeZone}
              updating={updating}
              stale={stale}
              onUpdate={() => void update()}
            />
          ) : null}
        </Top>
        {view ? <Pull onPull={() => void update()} /> : null}
        <main>
          {view ? (
            <>
              {kind === null ? (
                <p className="px-5 pb-2 text-xs text-muted">
                  Mail only: SMS are found by Status, Outcome and Spam alone.
                </p>
              ) : null}
              <MailList
                rows={view.rows}
                words={view.words}
                now={view.now}
                timeZone={view.timeZone}
                stateChange={view.stateChange}
                empty="Nothing found."
              />
              {view.older === null ? null : (
                <p ref={bottom} aria-live="polite" className="text-sm">
                  <Link
                    to="/"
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
                    className="block px-5 py-4 text-center text-accent"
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
            <p className="px-5 py-6 text-sm text-muted">
              SMS are found by Status, Outcome and Spam alone.{" "}
              <Link to="/" search={here(q, null)} className="text-accent">
                Search mail
              </Link>
            </p>
          ) : found?.status === "invalid" ? (
            <p className="px-5 py-6 text-sm text-muted">{INVALID[found.reason]}</p>
          ) : status === "not_allowed" ? (
            <p className="px-5 py-6 text-sm text-muted">This sign-in may not read mail.</p>
          ) : status === "unavailable" ? (
            <p className="px-5 py-6 text-sm text-muted">The search could not be run. Try again.</p>
          ) : (
            <p className="px-5 py-6 text-sm text-muted">
              These results are no longer available.{" "}
              <Link to="/" search={here(q, kind)} className="text-accent">
                First results
              </Link>
            </p>
          )}
        </main>
      </div>
    </Shell>
  );
}

/**
 * How far the list is pulled down past its top, by a finger or by a wheel or touchpad
 * turned up while the page is at its top; at `PULL` or more, letting go reads again.
 */
function Pull({ onPull }: { onPull: () => void }) {
  const pull = usePull(onPull);
  return (
    <div
      data-pull
      aria-hidden="true"
      className="flex justify-center overflow-hidden text-accent"
      // Styles only in the browser: the page's policy refuses them in its HTML.
      {...(pull > 0 ? { style: { height: Math.min(pull, PULL) } } : {})}
    >
      {pull > 0 ? (
        <span
          className="flex size-9 items-center justify-center self-end rounded-full border border-line bg-surface"
          style={{
            transform: `rotate(${(pull / PULL) * 270}deg)`,
            opacity: pull >= PULL ? 1 : 0.6,
          }}
        >
          <RefreshCw size={18} strokeWidth={2} />
        </span>
      ) : null}
    </div>
  );
}

/**
 * When the list was last read, counted on in the browser, and a button that reads it
 * now: for a keyboard and a screen reader, which have no pull. After a read that
 * failed, the button loads the page anew, so an ended sign-in goes through Access again.
 * Its own component, so that the count, once a second, draws this line alone.
 */
function Updated(props: {
  time: number;
  timeZone: string;
  updating: boolean;
  stale: boolean;
  onUpdate: () => void;
}) {
  const ago = useAgo(props.time);
  return (
    <p className="flex items-center text-xs text-muted">
      <button
        type="button"
        aria-label={props.stale ? "Reload the page" : "Update now"}
        title={props.stale ? "Reload the page" : "Update now"}
        // Not `disabled`, which would take a keyboard's focus away at every read.
        aria-disabled={props.updating}
        onClick={() => {
          if (props.updating) return;
          if (props.stale) window.location.reload();
          else props.onUpdate();
        }}
        className="flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-hover"
      >
        <RefreshCw
          aria-hidden="true"
          size={13}
          strokeWidth={2}
          className={props.updating ? "animate-spin" : undefined}
        />
      </button>
      {/* The turning icon says a read runs; only a failure is read out, not the count
          nor each read. */}
      <output>{props.stale ? "Could not update · " : ""}</output>
      <span>{ago ?? `Updated ${clockTime(props.time, props.timeZone)}`}</span>
    </p>
  );
}

function usePull(onPull: () => void): number {
  const [pulled, setPulled] = useState(0);
  const callback = useRef(onPull);
  useEffect(() => {
    callback.current = onPull;
  });
  useEffect(() => {
    let start: number | null = null;
    let startX = 0;
    // Decided by the finger's first 8 px: a sideways move is a row's swipe, not a pull.
    let downwards: boolean | null = null;
    let distance = 0;
    // A sheet open over the list (the filters) takes its own gestures: a finger drawn
    // down it is no pull of the list behind.
    const sheetOpen = () => document.querySelector("dialog[open]") !== null;
    const touchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      start =
        window.scrollY <= 0 && event.touches.length === 1 && touch && !sheetOpen()
          ? touch.clientY
          : null;
      startX = touch?.clientX ?? 0;
      downwards = null;
      distance = 0;
    };
    const touchMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (start === null || !touch) return;
      if (window.scrollY > 0) {
        start = null;
        distance = 0;
        setPulled(0);
        return;
      }
      if (downwards === null) {
        const across = Math.abs(touch.clientX - startX);
        const down = Math.abs(touch.clientY - start);
        if (across <= 8 && down <= 8) return;
        downwards = down >= across;
      }
      if (!downwards) {
        start = null;
        distance = 0;
        setPulled(0);
        return;
      }
      // Half the finger's way, as a pull meets resistance.
      distance = Math.max(0, (touch.clientY - start) / 2);
      setPulled(distance);
    };
    const touchEnd = () => {
      if (start !== null && distance >= PULL) callback.current();
      touchCancel();
    };
    const touchCancel = () => {
      start = null;
      distance = 0;
      setPulled(0);
    };
    // A wheel has no letting go: the pull counts once it is far enough, and fades when
    // the wheel stops. Only a turn that starts at the top counts, so a fling that
    // reaches the top with momentum left reads nothing; a pinch (Ctrl) is no pull.
    let wheel = 0;
    let fade = 0;
    let last = Number.NEGATIVE_INFINITY;
    let atTop = false;
    const onWheel = (event: WheelEvent) => {
      const now = event.timeStamp;
      if (now - last > 250) atTop = window.scrollY <= 0;
      last = now;
      if (!atTop || event.ctrlKey || window.scrollY > 0 || event.deltaY >= 0 || sheetOpen()) return;
      wheel += -event.deltaY / 3;
      clearTimeout(fade);
      if (wheel >= PULL) {
        wheel = 0;
        // The rest of this turn reads nothing more.
        atTop = false;
        setPulled(0);
        callback.current();
        return;
      }
      setPulled(wheel);
      fade = window.setTimeout(() => {
        wheel = 0;
        setPulled(0);
      }, 250);
    };
    window.addEventListener("touchstart", touchStart, { passive: true });
    window.addEventListener("touchmove", touchMove, { passive: true });
    window.addEventListener("touchend", touchEnd);
    window.addEventListener("touchcancel", touchCancel);
    window.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      clearTimeout(fade);
      window.removeEventListener("touchstart", touchStart);
      window.removeEventListener("touchmove", touchMove);
      window.removeEventListener("touchend", touchEnd);
      window.removeEventListener("touchcancel", touchCancel);
      window.removeEventListener("wheel", onWheel);
    };
  }, []);
  return pulled;
}

/**
 * "Updated 12 s ago" for a read at `time`, counted on in the browser. The Worker and
 * the browser's first render write no such words (they would differ): until then the
 * caller shows the clock time.
 */
function useAgo(time: number | null): string | null {
  const now = useSyncExternalStore(everySecond, nowInSeconds, noTime);
  if (now === null || time === null) return null;
  const seconds = Math.max(0, now - Math.floor(time / 1000));
  if (seconds < 60) return `Updated ${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `Updated ${minutes} min ago`;
  return null;
}
const everySecond = (changed: () => void) => {
  const timer = setInterval(changed, 1000);
  return () => clearInterval(timer);
};
const nowInSeconds = () => Math.floor(Date.now() / 1000);
const noTime = () => null;
