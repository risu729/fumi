import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import BellOff from "lucide-react/icons/bell-off";
import ListTodo from "lucide-react/icons/list-todo";
import LoaderCircle from "lucide-react/icons/loader-circle";
import MailIcon from "lucide-react/icons/mail";
import MessageSquareText from "lucide-react/icons/message-square-text";
import RefreshCw from "lucide-react/icons/refresh-cw";
import X from "lucide-react/icons/x";
import {
  type ComponentType,
  type MouseEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { newestFirst } from "../../src/list-order.ts";
import type { MailListRow } from "../../src/web-context.ts";
import { FilterButton, FilterChips, FilterSheet, type ListShow } from "../filters.tsx";
import { MailList } from "../mail-list.tsx";
import { getMailList } from "../mail.ts";
import { LoadFailed } from "../load-failed.tsx";
import { SearchBox } from "../search-box.tsx";
import { NO_FILTERS, type Filters, writeQuery } from "../search-query.ts";
import { Shell } from "../shell.tsx";
import { clockTime } from "../time.ts";

/** How often the newest page reads the list again while it is on screen. */
const REFRESH_MS = 60_000;
/**
 * How often instead while the newest mail arrived less than `FRESH_MS` ago: its preview,
 * code and outcome follow it by about 20 s (owner, 2026-12-11 16:38 UTC).
 */
const FAST_MS = 5_000;
const FRESH_MS = 60_000;
/** How far, in pixels, the list is pulled down at its top to read it again. */
const PULL = 72;

/** The position an "Older mail" link carries; anything else in the address is none. */
const position = (search: Record<string, unknown>) =>
  typeof search["before"] === "string" && search["before"] !== "" ? search["before"] : null;

/**
 * `?show=not-notified` or `?show=todo` narrows the list (docs/mail-state.md for "To do");
 * any other value shows all of it.
 */
const showOf = (search: Record<string, unknown>): ListShow | null =>
  search["show"] === "not-notified" || search["show"] === "todo" ? search["show"] : null;
/** `?type=mail` or `?type=sms` keeps that kind alone; any other value shows both. */
type Kind = "mail" | "sms";
const kindOf = (search: Record<string, unknown>): Kind | null =>
  search["type"] === "mail" || search["type"] === "sms" ? search["type"] : null;
/** The address's narrowing of the list, as the list's own links carry it on. */
const narrowing = (search: Record<string, unknown>): { show?: ListShow; type?: Kind } => {
  const kind = kindOf(search);
  const show = showOf(search);
  return {
    ...(show === null ? {} : { show }),
    ...(kind === null ? {} : { type: kind }),
  };
};

export const Route = createFileRoute("/")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { before?: string; show?: ListShow; type?: Kind } => {
    const before = position(search);
    return { ...narrowing(search), ...(before === null ? {} : { before }) };
  },
  // The router hands on what the address held beside the validated value, so each
  // value is taken with the same check everywhere it is read.
  loaderDeps: ({ search }) => ({
    before: position(search),
    show: showOf(search),
    kind: kindOf(search),
  }),
  loader: ({ deps }) =>
    getMailList({
      data: { page: deps.before, show: deps.show, kind: deps.kind },
    }),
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
  search: { show?: ListShow; type?: Kind };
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
  const search = Route.useSearch();
  // One list for each starting position and narrowing; another one starts afresh.
  const key = JSON.stringify([position(search), showOf(search), kindOf(search)]);
  return <List key={key} listKey={key} />;
}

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

