import { createFileRoute } from "@tanstack/react-router";
import { LoadFailed } from "../load-failed.tsx";
import { Notifications } from "../notifications.tsx";
import { useWaitingScreen } from "../places.ts";
import { getPushState } from "../push.ts";
import { getSession } from "../session.ts";
import { Bar, Shell } from "../shell.tsx";
import { PENDING, WaitingText } from "../waiting.tsx";

export const Route = createFileRoute("/settings")({
  loader: async () => {
    const [session, push] = await Promise.all([getSession(), getPushState()]);
    return { session, push };
  },
  component: Settings,
  pendingComponent: SettingsWaiting,
  ...PENDING,
  errorComponent: LoadFailed,
});

function SettingsWaiting() {
  useWaitingScreen();
  return (
    <Shell>
      <div className="mx-auto max-w-3xl lg:mx-0">
        <Bar title="Settings" />
        <main className="relative">
          <output className="sr-only">Loading the settings</output>
          <WaitingText />
        </main>
      </div>
    </Shell>
  );
}

function Settings() {
  const { session, push } = Route.useLoaderData();
  return (
    <Shell>
      <div className="mx-auto max-w-3xl lg:mx-0">
        <Bar title="Settings" />
        <main className="px-4 py-4">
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
