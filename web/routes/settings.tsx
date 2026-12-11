import { createFileRoute } from "@tanstack/react-router";
import { LoadFailed } from "../load-failed.tsx";
import { Notifications } from "../notifications.tsx";
import { getPushState } from "../push.ts";
import { getSession } from "../session.ts";
import { Shell } from "../shell.tsx";

export const Route = createFileRoute("/settings")({
  loader: async () => {
    const [session, push] = await Promise.all([getSession(), getPushState()]);
    return { session, push };
  },
  component: Settings,
  errorComponent: LoadFailed,
});

function Settings() {
  const { session, push } = Route.useLoaderData();
  return (
    <Shell>
      <div className="mx-auto max-w-3xl">
        <header className="border-b border-line px-5 py-3">
          <h1 className="text-xl font-semibold">Settings</h1>
        </header>
        <main className="px-5 py-6">
          <p className="text-sm text-muted">Signed in as</p>
          <p className="font-medium break-all">{session.id}</p>
          <p className="mt-4 text-sm text-muted">Allowed</p>
          <ul className="text-sm">
            {session.scopes.map((scope) => (
              <li key={scope}>{scope}</li>
            ))}
          </ul>
          <h2 className="mt-6 text-sm text-muted">Notifications</h2>
          <Notifications push={push} />
        </main>
      </div>
    </Shell>
  );
}
