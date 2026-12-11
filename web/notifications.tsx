import { useState } from "react";
import { savePushSubscription, sendTestPush } from "./push.ts";

/** A VAPID public key as the bytes `pushManager.subscribe` takes. */
function keyBytes(publicKey: string): Uint8Array<ArrayBuffer> {
  const binary = atob(publicKey.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function subscribe(publicKey: string): Promise<PushSubscription> {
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

const refusals = {
  not_configured: "Notifications are not set up on the server.",
  invalid_subscription: "This browser's push service is not supported.",
  too_many_devices: "Too many devices are registered.",
} as const;

export function Notifications(props: { publicKey: string | null; devices: number }) {
  const { publicKey } = props;
  const [devices, setDevices] = useState(props.devices);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  if (publicKey === null)
    return <p className="text-sm text-muted">Notifications are not set up on the server.</p>;

  const run = async (action: () => Promise<string>) => {
    setBusy(true);
    setStatus("");
    try {
      setStatus(await action());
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
      if ((await Notification.requestPermission()) !== "granted")
        return "Notifications are blocked for this site in the browser's settings.";
      const { endpoint, keys } = (await subscribe(publicKey)).toJSON();
      const result = await savePushSubscription({
        data: {
          endpoint: endpoint ?? "",
          keys: { p256dh: keys?.["p256dh"] ?? "", auth: keys?.["auth"] ?? "" },
        },
      });
      if (!result.saved) return refusals[result.reason];
      setDevices(result.devices);
      return "This device will receive notifications.";
    });

  const test = () =>
    run(async () => {
      const result = await sendTestPush();
      setDevices(result.devices);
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
