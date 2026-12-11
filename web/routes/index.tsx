import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import BellOff from "lucide-react/icons/bell-off";
import RefreshCw from "lucide-react/icons/refresh-cw";
import SearchIcon from "lucide-react/icons/search";
import Send from "lucide-react/icons/send";
import { type MouseEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MailListRow } from "../../src/web-context.ts";
import { MailList } from "../mail-list.tsx";
import { getMailList } from "../mail.ts";
import { LoadFailed } from "../load-failed.tsx";
import { Shell } from "../shell.tsx";
import { clockTime } from "../time.ts";

/** How often the newest page reads the list again while it is on screen. */
const REFRESH_MS = 60_000;

/** The position an "Older mail" link carries; anything else in the address is none. */
const position = (search: Record<string, unknown>) =>
  typeof search["before"] === "string" && search["before"] !== "" ? search["before"] : null;

/** `?show=not-notified` narrows the list; any other value shows all of it. */
const NOT_NOTIFIED = "not-notified";
const notNotified = (search: Record<string, unknown>) => search["show"] === NOT_NOTIFIED;

export const Route = createFileRoute("/")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { before?: string; show?: typeof NOT_NOTIFIED } => {
    const before = position(search);
    return {
      ...(notNotified(search) ? { show: NOT_NOTIFIED } : {}),
      ...(before === null ? {} : { before }),
    };
  },
  // The router hands on what the address held beside the validated value, so each
  // value is taken with the same check everywhere it is read.
  loaderDeps: ({ search }) => ({ before: position(search), notNotified: notNotified(search) }),
  loader: ({ deps }) => getMailList({ data: { page: deps.before, notNotified: deps.notNotified } }),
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
const newerThan = (row: MailListRow, other: MailListRow) =>
  (row.receivedAt ?? "") > (other.receivedAt ?? "") ||
  ((row.receivedAt ?? "") === (other.receivedAt ?? "") && row.id > other.id);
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

