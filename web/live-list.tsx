import { Link } from "@tanstack/react-router";
import LoaderCircle from "lucide-react/icons/loader-circle";
import RefreshCw from "lucide-react/icons/refresh-cw";
import WifiOff from "lucide-react/icons/wifi-off";
import {
  type MouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { newestFirst } from "../src/web/list-order.ts";
import type { MailListRow, MailSearchInvalid } from "../src/web/web-context.ts";
import type { Kind } from "./filters.tsx";
import { here } from "./list-address.ts";
import { type Live, followChanges } from "./live.ts";
import { MailList, type Section } from "./mail-list.tsx";
import type { ListAnswer } from "./mail.ts";
import { useStateNews, withNews } from "./state-news.ts";
import { clockTime } from "./time.ts";
import { WaitingRows } from "./waiting.tsx";
import { listPane, listScroll, useWide } from "./wide.ts";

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

type Loaded = ListAnswer;
/** The rows on screen and where the list goes on above and below them. */
export interface Shown {
  rows: MailListRow[];
  older: string | null;
  newer: string | null;
  now: number;
  timeZone: string;
  /** To do's kept mail, as its last read found it; null on a list without it. */
  kept: MailListRow[] | null;
  /** More mail is kept than `kept` holds. */
  moreKept: boolean;
  /** Recent live mail currently awaiting MIME extraction. */
  processingCount: number;
}
const shownOf = (list: Extract<Loaded, { status: "ready" }>): Shown => ({
  rows: list.rows,
  older: list.older,
  newer: list.newer,
  now: list.now,
  timeZone: list.timeZone,
  kept: list.kept ?? null,
  moreKept: list.moreKept ?? false,
  processingCount: list.processingCount,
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
  const at = {
    ...current,
    now: fresh.now,
    timeZone: fresh.timeZone,
    kept: fresh.kept ?? current.kept,
    moreKept: fresh.kept === null ? current.moreKept : fresh.moreKept,
    processingCount: fresh.newer === null ? fresh.processingCount : current.processingCount,
  };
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
let remembered: { key: string; shown: Shown; anchor: Anchor | null } | null = null;

/** How far beyond the screen, in pixels, a row is read before it comes into view. */
export const AHEAD = 800;

/** Where each row on screen stood: its part of the list and how far from the top it was. */
export type Anchor = { id: string; section: string | undefined; top: number }[];
const sectionOf = (row: HTMLElement) =>
  row.closest<HTMLElement>("[data-section]")?.dataset["section"];
const rowsOnScreen = () => [...document.querySelectorAll<HTMLElement>("li[data-mail]")];
/** The rows between the list's sticky header and the foot of the window. */
function firstOnScreen(): Anchor | null {
  if (typeof document === "undefined") return null;
  const below = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
  const seen: Anchor = [];
  for (const row of rowsOnScreen()) {
    const box = row.getBoundingClientRect();
    if (box.top >= window.innerHeight) break;
    if (box.bottom > below)
      seen.push({ id: row.dataset["mail"] ?? "", section: sectionOf(row), top: box.top });
  }
  return seen.length === 0 ? null : seen;
}
/**
 * The rows to hold in place while new mail arrives. At the very top there is none: new
 * mail put above is meant to be seen.
 */
export const heldOnScreen = () =>
  typeof window === "undefined" || listScroll() <= 0 ? null : firstOnScreen();
/**
 * Scrolls so that the first of the anchor's rows is as far from the top as it was. A row
 * that left for another part of the list (To do's New to its Kept) holds nothing: the
 * screen would follow it there.
 */
export function placeAt(anchor: Anchor) {
  const rows = new Map(rowsOnScreen().map((row) => [row.dataset["mail"], row]));
  const stayed = anchor.find(({ id, section }) => {
    const row = rows.get(id);
    return row !== undefined && sectionOf(row) === section;
  });
  const row = stayed && rows.get(stayed.id);
  const by = row ? row.getBoundingClientRect().top - stayed.top : 0;
  if (by !== 0) (listPane() ?? window).scrollBy(0, by);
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

/**
 * Live mail and SMS, newest first, read on both ways as the screen nears an end and kept
 * up to date: All mail and what narrows it, and the new mail of To do.
 */
export function LiveList(props: {
  /** One list for each query, kind and starting position; another one starts afresh. */
  listKey: string;
  loaded: Loaded;
  /** The screen's address, which "Try again" loads anew. */
  address: string;
  q: string;
  kind: Kind | null;
  /** Reads a page of it: `page` null is the newest. */
  read: (page: string | null, newer: boolean) => Promise<Loaded>;
  sections: (shown: Shown) => Section[];
  /** Before the rows. */
  above?: (shown: Shown) => ReactNode;
  /** After the last row, once the list has ended. */
  end?: ReactNode;
  empty: ReactNode;
}) {
  const { listKey, loaded, q, kind } = props;
  const show = here(q, kind);
  // What the list's own words call its rows.
  const noun = kind === "sms" ? "SMS" : "mail";
  const [restored] = useState(() => (remembered?.key === listKey ? remembered : null));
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
  const change = (next: (current: Shown) => Shown, anchor: () => Anchor | null) =>
    setView((current) =>
      current.shown ? { shown: next(current.shown), anchor: hold(current, anchor()) } : current,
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
    // While it is captured, so that the scrolling of the list's own pane is heard too.
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll, { capture: true });
      if (latest.current)
        remembered = { key: listKey, shown: latest.current, anchor: onScreen.current };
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
      const next = await props.read(page, direction === "newer");
      if (next?.status !== "ready") throw new Error(String(next?.status));
      const add = (current: Shown) => {
        const known = new Set(current.rows.map((row) => row.id));
        const rows = next.rows.filter((row) => !known.has(row.id));
        return direction === "older"
          ? { ...current, rows: [...current.rows, ...rows], older: next.older }
          : { ...current, rows: [...rows, ...current.rows], newer: next.newer };
      };
      change(add, direction === "newer" ? firstOnScreen : () => null);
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
  const wide = useWide();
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
      { root: wide ? listPane() : null, rootMargin: `${AHEAD}px 0px` },
    );
    for (const element of ends) if (element) observer.observe(element);
    return () => observer.disconnect();
  }, [hasOlder, hasNewer, wide]);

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
      // Away from the newest mail only a pull reads on; a change says nothing of these rows.
      if (!changed) await load("newer");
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
      const next = await props.read(null, false);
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
  // A state set on a row or in the mail open beside the list: the row shows it at once, and
  // the read that follows moves it to where it now belongs.
  useStateNews((news) => {
    change(
      (current) => ({
        ...current,
        rows: withNews(current.rows, news),
        kept: current.kept && withNews(current.kept, news),
      }),
      heldOnScreen,
    );
    void updateRef.current(true);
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
  const processing = (shown?.processingCount ?? 0) > 0;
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
        (processing ||
          (newestAt !== null && now !== undefined && now - Date.parse(newestAt) < FRESH_MS));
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
  }, [newest, newestAt, processing]);

  // The links also work before the page's script runs; then they read the next rows.
  const more = (direction: "older" | "newer") => (event: MouseEvent) => {
    // A click that opens a new tab or window keeps the link's own address.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    void load(direction);
  };
  // While a read runs, gray rows or a turning icon in place of the words, which stay for a
  // screen reader.
  const end = (direction: "older" | "newer") => {
    const words = `${direction === "older" ? "Older" : "Newer"} ${noun}`;
    if (failed === direction) return `${words} could not be loaded. Try again`;
    if (busy !== direction) return words;
    // Older rows come where these stand; newer ones come above the screen.
    if (direction === "older")
      return (
        <>
          <WaitingRows rows={3} />
          <span className="sr-only">{words}</span>
        </>
      );
    return (
      <span className="flex justify-center text-muted">
        <LoaderCircle aria-hidden="true" size={20} strokeWidth={1.8} className="animate-spin" />
        <span className="sr-only">{words}</span>
      </span>
    );
  };

  return (
    <>
      {shown && stale ? <Stale time={shown.now} timeZone={shown.timeZone} /> : null}
      {/* Pulled down at the top, the list reads the newest mail again; the page's own
            gesture takes the place of the browser's reload (web/app.css). Without rows
            there is nothing to bring up to date: the browser's reload stays. */}
      {shown ? <Pull onPull={() => updateRef.current()} /> : null}
      <div aria-busy={updating}>
        {shown ? (
          <>
            {props.above?.(shown)}
            {shown.newer === null && shown.processingCount > 0 ? (
              <ProcessingIndicator count={shown.processingCount} />
            ) : null}
            {shown.newer === null ? null : (
              <p ref={top} aria-live="polite" className="text-sm">
                <Link
                  to="/mail"
                  search={show}
                  activeOptions={{ exact: true }}
                  onClick={more("newer")}
                  className="block px-4 py-3 text-center font-semibold"
                >
                  {end("newer")}
                </Link>
              </p>
            )}
            <MailList
              sections={props.sections(shown)}
              now={shown.now}
              timeZone={shown.timeZone}
              stateChange={loaded.status === "ready" ? loaded.stateChange : null}
              empty={shown.newer === null && shown.processingCount > 0 ? null : props.empty}
            />
            {shown.older === null ? (
              props.end
            ) : (
              <p ref={bottom} aria-live="polite" className="text-sm">
                <Link
                  to="/mail"
                  search={{ ...show, before: shown.older }}
                  activeOptions={{ exact: true }}
                  onClick={more("older")}
                  className={`block text-center font-semibold ${busy === "older" ? "" : "px-4 py-4"}`}
                >
                  {end("older")}
                </Link>
              </p>
            )}
          </>
        ) : loaded.status === "not_allowed" ? (
          <p className="px-4 py-6 text-sm text-muted">This sign-in may not read mail.</p>
        ) : loaded.status === "invalid" ? (
          <p className="px-4 py-6 text-sm text-muted">{INVALID.operator}</p>
        ) : loaded.status === "unavailable" ? (
          <p className="px-4 py-6 text-sm text-muted">
            {`${kind === "sms" ? "SMS" : "Mail"} could not be loaded.`}{" "}
            {/* A reload, so that an ended sign-in goes through Access again. */}
            <a
              href={props.address}
              className="inline-flex min-h-11 items-center font-semibold text-text"
            >
              Try again
            </a>
          </p>
        ) : (
          <p className="px-4 py-6 text-sm text-muted">
            This part of the list is no longer available.{" "}
            <Link
              to="/mail"
              search={show}
              activeOptions={{ exact: true }}
              className="font-semibold text-text"
            >
              {`Newest ${noun}`}
            </Link>
          </p>
        )}
      </div>
    </>
  );
}

/** Why a search could not run, in words. */
export const INVALID: Record<MailSearchInvalid, string> = {
  short: "Search for at least 3 characters.",
  long: "This search is too long.",
  characters: "This search has characters that cannot be searched for.",
  operator:
    "Use from:, to:, subject:, after:, before:, has:attachment, in:inbox, in:sent, is:, outcome:, -outcome: or -is:spam with a value.",
  date: "Write dates as YYYY-MM-DD, such as after:2026-12-01.",
  empty: "Type something to search for.",
};

/**
 * Subtle indicator shown above the newest page while live mail is awaiting MIME
 * extraction. Clears automatically when `MailLive` refreshes after extraction.
 */
function ProcessingIndicator({ count }: { count: number }) {
  return (
    <output className="mx-4 mb-2 flex items-center gap-2 rounded-xl bg-hover px-3.5 py-2 text-xs text-muted">
      <LoaderCircle
        aria-hidden="true"
        size={14}
        strokeWidth={2}
        className="shrink-0 animate-spin motion-reduce:animate-none"
      />
      <span>{count === 1 ? "Processing 1 new message…" : `Processing ${count} new messages…`}</span>
    </output>
  );
}

/**
 * The last read failed (offline, or the sign-in ended), so the rows are as old as the time
 * it names. Reload loads the page anew, so an ended sign-in goes through Access again.
 */
export function Stale(props: { time: number; timeZone: string }) {
  return (
    <output className="mx-4 mb-2 flex min-h-11 items-center gap-2.5 rounded-xl bg-hover pl-3.5 text-sm">
      <WifiOff aria-hidden="true" size={18} strokeWidth={1.8} className="shrink-0 text-warn" />
      <span className="min-w-0 flex-1 py-2">
        {`Could not update. This list is from ${clockTime(props.time, props.timeZone)}.`}
      </span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="h-11 shrink-0 rounded-xl px-3 font-semibold"
      >
        Reload
      </button>
    </output>
  );
}

/**
 * How far the list is pulled down past its top, by a finger or by a wheel or touchpad
 * turned up while the page is at its top; at `PULL` or more, letting go reads again.
 */
export function Pull({ onPull }: { onPull: () => Promise<void> }) {
  const [reading, setReading] = useState(false);
  const pull = usePull(() => {
    setReading(true);
    void onPull().finally(() => setReading(false));
  });
  return (
    <div
      aria-hidden="true"
      data-pull
      className="flex justify-center overflow-hidden"
      // Styles only in the browser: the page's policy refuses them in its HTML.
      {...(pull > 0
        ? { style: { height: Math.min(pull, PULL) } }
        : reading
          ? { style: { height: 44 } }
          : {})}
    >
      {pull > 0 || reading ? (
        <span
          className={`flex size-9 items-center justify-center self-end rounded-full bg-hover ${pull > 0 ? "" : "animate-spin"}`}
          {...(pull > 0
            ? {
                style: {
                  transform: `rotate(${(pull / PULL) * 270}deg)`,
                  opacity: pull >= PULL ? 1 : 0.6,
                },
              }
            : {})}
        >
          <RefreshCw size={18} strokeWidth={2} />
        </span>
      ) : null}
    </div>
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
    // On a wide window the mail beside the list scrolls by itself.
    const elsewhere = ({ target }: Event) => {
      const pane = listPane();
      return pane !== null && !(target instanceof Node && pane.contains(target));
    };
    const touchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      start =
        listScroll() <= 0 &&
        event.touches.length === 1 &&
        touch &&
        !sheetOpen() &&
        !elsewhere(event)
          ? touch.clientY
          : null;
      startX = touch?.clientX ?? 0;
      downwards = null;
      distance = 0;
    };
    const touchMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (start === null || !touch) return;
      if (listScroll() > 0) {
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
      if (elsewhere(event)) return;
      const now = event.timeStamp;
      if (now - last > 250) atTop = listScroll() <= 0;
      last = now;
      if (!atTop || event.ctrlKey || listScroll() > 0 || event.deltaY >= 0 || sheetOpen()) return;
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
