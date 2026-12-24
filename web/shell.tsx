import { Link } from "@tanstack/react-router";
// One module per icon: the package's main entry loads every icon it has.
import ListTodo from "lucide-react/icons/list-todo";
import Mails from "lucide-react/icons/mails";
import PenLine from "lucide-react/icons/pen-line";
import Send from "lucide-react/icons/send";
import Settings from "lucide-react/icons/settings";
import type { ReactNode } from "react";
import { useSelection } from "./selection.ts";

/**
 * The places of the app (ADR 0030). Settings is opened rarely, so on a phone it is an icon
 * at the top of To do and not a fourth place under the thumb.
 */
const places = [
  { to: "/", label: "To do", icon: ListTodo },
  { to: "/mail", label: "All mail", icon: Mails },
  { to: "/sent", label: "Sent", icon: Send },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

/** An icon alone in a screen's bar, 44 px each way. */
export const ICON_BUTTON =
  "flex size-11 shrink-0 items-center justify-center rounded-xl hover:bg-hover";

/** The way to a new mail, in the bar of a list on a phone; a wider window has it in the places. */
export const WriteButton = () => (
  <Link
    to="/write"
    aria-label="Write a mail"
    title="Write a mail"
    className={`${ICON_BUTTON} md:hidden`}
  >
    <PenLine aria-hidden="true" size={20} strokeWidth={1.8} />
  </Link>
);

/** A list's own width on a phone or beside a mail, at least as tall as the screen over the places. */
export function Column({ children }: { children: ReactNode }) {
  // The bar for the chosen rows stands over the foot of the list, so its end scrolls clear of it.
  const { picked } = useSelection();
  return (
    <div
      className={`mx-auto min-h-[calc(100dvh-60px)] max-w-3xl md:min-h-dvh ${picked ? "pb-9 md:pb-22" : "pb-4"}`}
    >
      {children}
    </div>
  );
}

/** The top of a place: its name and what can be done there. */
export function Bar({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="sticky top-0 z-[2] flex h-[50px] items-center gap-1 bg-surface pr-2 pl-4">
      <img src="/icon.svg" alt="" width={26} height={26} className="md:hidden" />
      <h1 className="min-w-0 flex-1 pl-2.5 text-[22px] leading-7 font-semibold md:pl-0">{title}</h1>
      {children}
      <Link
        to="/settings"
        aria-label="Settings"
        title="Settings"
        className={`${ICON_BUTTON} md:hidden`}
      >
        <Settings aria-hidden="true" size={21} strokeWidth={1.8} />
      </Link>
    </header>
  );
}

/**
 * The frame of every screen: the places of the app along the bottom on a phone and down
 * the left side on a wider window, and the screen beside them. `place` is the place an
 * opened mail belongs to, whose link is then no link to this page. `reading`: a mail is
 * open, whose own buttons take the place of the bar on a phone.
 */
export function Shell({
  place,
  reading = false,
  children,
}: {
  place?: string | undefined;
  reading?: boolean;
  children: ReactNode;
}) {
  // On a phone the bar for the chosen rows stands in its place.
  const { picked } = useSelection();
  return (
    <div className="md:flex">
      <nav
        aria-label="Places"
        className={`fixed inset-x-0 bottom-0 z-10 h-[60px] border-t border-line bg-surface px-2 md:sticky md:top-0 md:h-dvh md:w-52 md:shrink-0 md:flex-col md:gap-0.5 md:border-t-0 md:border-r md:px-3 md:py-3 print:hidden ${reading || picked ? "hidden" : "flex"} md:flex`}
      >
        <p className="hidden h-11 shrink-0 items-center gap-3 px-3 text-lg font-semibold md:mb-1 md:flex">
          <img src="/icon.svg" alt="" width={24} height={24} />
          fumi
        </p>
        <Link
          to="/write"
          className="mb-3 hidden h-11 shrink-0 items-center gap-3 rounded-xl border border-line px-3 text-[15px] font-semibold hover:bg-hover md:flex"
        >
          <PenLine aria-hidden="true" size={19} strokeWidth={1.8} />
          Write
        </Link>
        {places.map(({ to, label, icon: Icon }) => (
          <Link
            key={to}
            to={to}
            activeOptions={{ exact: true, includeSearch: false }}
            {...(place === to ? { "aria-current": "true" as const } : {})}
            className={`group flex-1 flex-col items-center justify-center text-xs leading-4 font-medium text-muted aria-[current]:font-semibold aria-[current]:text-text md:min-h-11 md:flex-none md:flex-row md:justify-start md:gap-3 md:rounded-xl md:px-3 md:text-[15px] md:hover:bg-hover md:aria-[current]:bg-hover ${to === "/settings" ? "hidden md:mt-auto md:flex" : "flex"}`}
          >
            <span className="flex h-7 w-14 items-center justify-center rounded-full group-aria-[current]:bg-hover md:size-auto">
              <Icon aria-hidden="true" size={21} strokeWidth={1.8} />
            </span>
            {label}
          </Link>
        ))}
      </nav>
      <div className={`min-w-0 flex-1 md:pb-0 ${reading ? "" : "pb-[60px]"}`}>{children}</div>
    </div>
  );
}
