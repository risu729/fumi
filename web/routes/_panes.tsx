import {
  Outlet,
  createFileRoute,
  useLocation,
  useMatches,
  useNavigate,
} from "@tanstack/react-router";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AllMail, type AllMailData } from "../all-mail.tsx";
import { type DraftsData, DraftsList } from "../drafts-list.tsx";
import { type ListSearch, sentPosition } from "../list-address.ts";
import { LoadFailed } from "../load-failed.tsx";
import { getMailList, getSentList, type ListAnswer } from "../mail.ts";
import { Notice } from "../notice.tsx";
import { markReadingOrder } from "../reading-order.ts";
import { useOutboxChanges } from "../outbox-news.ts";
import { type ScheduledData, ScheduledList } from "../scheduled-list.tsx";
import { type SentData, SentList } from "../sent-list.tsx";
import { Shell } from "../shell.tsx";
import { ShortcutList } from "../shortcut-list.tsx";
import { useShortcutKeys, useShortcuts, wantSearch } from "../shortcuts.ts";
import { useStateNews } from "../state-news.ts";
import { ToDo } from "../todo.tsx";
import { WaitingRows } from "../waiting.tsx";
import { listPane, openPane, useWide } from "../wide.ts";
import { getDrafts, getWaiting } from "../writing.ts";

/**
 * The lists and what they open (ADR 0030). A phone shows one or the other; a wide window
 * shows them side by side, each scrolling by itself, and the list stays as it is while one
 * mail after another is opened from it. So this frame draws the list, from what its route
 * read, and the routes of the lists draw nothing themselves.
 */
export const Route = createFileRoute("/_panes")({
  component: Panes,
  errorComponent: LoadFailed,
});

/** A list as its route last read it; `loaded` is null while it is read for the first time. */
type List =
  | { place: "/"; loaded: ListAnswer | null }
  | { place: "/mail"; loaded: AllMailData | null; search: ListSearch }
  | { place: "/sent"; loaded: SentData | null; search: ListSearch }
  | { place: "/scheduled"; loaded: ScheduledData | null }
  | { place: "/drafts"; loaded: DraftsData | null };

/** The list this address is, null at the address of a mail or when it could not be read. */
function useListHere(): { address: boolean; list: List | null } {
  const matches = useMatches();
  for (const match of matches) {
    // Without an answer the route shows that it failed, or the list its shape.
    const loaded = match.loaderData || match.status === "pending";
    if (match.routeId === "/_panes/")
      return {
        address: true,
        list: loaded ? { place: "/", loaded: match.loaderData ?? null } : null,
      };
    if (match.routeId === "/_panes/mail")
      return {
        address: true,
        list: loaded
          ? { place: "/mail", loaded: match.loaderData ?? null, search: match.search }
          : null,
      };
    if (match.routeId === "/_panes/sent")
      return {
        address: true,
        list: loaded
          ? { place: "/sent", loaded: match.loaderData ?? null, search: match.search }
          : null,
      };
    if (match.routeId === "/_panes/scheduled")
      return {
        address: true,
        list: loaded ? { place: "/scheduled", loaded: match.loaderData ?? null } : null,
      };
    if (match.routeId === "/_panes/drafts")
      return {
        address: true,
        list: loaded ? { place: "/drafts", loaded: match.loaderData ?? null } : null,
      };
  }
  return { address: false, list: null };
}

const keyOf = (list: List) =>
  !("search" in list) ? list.place : `${list.place}?${JSON.stringify(list.search)}`;

/**
 * The list last on screen, for a mail that is opened again from elsewhere (back from
 * Settings). Only an effect writes it, and effects run in the browser alone, so the
 * Worker's copy of this module never holds one.
 */
let remembered: List | null = null;

/** The place that has this list: what waits and what is not sent yet are parts of Sent. A
 * place at its own address says itself that it is open. */
const placeOf = (address: boolean, place: List["place"] | undefined) =>
  place === "/scheduled" || place === "/drafts" ? "/sent" : address ? undefined : place;

