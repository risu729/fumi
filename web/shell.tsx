import { Link, useLocation } from "@tanstack/react-router";
// One module per icon: the package's main entry loads every icon it has.
import Inbox from "lucide-react/icons/inbox";
import Send from "lucide-react/icons/send";
import Settings from "lucide-react/icons/settings";
import type { ReactNode } from "react";

const places = [
  { to: "/", label: "Mail", icon: Inbox },
  { to: "/sent", label: "Sent", icon: Send },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

/**
 * The frame of every screen: the places of the app along the bottom on a phone and down
 * the left side on a wider window, and the screen beside them.
 */
export function Shell({ children }: { children: ReactNode }) {
  // A mail's page and the search belong to the mail list, and a send's page to the sent
  // list, whose links are then no links to this page.
  const within = useLocation({
    select: (location) =>
      location.pathname.startsWith("/m/") || location.pathname === "/search"
        ? "/"
        : location.pathname.startsWith("/sent/")
          ? "/sent"
          : null,
  });
  return (
    <div className="md:flex">
      <nav
        aria-label="Places"
        className="fixed inset-x-0 bottom-0 z-10 flex h-16 border-t border-line bg-surface md:sticky md:top-0 md:h-dvh md:w-44 md:shrink-0 md:flex-col md:gap-1 md:border-t-0 md:border-r md:px-2 md:py-4"
      >
        {places.map(({ to, label, icon: Icon }) => (
          <Link
            key={to}
            to={to}
            activeOptions={{ exact: true, includeSearch: false }}
            {...(within === to ? { "aria-current": "true" as const } : {})}
            className="flex flex-1 flex-col items-center justify-center gap-1 text-xs font-medium text-muted hover:bg-hover aria-[current]:font-semibold aria-[current]:text-text md:min-h-11 md:flex-none md:flex-row md:justify-start md:gap-3 md:rounded md:px-3 md:py-2 md:text-sm"
          >
            <Icon aria-hidden="true" size={20} strokeWidth={1.8} />
            {label}
          </Link>
        ))}
      </nav>
      <div className="min-w-0 flex-1 pb-16 md:pb-0">{children}</div>
    </div>
  );
}
