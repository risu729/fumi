import { createFileRoute, useRouter } from "@tanstack/react-router";
import { Notifications } from "../notifications.tsx";
import { getPushState } from "../push.ts";
import { getSession } from "../session.ts";

export const Route = createFileRoute("/")({
  loader: async () => {
    const [session, push] = await Promise.all([getSession(), getPushState()]);
    return { session, push };
  },
  component: Home,
});

function Home() {
  const { session, push } = Route.useLoaderData();
  const router = useRouter();
  return (
    <div className="mx-auto max-w-3xl">
      <header className="flex items-center justify-between border-b border-line px-4 py-3">
        <h1 className="text-base font-semibold">fumi</h1>
        <button
          type="button"
          className="rounded px-2 py-1 text-sm text-accent hover:bg-hover"
          onClick={() => void router.invalidate()}
        >
          Refresh
        </button>
      </header>
      <main className="px-4 py-6">
        <p className="text-sm text-muted">Signed in as</p>
        <p className="font-medium break-all">{session.id}</p>
        <p className="mt-4 text-sm text-muted">Allowed</p>
        <ul className="text-sm">
          {session.scopes.map((scope) => (
            <li key={scope}>{scope}</li>
          ))}
        </ul>
        <h2 className="mt-6 text-sm text-muted">Notifications</h2>
        <Notifications publicKey={push.publicKey} devices={push.devices} />
        <p className="mt-6 text-sm text-muted">The mail list comes with a later change.</p>
      </main>
    </div>
  );
}