/** A list of Sent once more; null for any other, and when it cannot be read now. */
async function readOutbox(list: List): Promise<List | null> {
  if (list.place === "/drafts") {
    const loaded = await getDrafts();
    return loaded.status === "ready" ? { ...list, loaded } : null;
  }
  if (list.place === "/scheduled") {
    const loaded = await getWaiting();
    return loaded.status === "ready" ? { ...list, loaded } : null;
  }
  if (list.place !== "/sent") return null;
  const loaded = await getSentList({ data: { page: sentPosition(list.search) } });
  return loaded.status === "ready" ? { ...list, loaded } : null;
}

function Panes() {
  const wide = useWide();
  const { address, list } = useListHere();
  const open = useMatches({ select: (matches) => matches.at(-1) });
  // The list a mail was opened from stays beside it.
  const [last, setLast] = useState(list?.loaded ? list : remembered);
  if (list?.loaded && (list.loaded !== last?.loaded || keyOf(list) !== keyOf(last))) setLast(list);
  useEffect(() => {
    remembered = last;
  }, [last]);
  // A list the owner comes back to is there at once, as it was, while it is read again.
  const shown =
    !address || (list && !list.loaded && last && keyOf(list) === keyOf(last)) ? last : list;
  // A mail opened by its address alone (a notification, a link) has no list yet: all mail,
  // or the sent mail for one that was sent.
  const own = open?.routeId === "/_panes/sent_/$id" ? "/sent" : "/mail";
  const missing = wide && !address && last === null;
  const [unread, setUnread] = useState(false);
  const readRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!missing) return undefined;
    let gone = false;
    const read = async () => {
      setUnread(false);
      try {
        const found: List =
          own === "/sent"
            ? { place: "/sent", loaded: await getSentList({ data: { page: null } }), search: {} }
            : {
                place: "/mail",
                loaded: { reader: "list", list: await getMailList({ data: { page: null } }) },
                search: {},
              };
        if (!gone) setLast((current) => current ?? found);
      } catch {
        if (!gone) setUnread(true);
      }
    };
    readRef.current = () => void read();
    // Back in front or online again, it is worth another try.
    const visible = () => {
      if (document.visibilityState === "visible") void read();
    };
    void read();
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", visible);
    return () => {
      gone = true;
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", visible);
    };
  }, [missing, own]);

  // What was just sent or kept is in the list beside it, whose route is not open.
  const outbox = useOutboxChanges();
  const seen = useRef(outbox);
  useEffect(() => {
    if (seen.current === outbox) return undefined;
    seen.current = outbox;
    if (address || !last) return undefined;
    let gone = false;
    const read = async () => {
      // One that cannot be read now stays as it is.
      const found = await readOutbox(last).catch(() => null);
      if (!gone && found) setLast((current) => (current === last ? found : current));
    };
    void read();
    return () => {
      gone = true;
    };
  }, [outbox, address, last]);

  // On a phone the list is not there to hear of what is done on the mail opened from it.
  useStateNews(markReadingOrder);
  const navigate = useNavigate();
  useShortcutKeys();
  useShortcuts("app", {
    "/": () => {
      wantSearch();
      void navigate({ to: "/mail" });
    },
  });

  return (
    <Shell
      place={placeOf(address, address ? list?.place : (last?.place ?? own))}
      reading={!address}
    >
      <div className="lg:flex">
        {shown && (address || wide) ? (
          <ListPane key={shown.place} name={keyOf(shown)} beside={!address}>
            {shown.place === "/" ? (
              <ToDo loaded={shown.loaded} />
            ) : shown.place === "/scheduled" ? (
              <ScheduledList loaded={shown.loaded} />
            ) : shown.place === "/drafts" ? (
              <DraftsList loaded={shown.loaded} />
            ) : shown.place === "/mail" ? (
              <AllMail data={shown.loaded} search={shown.search} />
            ) : (
              <SentList loaded={shown.loaded} later={sentPosition(shown.search) !== null} />
            )}
          </ListPane>
        ) : address ? null : unread ? (
          <div className={`hidden px-4 py-6 text-sm text-muted lg:block ${PANE}`}>
            <p>The list could not be loaded.</p>
            <button
              type="button"
              onClick={() => readRef.current()}
              className="min-h-11 font-semibold text-text"
            >
              Try again
            </button>
          </div>
        ) : (
          <div className={`hidden overflow-hidden lg:block ${PANE}`}>
            <WaitingRows rows={24} />
          </div>
        )}
        {address ? (
          <>
            {/* Nothing, or in place of a list that could not be read, that it could not. A new
                one for each list and each read of it: the old one would keep what waits from
                view, or its failure in view. */}
            <Outlet key={`${open?.id}:${open?.status}`} />
            {list ? (
              <div className="hidden flex-1 flex-col items-center justify-center gap-7 text-sm text-muted lg:flex">
                <p>Choose a mail to read it here.</p>
                <ShortcutList />
              </div>
            ) : null}
          </>
        ) : (
          // Another mail is another pane, which starts at its top.
          <OpenPane key={open?.id}>
            <Outlet />
          </OpenPane>
        )}
      </div>
      <Notice />
    </Shell>
  );
}

