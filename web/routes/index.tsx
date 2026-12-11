import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import RefreshCw from "lucide-react/icons/refresh-cw";
import { useEffect } from "react";
import { MailList } from "../mail-list.tsx";
import { getMailList } from "../mail.ts";
import { LoadFailed } from "../load-failed.tsx";
import { Shell } from "../shell.tsx";
import { clockTime } from "../time.ts";

/** How often the newest page reads the list again while it is on screen. */
const REFRESH_MS = 60_000;

export const Route = createFileRoute("/")({
  // `before` is the position an "Older mail" link carries; anything else is dropped.
  validateSearch: (search: Record<string, unknown>): { before?: string } =>
    typeof search["before"] === "string" && search["before"] !== ""
      ? { before: search["before"] }
      : {},
  loaderDeps: ({ search }) => ({ before: search.before ?? null }),
  loader: ({ deps }) => getMailList({ data: { page: deps.before } }),
  component: Mail,
  errorComponent: LoadFailed,
});

function Mail() {
  const list = Route.useLoaderData();
  const { before } = Route.useSearch();
  const router = useRouter();
  const newest = before === undefined;

  // The newest page follows new mail: once a minute while it is on screen, and when
  // the window comes back to the front.
  useEffect(() => {
    if (!newest) return undefined;
    const refresh = () => {
      if (document.visibilityState === "visible") void router.invalidate();
    };
    const timer = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [newest, router]);

  return (
    <Shell>
      <div className="mx-auto max-w-3xl">
        <header className="sticky top-0 flex items-center justify-between gap-3 border-b border-line bg-surface px-5 py-3">
          <div>
            <h1 className="text-xl font-semibold">Mail</h1>
            {list.status === "ready" ? (
              <p className="text-[13px] text-muted">
                {newest ? "Newest first" : "Older mail"} · updated{" "}
                {clockTime(list.now, list.timeZone)}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            className="flex items-center gap-2 rounded px-3 py-2 text-sm text-accent hover:bg-hover"
            onClick={() => void router.invalidate()}
          >
            <RefreshCw aria-hidden="true" size={16} strokeWidth={1.8} />
            Refresh
          </button>
        </header>
        <main>
          {list.status === "ready" ? (
            <>
              {newest ? null : (
                <p className="border-b border-line px-5 py-3 text-sm">
                  <Link to="/" className="text-accent">
                    Newest mail
                  </Link>
                </p>
              )}
              <MailList rows={list.rows} now={list.now} timeZone={list.timeZone} />
              {list.older === null ? null : (
                <p className="px-5 py-4 text-sm">
                  <Link to="/" search={{ before: list.older }} className="text-accent">
                    Older mail
                  </Link>
                </p>
              )}
            </>
          ) : list.status === "not_allowed" ? (
            <p className="px-5 py-6 text-sm text-muted">This sign-in may not read mail.</p>
          ) : (
            <p className="px-5 py-6 text-sm text-muted">
              This part of the list is no longer available.{" "}
              <Link to="/" className="text-accent">
                Newest mail
              </Link>
            </p>
          )}
        </main>
      </div>
    </Shell>
  );
}
