import { createFileRoute } from "@tanstack/react-router";
import { LoadFailed } from "../load-failed.tsx";
import { Notifications, SettingRow } from "../notifications.tsx";
import { Notice } from "../notice.tsx";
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

const HEADING = "px-4 pt-4 pb-1 text-[13px] leading-4 font-semibold text-muted";

/** The scopes of a sign-in (src/principal.ts) in words, in this order. */
const WORDS: [scope: string, words: string][] = [
  ["mail:read", "read mail"],
  ["sms:read", "read SMS"],
  ["mail:state", "mark mail as done or kept"],
  ["mail:draft", "write drafts"],
  ["mail:send", "send mail"],
  ["mail:routing", "see the routing rules"],
  ["mail:routing:write", "change the routing rules"],
  ["mail:events", "follow new mail"],
  ["mail:import", "import mail"],
];
function allowed(scopes: string[]): string {
  const words = [
    ...WORDS.flatMap(([scope, word]) => (scopes.includes(scope) ? [word] : [])),
    ...scopes.filter((scope) => !WORDS.some(([known]) => known === scope)),
  ].join(", ");
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : "Nothing";
}

function Settings() {
  const { session, push } = Route.useLoaderData();
  return (
    <Shell>
      <div className="mx-auto max-w-2xl lg:mx-0">
        <Bar title="Settings" />
        <main className="pb-7">
          <h2 className={HEADING}>Notifications</h2>
          <Notifications push={push} />
          <h2 className={HEADING}>This sign-in</h2>
          <SettingRow title={session.id} note="Signed in through Cloudflare Access" />
          <SettingRow title="What it may do" note={allowed(session.scopes)} />
        </main>
      </div>
      <Notice />
    </Shell>
  );
}
