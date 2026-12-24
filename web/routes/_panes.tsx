import { Outlet, createFileRoute, useMatches } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { AllMail, type AllMailData } from "../all-mail.tsx";
import { type ListSearch, sentPosition } from "../list-address.ts";
import { LoadFailed } from "../load-failed.tsx";
import { getMailList, getSentList, type ListAnswer } from "../mail.ts";
import { type SentData, SentList } from "../sent-list.tsx";
import { Shell } from "../shell.tsx";
import { ToDo } from "../todo.tsx";
import { useWide } from "../wide.ts";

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

/** A list as its route last read it. */
type List =
  | { place: "/"; loaded: ListAnswer }
  | { place: "/mail"; loaded: AllMailData; search: ListSearch }
  | { place: "/sent"; loaded: SentData; search: ListSearch };

/** The list this address is, null at the address of a mail. */
function useListHere(): { address: boolean; list: List | null } {
  const matches = useMatches();
  for (const match of matches) {
    if (match.routeId === "/_panes/")
      return {
        address: true,
        list: match.loaderData ? { place: "/", loaded: match.loaderData } : null,
      };
    if (match.routeId === "/_panes/mail")
      return {
        address: true,
        list: match.loaderData
          ? { place: "/mail", loaded: match.loaderData, search: match.search }
          : null,
      };
    if (match.routeId === "/_panes/sent")
      return {
        address: true,
        list: match.loaderData
          ? { place: "/sent", loaded: match.loaderData, search: match.search }
          : null,
      };
  }
  return { address: false, list: null };
}

const keyOf = (list: List) =>
  list.place === "/" ? "/" : `${list.place}?${JSON.stringify(list.search)}`;

function Panes() {
  const wide = useWide();
  const { address, list } = useListHere();
  const open = useMatches({ select: (matches) => matches.at(-1) });
  // The list a mail was opened from stays beside it.
  const [last, setLast] = useState(list);
  if (list && (list.loaded !== last?.loaded || keyOf(list) !== keyOf(last))) setLast(list);
  const shown = address ? list : last;
  // A mail opened by its address alone (a notification, a link) has no list yet: all mail,
  // or the sent mail for one that was sent.
  const own = open?.routeId === "/_panes/sent_/$id" ? "/sent" : "/mail";
  const missing = wide && !address && last === null;
  useEffect(() => {
    if (!missing) return undefined;
    let gone = false;
    const read = async () => {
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
        // The mail is what was asked for; the places beside it still lead to the lists.
      }
    };
    void read();
    return () => {
      gone = true;
    };
  }, [missing, own]);

  return (
    <Shell place={address ? undefined : (last?.place ?? own)}>
      <div className="lg:flex">
        {shown && (address || wide) ? (
          <ListPane key={keyOf(shown)} name={keyOf(shown)} beside={!address}>
            {shown.place === "/" ? (
              <ToDo loaded={shown.loaded} />
            ) : shown.place === "/mail" ? (
              <AllMail data={shown.loaded} search={shown.search} />
            ) : (
              <SentList loaded={shown.loaded} later={sentPosition(shown.search) !== null} />
            )}
          </ListPane>
        ) : address ? null : (
          <div aria-hidden="true" className={`hidden lg:block ${PANE}`}>
            <Waiting />
          </div>
        )}
        {address ? (
          <>
            {/* Nothing, or in place of a list that could not be read, that it could not. */}
            <Outlet />
            {list ? (
              <p className="hidden flex-1 items-center justify-center text-sm text-muted lg:flex">
                Choose a mail to read it here.
              </p>
            ) : null}
          </>
        ) : (
          // Another mail is another pane, which starts at its top.
          <div
            key={open?.id}
            data-scroll-restoration-id="open"
            className="min-w-0 flex-1 lg:h-dvh lg:overflow-y-auto"
          >
            <Outlet />
          </div>
        )}
      </div>
    </Shell>
  );
}

const PANE = "min-w-0 lg:h-dvh lg:w-90 lg:shrink-0 lg:border-r lg:border-line xl:w-106";

/** The list's own column on a wide window; on a phone the page scrolls it. */
function ListPane(props: { name: string; beside: boolean; children: ReactNode }) {
  return (
    <div
      // The screen itself, or what stands beside the open mail. One element for both, so
      // that the list stays as it is when a mail is opened.
      {...(props.beside ? { role: "region", "aria-label": "List" } : { role: "main" })}
      data-list-pane
      // The router brings each list back to its own place.
      data-scroll-restoration-id={`list-${encodeURIComponent(props.name)}`}
      className={`${PANE} lg:overflow-y-auto`}
    >
      {props.children}
    </div>
  );
}

/** The shape of a list whose rows are still being read. */
function Waiting() {
  return Array.from({ length: 12 }, (_, index) => (
    <div
      key={index}
      className="flex h-[55px] flex-col justify-center gap-2 border-b border-line px-4"
    >
      <span className="h-3 w-32 animate-pulse rounded bg-hover motion-reduce:animate-none" />
      <span className="h-3 w-64 animate-pulse rounded bg-hover motion-reduce:animate-none" />
    </div>
  ));
}
