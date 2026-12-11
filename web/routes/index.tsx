import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import RefreshCw from "lucide-react/icons/refresh-cw";
import { useEffect, useState } from "react";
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

export const Route = createFileRoute("/")({
  validateSearch: (search: Record<string, unknown>): { before?: string } => {
    const before = position(search);
    return before === null ? {} : { before };
  },
  // The router hands on what the address held beside the validated value, so the
  // position is taken with the same check everywhere it is read.
  loaderDeps: ({ search }) => ({ before: position(search) }),
  loader: ({ deps }) => getMailList({ data: { page: deps.before } }),
  component: Mail,
  errorComponent: LoadFailed,
});

function Mail() {
  const loaded = Route.useLoaderData();
  const newest = position(Route.useSearch()) === null;
  const router = useRouter();
  // What a background read brought, kept only while the loader's answer is the one it
  // replaced: a navigation or the Refresh button always shows the loader's own answer.
  const [fresh, setFresh] = useState<{ base: typeof loaded; list: typeof loaded } | null>(null);
  const list = fresh?.base === loaded ? fresh.list : loaded;

  // The newest page follows new mail: once a minute while it is on screen, and when
  // the window comes back to the front. A read that fails leaves the rows as they
  // are, and the next turn tries again.
  useEffect(() => {
    if (!newest) return undefined;
    let live = true;
    let turn = 0;
    const refresh = async () => {
      if (document.visibilityState !== "visible") return;
      turn += 1;
      const mine = turn;
      try {
        const next = await getMailList({ data: { page: null } });
        // A read the Worker could not do, or anything that is not the function's own
        // answer (another server's page under this address), counts as a failed read.
        if (
          live &&
          mine === turn &&
          typeof next?.status === "string" &&
          next.status !== "unavailable"
        )
          setFresh({ base: loaded, list: next });
      } catch {
        // Offline, or the sign-in ended: "updated" keeps the time of the last read.
      }
    };
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    const shown = () => void refresh();
    document.addEventListener("visibilitychange", shown);
    return () => {
      // An answer still on its way belongs to a screen that is gone.
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [newest, loaded]);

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
                  <Link to="/" activeOptions={{ exact: true }} className="text-accent">
                    Newest mail
                  </Link>
                </p>
              )}
              <MailList rows={list.rows} now={list.now} timeZone={list.timeZone} />
              {list.older === null ? null : (
                <p className="px-5 py-4 text-sm">
                  <Link
                    to="/"
                    search={{ before: list.older }}
                    activeOptions={{ exact: true }}
                    className="text-accent"
                  >
                    Older mail
                  </Link>
                </p>
              )}
            </>
          ) : list.status === "not_allowed" ? (
            <p className="px-5 py-6 text-sm text-muted">This sign-in may not read mail.</p>
          ) : list.status === "unavailable" ? (
            <p className="px-5 py-6 text-sm text-muted">
              Mail could not be loaded. Refresh to try again.
            </p>
          ) : (
            <p className="px-5 py-6 text-sm text-muted">
              This part of the list is no longer available.{" "}
              <Link to="/" activeOptions={{ exact: true }} className="text-accent">
                Newest mail
              </Link>
            </p>
          )}
        </main>
      </div>
    </Shell>
  );
}
