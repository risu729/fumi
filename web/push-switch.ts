// When a browser is subscribed to notifications, and when it stays off. What it asks of the
// browser and of fumi is handed in, so that test/push-switch.test.ts can try every order.
import {
  PUSH_DEVICE_LIMITS,
  type PushSaveResult,
  type PushSubscriptionInput,
  type WebPush,
} from "../src/push/push-types.ts";

export interface Subscribed extends PushSubscriptionInput {
  unsubscribe(): Promise<unknown>;
}

export interface PushBrowser {
  supported(): boolean;
  permission(): "default" | "granted" | "denied";
  ask(): Promise<"default" | "granted" | "denied">;
  current(): Promise<Subscribed | null>;
  /** The subscription there is already, when there is one. */
  subscribe(publicKey: string): Promise<Subscribed>;
  /** Whether the owner turned it off: what allowed it once does not turn it on again. */
  isOff(): boolean;
  setOff(off: boolean): void;
  /** One tab at a time: another tab's unsubscribe would end what this one stored. */
  alone<T>(work: () => Promise<T>): Promise<T>;
  /** The device in words, for the owner's other devices. */
  name(): Promise<string>;
}

/** What this browser can do: `device` is the ID its subscription has in the list of devices
 * (src/push/web-push.ts), null without one. */
export type ThisDevice =
  | { status: "unsupported" | "blocked" }
  | { status: "ready"; device: string | null };

async function idOf({ endpoint }: PushSubscriptionInput): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function pushSwitch(
  browser: PushBrowser,
  fumi: Pick<WebPush, "state" | "save" | "registered" | "remove">,
) {
  const store = async ({ endpoint, keys }: Subscribed) =>
    fumi.save({ endpoint, keys }, await browser.name());

  return {
    async thisDevice(): Promise<ThisDevice> {
      if (!browser.supported()) return { status: "unsupported" };
      if (browser.permission() === "denied") return { status: "blocked" };
      const current = browser.isOff() ? null : await browser.current();
      return { status: "ready", device: current && (await idOf(current)) };
    },

    /** Asks for the permission, and subscribes this browser. */
    async turnOn(
      publicKey: string,
    ): Promise<PushSaveResult | { saved: false; reason: "blocked" | "not_granted" }> {
      const permission = await browser.ask();
      if (permission !== "granted")
        return { saved: false, reason: permission === "denied" ? "blocked" : "not_granted" };
      return browser.alone(async () => {
        const current = await browser.current();
        const known = current && (await fumi.registered(current.endpoint));
        // The push service refused it, or it was given up: subscribing alone would give the
        // same one again, which gets nothing.
        if (known === "missing" || known === "removed") await current?.unsubscribe();
        const made = await browser.subscribe(publicKey);
        // Before it is stored: when that answer is lost, the next visit puts right what is
        // missing, which it does not in a browser that is off.
        const wasOff = browser.isOff();
        browser.setOff(false);
        const result = await store(made);
        // Refused, a browser that was not off still comes back when there is room.
        if (!result.saved) browser.setOff(wasOff);
        return result;
      });
    },

    /** Ends this browser's notifications: false when fumi could not be told, and sends on. */
    turnOff: () =>
      browser.alone(async () => {
        const current = await browser.current();
        if (current && (await fumi.remove(await idOf(current))) === "failed") return false;
        browser.setOff(true);
        // Its row is gone, so this only tidies up.
        await current?.unsubscribe().catch(() => {});
        return true;
      }),

    /**
     * Run once when the app opens: a browser that allowed notifications but whose
     * subscription fumi no longer stores (the push service answered 404 or 410 and the row
     * was deleted, or the browser dropped it) subscribes again, so pushes do not stop
     * silently. Chrome does not fire `pushsubscriptionchange`, so the page does it. One that
     * the owner turned off, here or on another device, stays off. Whether it changed
     * anything.
     */
    keep: (): Promise<boolean> =>
      browser.alone(async () => {
        // Asked here and not before: another tab may just have turned it off.
        if (!browser.supported() || browser.permission() !== "granted" || browser.isOff())
          return false;
        const current = await browser.current();
        const known = current ? await fumi.registered(current.endpoint) : "missing";
        if (known === "removed") {
          browser.setOff(true);
          await current?.unsubscribe();
          return true;
        }
        if (current && known === "unnamed") return (await store(current)).saved;
        if (known !== "missing") return false;
        const state = await fumi.state();
        // Full: subscribing again would be refused on every open.
        if (state.status !== "ready" || state.devices.length >= PUSH_DEVICE_LIMITS.devices)
          return false;
        // A subscription the push service refused is dead: a new one gets a new endpoint.
        await current?.unsubscribe();
        return (await store(await browser.subscribe(state.publicKey))).saved;
      }),
  };
}
