// The notifications of the browser in hand, as web/push-switch.ts decides them.
import { getPushState, pushRegistered, removePushDevice, savePushSubscription } from "./push.ts";
import { type Subscribed, pushSwitch } from "./push-switch.ts";

/** A VAPID public key as the bytes `pushManager.subscribe` takes. */
function keyBytes(publicKey: string): Uint8Array<ArrayBuffer> {
  const binary = atob(publicKey.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function subscribed(made: PushSubscription): Subscribed {
  const { endpoint, keys } = made.toJSON();
  return {
    endpoint: endpoint ?? "",
    keys: { p256dh: keys?.["p256dh"] ?? "", auth: keys?.["auth"] ?? "" },
    unsubscribe: () => made.unsubscribe(),
  };
}

async function current(): Promise<Subscribed | null> {
  const registration = await navigator.serviceWorker.getRegistration();
  const made = await registration?.pushManager.getSubscription();
  return made ? subscribed(made) : null;
}

async function subscribe(publicKey: string): Promise<Subscribed> {
  // Registering again is a no-op when the worker is there, and rejects when it cannot be
  // installed; `ready` alone would then wait forever.
  await navigator.serviceWorker.register("/sw.js");
  const { pushManager } = await navigator.serviceWorker.ready;
  const options = { userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) };
  try {
    return subscribed(await pushManager.subscribe(options));
  } catch (error) {
    // A subscription made with an earlier server key must go before a new one can exist.
    if (!(error instanceof DOMException) || error.name !== "InvalidStateError") throw error;
    await (await pushManager.getSubscription())?.unsubscribe();
    return subscribed(await pushManager.subscribe(options));
  }
}

interface UserAgentData {
  brands: { brand: string }[];
  platform: string;
  getHighEntropyValues(hints: string[]): Promise<{ model?: string }>;
}

/** This device in words: "Pixel 8, Chrome". */
export async function deviceName(): Promise<string> {
  // Chromium's own, which is all that can subscribe.
  const { userAgentData: data } = navigator as Navigator & { userAgentData?: UserAgentData };
  if (!data) return "A browser";
  const { model } = await data.getHighEntropyValues(["model"]).catch(() => ({ model: "" }));
  // Beside its own name a browser gives Chromium's and one that is made up.
  const brand = data.brands.find(
    ({ brand: one }) => one !== "Chromium" && !/not.*brand/i.test(one),
  )?.brand;
  return `${model || data.platform || "A device"}, ${brand?.replace(/^Google /, "") ?? "Chromium"}`;
}

const OFF = "fumi-push-off";

const { thisDevice, turnOn, turnOff, keep } = pushSwitch(
  {
    supported: () =>
      "serviceWorker" in navigator && "PushManager" in window && "Notification" in window,
    permission: () => Notification.permission,
    ask: () => Notification.requestPermission(),
    current,
    subscribe,
    isOff: () => localStorage.getItem(OFF) !== null,
    setOff: (off) => (off ? localStorage.setItem(OFF, "1") : localStorage.removeItem(OFF)),
    alone: (work) =>
      navigator.locks ? navigator.locks.request("fumi-push-subscription", work) : work(),
    name: deviceName,
  },
  {
    state: getPushState,
    save: (subscription, name = "") => savePushSubscription({ data: { subscription, name } }),
    registered: (endpoint) => pushRegistered({ data: { endpoint } }),
    remove: (device) => removePushDevice({ data: { device } }),
  },
);
export { thisDevice, turnOff, turnOn };

const listeners = new Set<() => void>();
/** Calls back when this browser was subscribed again, or put off, as the app opened. */
export function onPushChange(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Run once when the app opens. Errors are left: the settings still offer the switch. */
export async function keepSubscribed(): Promise<void> {
  if (await keep()) for (const listener of listeners) listener();
}
