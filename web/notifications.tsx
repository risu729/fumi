import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { WEB_PUSH_DEVICES, type PushState } from "../src/web-context.ts";
import { getPushState, pushRegistered, savePushSubscription, sendTestPush } from "./push.ts";

/** A VAPID public key as the bytes `pushManager.subscribe` takes. */
function keyBytes(publicKey: string): Uint8Array<ArrayBuffer> {
  const binary = atob(publicKey.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function subscribe(publicKey: string): Promise<PushSubscription> {
  // Registering again is a no-op when the worker is there, and rejects when it cannot be
  // installed; `ready` alone would then wait forever.
  await navigator.serviceWorker.register("/sw.js");
  const registration = await navigator.serviceWorker.ready;
  const options = { userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) };
  try {
    return await registration.pushManager.subscribe(options);
  } catch (error) {
    // A subscription made with an earlier server key must go before a new one can exist.
    if (!(error instanceof DOMException) || error.name !== "InvalidStateError") throw error;
    await (await registration.pushManager.getSubscription())?.unsubscribe();
    return registration.pushManager.subscribe(options);
  }
}

async function store(subscription: PushSubscription) {
  const { endpoint, keys } = subscription.toJSON();
  return savePushSubscription({
    data: {
      endpoint: endpoint ?? "",
      keys: { p256dh: keys?.["p256dh"] ?? "", auth: keys?.["auth"] ?? "" },
    },
  });
}

/**
 * Run once when the app opens: a browser that allowed notifications but whose
 * subscription fumi no longer stores (the push service answered 404 or 410 and the row
 * was deleted, or the browser dropped it) subscribes again, so pushes do not stop
 * silently. Chrome does not fire `pushsubscriptionchange`, so the page does it. Errors
 * are left: the settings page still offers the button.
 */
export async function keepSubscribed(): Promise<void> {
  if (
    !("serviceWorker" in navigator) ||
    !("PushManager" in window) ||
    !("Notification" in window) ||
    Notification.permission !== "granted"
  )
    return;
  const repair = async () => {
    const registration = await navigator.serviceWorker.ready;
    const current = await registration.pushManager.getSubscription();
    if (current && (await pushRegistered({ data: current.endpoint })) !== "missing") return;
    const state = await getPushState();
    // Full: subscribing again would be refused on every open.
    if (state.status !== "ready" || state.devices >= WEB_PUSH_DEVICES) return;
    // A subscription the push service refused is dead: a new one gets a new endpoint.
    await current?.unsubscribe();
    await store(await subscribe(state.publicKey));
  };
  // One tab at a time: another tab's unsubscribe would end the endpoint this one stored.
  await (navigator.locks ? navigator.locks.request("fumi-push-subscription", repair) : repair());
}

const unavailable = {
  not_configured: "Notifications are not set up on the server.",
  not_allowed: "This sign-in may not use notifications.",
  unavailable: "Notifications could not be loaded. Refresh to try again.",
} as const;

const refusals = {
  not_configured: unavailable.not_configured,
  not_allowed: unavailable.not_allowed,
  invalid_subscription: "This browser's push service is not supported.",
  too_many_devices: "Too many devices are registered.",
} as const;

export function Notifications({ push }: { push: PushState }) {
  const router = useRouter();
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  if (push.status !== "ready")
    return <p className="text-sm text-muted">{unavailable[push.status]}</p>;
  // The count is the loader's, so "Refresh" and another device's change reach it.
  const { publicKey, devices } = push;

  const run = async (action: () => Promise<string>) => {
    setBusy(true);
    setStatus("");
    try {
      setStatus(await action());
      // Reads the device count again; the route shows its own message if that fails.
      await router.invalidate();
    } catch {
      setStatus("Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const allow = () =>
    run(async () => {
      if (!("serviceWorker" in navigator) || !("PushManager" in window))
        return "This browser cannot receive notifications.";
      const permission = await Notification.requestPermission();
      if (permission === "denied")
        return "Notifications are blocked for this site in the browser's settings.";
      if (permission !== "granted") return "Notifications were not allowed.";
      const result = await store(await subscribe(publicKey));
      return result.saved ? "This device will receive notifications." : refusals[result.reason];
    });

  const test = () =>
    run(async () => {
      const result = await sendTestPush();
      return `Sent to ${result.accepted} of ${result.devices} devices.`;
    });

  const button =
    "rounded border border-line px-3 py-2 text-sm hover:bg-hover disabled:text-muted disabled:hover:bg-transparent";
  return (
    <div>
      <p className="text-sm">
        {devices === 1 ? "1 device registered." : `${devices} devices registered.`}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={button} disabled={busy} onClick={() => void allow()}>
          Allow notifications on this device
        </button>
        <button
          type="button"
          className={button}
          disabled={busy || devices === 0}
          onClick={() => void test()}
        >
          Send a test notification
        </button>
      </div>
      <output className="mt-2 block min-h-5 text-sm text-muted">{status}</output>
    </div>
  );
}
