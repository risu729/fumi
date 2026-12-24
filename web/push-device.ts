// The notifications of the browser in hand: its subscription, and whether it is to have one.
import { WEB_PUSH_DEVICES, type PushSaveResult } from "../src/web-context.ts";
import { getPushState, pushRegistered, removePushDevice, savePushSubscription } from "./push.ts";

/** A VAPID public key as the bytes `pushManager.subscribe` takes. */
function keyBytes(publicKey: string): Uint8Array<ArrayBuffer> {
  const binary = atob(publicKey.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** Set in a browser that the owner turned off: what allowed it once does not turn it on. */
const OFF = "fumi-push-off";
const isOff = () => localStorage.getItem(OFF) !== null;

const supported = () =>
  "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

const subscription = async () =>
  (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription() ?? null;

/** One tab at a time: another tab's unsubscribe would end the endpoint this one stored. */
const alone = <T>(work: () => Promise<T>): Promise<T> =>
  navigator.locks ? navigator.locks.request("fumi-push-subscription", work) : work();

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

interface UserAgentData {
  brands: { brand: string }[];
  platform: string;
  getHighEntropyValues(hints: string[]): Promise<{ model?: string }>;
}

/** This device in words, for the list on the owner's other devices: "Pixel 8, Chrome". */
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

async function store(made: PushSubscription): Promise<PushSaveResult> {
  const { endpoint, keys } = made.toJSON();
  return savePushSubscription({
    data: {
      subscription: {
        endpoint: endpoint ?? "",
        keys: { p256dh: keys?.["p256dh"] ?? "", auth: keys?.["auth"] ?? "" },
      },
      name: await deviceName(),
    },
  });
}

/** What this browser can do: `device` is the ID its subscription has in the list of devices
 * (src/web-push.ts), null without one. */
export type ThisDevice =
  | { status: "unsupported" | "blocked" }
  | { status: "ready"; device: string | null };

export async function thisDevice(): Promise<ThisDevice> {
  if (!supported()) return { status: "unsupported" };
  if (Notification.permission === "denied") return { status: "blocked" };
  const current = isOff() ? null : await subscription();
  return { status: "ready", device: current && (await idOf(current.endpoint)) };
}

async function idOf(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Asks for the permission, and subscribes this browser. */
export async function turnOn(
  publicKey: string,
): Promise<PushSaveResult | { saved: false; reason: "blocked" | "not_granted" }> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted")
    return { saved: false, reason: permission === "denied" ? "blocked" : "not_granted" };
  return alone(async () => {
    const result = await store(await subscribe(publicKey));
    if (result.saved) localStorage.removeItem(OFF);
    return result;
  });
}

/** Ends this browser's notifications: false when fumi could not be told, and sends on. */
export const turnOff = () =>
  alone(async () => {
    const current = await subscription();
    if (current && !(await removePushDevice({ data: { device: await idOf(current.endpoint) } })))
      return false;
    localStorage.setItem(OFF, "1");
    // Its row is gone, so this only tidies up.
    await current?.unsubscribe().catch(() => false);
    return true;
  });

/**
 * Run once when the app opens: a browser that allowed notifications but whose
 * subscription fumi no longer stores (the push service answered 404 or 410 and the row
 * was deleted, or the browser dropped it) subscribes again, so pushes do not stop
 * silently. Chrome does not fire `pushsubscriptionchange`, so the page does it. One that
 * the owner turned off, here or on another device, stays off. Errors are left: the
 * settings screen still offers the switch.
 */
export async function keepSubscribed(): Promise<void> {
  if (!supported() || Notification.permission !== "granted" || isOff()) return;
  await alone(async () => {
    const registration = await navigator.serviceWorker.ready;
    const current = await registration.pushManager.getSubscription();
    const known = current ? await pushRegistered({ data: current.endpoint }) : "missing";
    if (known === "removed") {
      localStorage.setItem(OFF, "1");
      await current?.unsubscribe();
      return;
    }
    if (current && known === "unnamed") await store(current);
    if (known !== "missing") return;
    const state = await getPushState();
    // Full: subscribing again would be refused on every open.
    if (state.status !== "ready" || state.devices.length >= WEB_PUSH_DEVICES) return;
    // A subscription the push service refused is dead: a new one gets a new endpoint.
    await current?.unsubscribe();
    await store(await subscribe(state.publicKey));
  });
}