function List({ listKey }: { listKey: string }) {
  const loaded = Route.useLoaderData();
  const search = Route.useSearch();
  const narrowed = showOf(search);
  const kind = kindOf(search);
  const show = narrowing(search);
  // What the list's own words call its rows.
  const noun = kind === "sms" ? "SMS" : "mail";
  const navigate = useNavigate();
  // When the filter sheet was opened, which its "last days" count from; null when shut.
  const [sheetAt, setSheetAt] = useState<number | null>(null);
  const openSheet = () => setSheetAt(Date.now());
  // Words or a filter search (the same as the search's own box and chips), which finds
  // mail alone; "Not notified", "To do" and SMS alone narrow the list itself, and nothing
  // at all is the whole list.
  const go = (text: string, filters: Filters, narrowTo: ListShow | null, only: Kind | null) => {
    const q = writeQuery(text, filters);
    const type = only === null ? {} : { type: only };
    if (narrowTo !== null) void navigate({ to: "/", search: { show: narrowTo, ...type } });
    else if (only !== "sms" && q !== "") void navigate({ to: "/search", search: { q } });
    else void navigate({ to: "/", search: type });
  };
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
  }, [view]);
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
        data: { page, show: narrowed, kind, newer: direction === "newer" },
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

  // Reads the newest page again and merges it into the screen: every 5 s or every
  // minute (below) while the screen reaches the newest mail and the page is on screen,
  // when the window comes back to the front, and when the owner pulls the list down at its top. Away from the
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
  const update = async () => {
    if (!latest.current) return;
    if (latest.current.newer !== null) {
      await load("newer");
      return;
    }
    if (updatingRef.current) return;
    updatingRef.current = true;
    setUpdating(true);
    try {
      const next = await getMailList({ data: { page: null, show: narrowed, kind } });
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
  };
  const updateRef = useRef(update);
  useEffect(() => {
    updateRef.current = update;
  });
  // Each read is timed from the end of the one before, by how new the newest row is; a
  // new newest row times the next read afresh.
  const newestAt = shown?.rows[0]?.receivedAt ?? null;
  useEffect(() => {
    if (!newest) return undefined;
    let timer = 0;
    let stopped = false;
    const arm = () => {
      // By the server's clock of the last read, not the device's, which can be off.
      const now = latest.current?.now;
      const fresh =
        !failing.current &&
        newestAt !== null &&
        now !== undefined &&
        now - Date.parse(newestAt) < FRESH_MS;
      timer = window.setTimeout(() => void turn(), fresh ? FAST_MS : REFRESH_MS);
    };
    const turn = async () => {
      if (document.visibilityState === "visible") await updateRef.current();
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
        <header className="sticky top-0 z-[2] bg-page px-2 pt-2 pb-1">
          {/* The app's icon at the top left (owner, 2026-12-11 17:34 UTC), then the box. */}
          <div className="flex items-center gap-2">
            <img src="/icon.svg" alt="fumi" width={28} height={28} className="shrink-0" />
            <SearchBox
              value=""
              onSearch={(text) =>
                void navigate({ to: "/search", search: text === "" ? {} : { q: text } })
              }
            >
              <FilterButton on={narrowed !== null || kind !== null} onOpen={openSheet} />
            </SearchBox>
          </div>
          {shown ? (
            <Updated
              time={shown.now}
              timeZone={shown.timeZone}
              updating={updating || busy === "newer"}
              stale={stale}
              onUpdate={() => void updateRef.current()}
            />
          ) : null}
        </header>
        {/* Pulled down at the top, the list reads the newest mail again; the page's own
            gesture takes the place of the browser's reload (web/app.css). Without rows
            there is nothing to bring up to date: the browser's reload stays. */}
        {shown ? <Pull onPull={() => void updateRef.current()} /> : null}
        <main>
          {/* The list's own filters are "Not notified", "To do" and the kind (Mail or SMS
              alone); the others search, which finds mail alone (docs/web-client.md,
              "Filters"). While one narrows the list, its chip takes it off and keeps the
              other; SMS, "Not notified" and "To do" go with no filter of the search's. */}
          <FilterChips
            filters={NO_FILTERS}
            others={narrowed === null && kind !== "sms"}
            now={shown?.now ?? null}
            onOpen={openSheet}
            onChange={(filters) => go("", filters, null, kind)}
          >
            {kind === null ? null : (
              <Narrowing
                search={narrowed === null ? {} : { show: narrowed }}
                icon={kind === "sms" ? MessageSquareText : MailIcon}
                label={kind === "sms" ? "SMS" : "Mail"}
                rest={kind === "sms" ? "show mail too" : "show SMS too"}
              />
            )}
            {narrowed !== null ? (
              <Narrowing
                search={kind === null ? {} : { type: kind }}
                icon={narrowed === "todo" ? ListTodo : BellOff}
                label={narrowed === "todo" ? "To do" : "Not notified"}
                rest={kind === "sms" ? "show all SMS" : "show all mail"}
              />
            ) : null}
          </FilterChips>
          <FilterSheet
            open={sheetAt !== null}
            onClose={() => setSheetAt(null)}
            filters={NO_FILTERS}
            now={sheetAt ?? 0}
            show={narrowed}
            kind={kind}
            onApply={(filters, narrowTo, only) => {
              setSheetAt(null);
              go("", filters, narrowTo, only);
            }}
          />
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
                {...(kind === "sms" ? { empty: "No SMS." } : {})}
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
