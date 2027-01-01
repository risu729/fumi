import { useRouter } from "@tanstack/react-router";
import Trash2 from "lucide-react/icons/trash-2";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { PushDevice, PushState } from "../src/push/push-types.ts";
import { say } from "./notice.tsx";
import { useOwnZone } from "./own-zone.ts";
import { deviceName, onPushChange, thisDevice, turnOff, turnOn } from "./push-device.ts";
import type { ThisDevice } from "./push-switch.ts";
import { removePushDevice, sendTestPush } from "./push.ts";
import { ICON_BUTTON } from "./shell.tsx";
import { receivedTime } from "./time.ts";

const unavailable = {
  not_configured: "Notifications are not set up on the server.",
  not_allowed: "This sign-in may not use notifications.",
  unavailable: "Notifications could not be loaded. Reload to try again.",
} as const;

const refusals = {
  not_configured: unavailable.not_configured,
  not_allowed: unavailable.not_allowed,
  invalid_subscription: "This browser's push service is not supported.",
  too_many_devices: "Ten devices are registered already. Remove one first.",
  blocked: "Notifications are blocked for fumi in this browser's site settings.",
  not_granted: "The browser was not allowed to show notifications.",
} as const;

const tell = (text: string) => say({ text, undo: null });

/** One setting: what it is, and what can be done with it at its end. */
export function SettingRow(props: { title: string; note?: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-15 items-center gap-3 px-4 py-2">
      <div className="min-w-0 flex-1">
        <p className="text-[15px] leading-5 font-semibold wrap-anywhere">{props.title}</p>
        {props.note ? <p className="text-[13px] leading-[18px] text-muted">{props.note}</p> : null}
      </div>
      {props.children}
    </div>
  );
}

const BUTTON =
  "h-11 shrink-0 rounded-xl border border-line px-3.5 text-sm font-semibold hover:bg-hover aria-disabled:opacity-50 lg:h-10";

export function Notifications({ push }: { push: PushState }) {
  if (push.status !== "ready")
    return <p className="px-4 py-2 text-sm text-muted">{unavailable[push.status]}</p>;
  return <Devices {...push} />;
}

/** What the browser in hand says of itself. */
async function look(): Promise<{ is: ThisDevice; name: string }> {
  const [is, name] = await Promise.all([thisDevice(), deviceName()]);
  return { is, name };
}

function Devices({ publicKey, devices, now, timeZone }: Extract<PushState, { status: "ready" }>) {
  const router = useRouter();
  /** Null until the browser has said, which the Worker cannot know. */
  const [here, setHere] = useState<Awaited<ReturnType<typeof look>> | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const ask = async () => setHere(await look());
    ask().catch(() => {});
    // The app may have subscribed this browser again as it opened, after the list was read.
    return onPushChange(() => {
      ask().catch(() => {});
      void router.invalidate();
    });
  }, [router]);
  const toggle = useRef<HTMLButtonElement>(null);
  const mine = here?.is.status === "ready" ? here.is.device : null;
  const on = devices.some(({ id }) => id === mine);

  const run = async (action: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    const answer = await action().catch(() => "fumi could not be reached. Try again.");
    tell(answer);
    const [after] = await Promise.all([look().catch(() => null), router.invalidate()]);
    if (after) setHere(after);
    setBusy(false);
  };
  const flip = async () => {
    if (here?.is.status !== "ready") return;
    await run(async () => {
      if (on)
        return (await turnOff())
          ? "This device gets no notifications any more"
          : "It could not be turned off. Try again.";
      const result = await turnOn(publicKey);
      return result.saved ? "This device gets notifications" : refusals[result.reason];
    });
  };

  const order = devices.toSorted((a, b) => Number(b.id === mine) - Number(a.id === mine));
  return (
    <>
      <SettingRow
        title="Notify this device"
        note={
          here?.is.status === "unsupported"
            ? "This browser cannot get notifications."
            : here?.is.status === "blocked"
              ? refusals.blocked
              : "Codes, sign-in links, mail that a rule pushes, and mail you sent that was not delivered"
        }
      >
        <button
          ref={toggle}
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Notify this device"
          aria-disabled={busy || here?.is.status !== "ready"}
          onClick={() => void flip()}
          className="flex h-11 w-13 shrink-0 items-center rounded-full aria-disabled:opacity-50"
        >
          <span
            aria-hidden="true"
            className={`flex h-[30px] w-full rounded-full p-[3px] ${on ? "justify-end bg-text" : "bg-muted"}`}
          >
            <span className="size-6 rounded-full bg-surface" />
          </span>
        </button>
      </SettingRow>
      <ul>
        {order.map((device) => (
          <li key={device.id}>
            <Device
              device={device}
              name={device.name ?? (device.id === mine ? here!.name : "A browser")}
              own={device.id === mine}
              onRemoved={() => toggle.current?.focus()}
              {...{ now, timeZone, busy, run }}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

/** The keyboard goes on with the question that took the button's place. */
const focus = (element: HTMLElement | null) => element?.focus();

function Device(props: {
  device: PushDevice;
  name: string;
  /** It is the one in hand, which the switch above turns off. */
  own: boolean;
  now: number;
  timeZone: string;
  busy: boolean;
  run: (action: () => Promise<string>) => Promise<void>;
  /** The keyboard cannot stay on a row that is gone. */
  onRemoved: () => void;
}) {
  const { device, name, own, busy, run } = props;
  /** `kept`: asked, and answered with no. */
  const [asking, setAsking] = useState<"asked" | "kept" | null>(null);
  const timeZone = useOwnZone(props.timeZone);
  const since = receivedTime(device.registeredAt, props.now, timeZone)?.short;
  const test = () =>
    run(async () => {
      const answer = await sendTestPush({ data: { device: device.id } });
      if (answer === "gone") props.onRemoved();
      return answer === "sent"
        ? `A test is on its way to ${name}`
        : answer === "gone"
          ? `${name} takes no notifications any more, and was removed`
          : "The push service did not take it. Try again later.";
    });
  const remove = () =>
    run(async () => {
      const answer = await removePushDevice({ data: { device: device.id } });
      if (answer === "failed") return "It could not be removed. Try again.";
      props.onRemoved();
      return answer === "removed"
        ? `Removed ${name}`
        : `${name} was not registered any more. If it is still in the list, it registered again.`;
    });
  if (asking === "asked")
    return (
      <SettingRow title={name} note="It gets no notifications until you turn them on there again.">
        <button ref={focus} type="button" onClick={() => setAsking("kept")} className={BUTTON}>
          Keep
        </button>
        <button type="button" aria-disabled={busy} onClick={() => void remove()} className={BUTTON}>
          Remove
        </button>
      </SettingRow>
    );
  return (
    <SettingRow title={name} note={own ? "This device" : `Last registered ${since}`}>
      <button
        type="button"
        aria-disabled={busy}
        onClick={() => void test()}
        aria-label={`Send a test to ${name}`}
        className={BUTTON}
      >
        Send a test
      </button>
      {own ? null : (
        <button
          type="button"
          onClick={() => setAsking("asked")}
          {...(asking === "kept" ? { ref: focus } : {})}
          aria-label={`Remove ${name}`}
          title="Remove"
          className={ICON_BUTTON}
        >
          <Trash2 aria-hidden="true" size={19} strokeWidth={1.8} />
        </button>
      )}
    </SettingRow>
  );
}