// Both panes are `relative`: what they hold in a place of its own (`sr-only` text) is then
// cut and scrolled with them, and does not make the page itself scroll.
const PANE = "relative min-w-0 lg:h-dvh lg:w-90 lg:shrink-0 lg:border-r lg:border-line xl:w-106";

/** What was opened from the list. */
function OpenPane({ children }: { children: ReactNode }) {
  const pane = useRef<HTMLDivElement>(null);
  // Beside the list, the mail comes after every row of it for the keyboard: Tab and the
  // keys that scroll go on in the mail that was just opened instead.
  useEffect(() => {
    if (openPane()) pane.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={pane}
      tabIndex={-1}
      data-open-pane
      data-scroll-restoration-id="open"
      className="relative min-w-0 flex-1 outline-none lg:h-dvh lg:overflow-y-auto print:h-auto print:overflow-visible"
    >
      {children}
    </div>
  );
}

/** Counts the moves between addresses, in the browser alone: a list's address is its key. */
let moves = 0;

/** The list's own column on a wide window; on a phone the page scrolls it. */
function ListPane(props: { name: string; beside: boolean; children: ReactNode }) {
  // The router puts a list back to its place when it is drawn anew. One that stays while
  // the address changes beside it is where the owner scrolled it, so the router must not
  // find it by the name it had at another address.
  const href = useLocation({ select: (location) => location.href });
  const [name, setName] = useState({ list: props.name, href, moved: "" });
  if (name.list !== props.name) setName({ list: props.name, href, moved: "" });
  else if (name.href !== href) setName({ ...name, href, moved: `-${++moves}` });
  return (
    <div
      // The screen itself, or what stands beside the open mail. One element for both, so
      // that the list stays as it is when a mail is opened.
      {...(props.beside ? { role: "region", "aria-label": "List" } : { role: "main" })}
      data-list-pane
      data-scroll-restoration-id={`list-${encodeURIComponent(props.name)}${name.moved}`}
      // The rows' places are held by web/live-list.tsx, as on the page itself (web/app.css).
      className={`${PANE} [overflow-anchor:none] lg:overflow-y-auto ${props.beside ? "print:hidden" : ""}`}
    >
      <Rewind name={props.name} />
      {props.children}
    </div>
  );
}

/**
 * Another query of the same screen starts at its top. It comes before the list, so that a
 * list the owner returns to finds the pane there before it goes to its place.
 */
function Rewind({ name }: { name: string }) {
  // Not as the pane is first drawn: a reload finds it where the router has put it.
  const last = useRef(name);
  useLayoutEffect(() => {
    if (last.current === name) return;
    last.current = name;
    listPane()?.scrollTo(0, 0);
  }, [name, last]);
  return null;
}