function Mail() {
  const search = Route.useSearch();
  // One list for each starting position and narrowing; another one starts afresh.
  const key = JSON.stringify([position(search), notNotified(search)]);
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
  const narrowed = notNotified(search);
  const show = narrowed ? ({ show: NOT_NOTIFIED } as const) : {};
  const router = useRouter();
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
  // The loader's answer once more (the Refresh button, or the read after a return): the
  // screen takes what changed.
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
        data: { page, notNotified: narrowed, newer: direction === "newer" },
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

  // Once the screen reaches the newest mail it follows new mail: once a minute while it
  // is on screen, and when the window comes back to the front. A read that fails leaves
  // the rows as they are, and the next turn tries again.
  const newest = shown !== null && shown.newer === null;
  useEffect(() => {
    if (!newest) return undefined;
    let live = true;
    const refresh = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const next = await getMailList({ data: { page: null, notNotified: narrowed } });
        // Anything that is not the function's own answer (another server's page under
        // this address) counts as a failed read.
        if (live && next?.status === "ready")
          setView((current) =>
            current.shown
              ? {
                  shown: merged(current.shown, shownOf(next)),
                  anchor: held(placed, current, heldOnScreen()),
                }
              : current,
          );
      } catch {
        // Offline, or the sign-in ended: "updated" keeps the time of the last read.
      }
    };
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    const visible = () => void refresh();
    document.addEventListener("visibilitychange", visible);
    return () => {
      // An answer still on its way belongs to a screen that is gone.
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [newest, narrowed]);

  // The links also work before the page's script runs; then they read the next rows.
  const more = (direction: "older" | "newer") => (event: MouseEvent) => {
    // A click that opens a new tab or window keeps the link's own address.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    void load(direction);
  };
  const end = (direction: "older" | "newer") =>
    busy === direction
      ? "Loading…"
      : failed === direction
        ? `${direction === "older" ? "Older" : "Newer"} mail could not be loaded. Try again`
        : direction === "older"
          ? "Older mail"
          : "Newer mail";

  return (
    <Shell>
      <div className="mx-auto max-w-3xl">
        <header className="sticky top-0 z-[1] flex items-center justify-between gap-3 border-b border-line bg-surface px-5 py-3">
          <div>
            <h1 className="text-xl font-semibold">Mail</h1>
            {shown ? (
              <p className="text-[13px] text-muted">
                {newest ? "Newest first" : "Older mail"} · updated{" "}
                {clockTime(shown.now, shown.timeZone)}
              </p>
            ) : null}
          </div>
          <div className="flex items-center">
            <Link
              to="/search"
              className="flex min-h-11 items-center gap-2 rounded px-3 text-sm text-accent hover:bg-hover"
            >
              <SearchIcon aria-hidden="true" size={16} strokeWidth={1.8} />
              Search
            </Link>
            <Link
              to="/sent"
              className="flex min-h-11 items-center gap-2 rounded px-3 text-sm text-accent hover:bg-hover"
            >
              <Send aria-hidden="true" size={16} strokeWidth={1.8} />
              Sent
            </Link>
            <button
              type="button"
              className="flex min-h-11 items-center gap-2 rounded px-3 text-sm text-accent hover:bg-hover"
              onClick={() => void router.invalidate()}
            >
              <RefreshCw aria-hidden="true" size={16} strokeWidth={1.8} />
              Refresh
            </button>
          </div>
        </header>
        <main>
          <nav aria-label="Shown mail" className="flex gap-2 border-b border-line px-5 py-2.5">
            {(
              [
                ["All", {}, !narrowed, null],
                // The icon the rows use for the same words.
                ["Not notified", { show: NOT_NOTIFIED }, narrowed, BellOff],
              ] as const
            ).map(([label, to, current, Icon]) => (
              <Link
                key={label}
                to="/"
                search={to}
                // The router marks a link only on its exact address; which of the two
                // lists is shown holds on every page of it. The pill is drawn 32 px tall,
                // and its `::after` makes a finger's target of 46 px.
                activeOptions={{ exact: true }}
                aria-current={current ? "page" : undefined}
                className="relative flex h-8 items-center gap-1.5 rounded-full border border-line px-3 text-sm text-muted after:absolute after:inset-x-0 after:-inset-y-2 hover:bg-hover aria-[current=page]:border-text aria-[current=page]:font-medium aria-[current=page]:text-text"
              >
                {Icon ? <Icon aria-hidden="true" size={15} strokeWidth={1.8} /> : null}
                {label}
              </Link>
            ))}
          </nav>
          {shown && loaded.status !== "ready" ? (
            // A Refresh that the Worker could not answer; the rows stay.
            <output className="block border-b border-line px-5 py-3 text-sm text-muted">
              Mail could not be loaded. Refresh to try again.
            </output>
          ) : null}
          {shown ? (
            <>
              {shown.newer === null ? null : (
                <p ref={top} aria-live="polite" className="border-b border-line text-sm">
                  <Link
                    to="/"
                    search={show}
                    activeOptions={{ exact: true }}
                    onClick={more("newer")}
                    className="block px-5 py-3 text-accent"
                  >
                    {end("newer")}
                  </Link>
                </p>
              )}
              <MailList rows={shown.rows} now={shown.now} timeZone={shown.timeZone} />
              {shown.older === null ? null : (
                <p ref={bottom} aria-live="polite" className="text-sm">
                  <Link
                    to="/"
                    search={{ ...show, before: shown.older }}
                    activeOptions={{ exact: true }}
                    onClick={more("older")}
                    className="block px-5 py-4 text-accent"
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
              Mail could not be loaded. Refresh to try again.
            </p>
          ) : (
            <p className="px-5 py-6 text-sm text-muted">
              This part of the list is no longer available.{" "}
              <Link to="/" search={show} activeOptions={{ exact: true }} className="text-accent">
                Newest mail
              </Link>
            </p>
          )}
        </main>
      </div>
    </Shell>
  );
}
