import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { PUSH_DEVICE_LIMITS } from "../src/push/push-types.ts";
import { webPush } from "../src/push/web-push.ts";
import { type PushBrowser, pushSwitch } from "../web/push-switch.ts";
import { pushDevice, vapidPair } from "./push-device.ts";

const owner: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };
let fumi: ReturnType<typeof webPush>;

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
  fumi = webPush(
    {
      MAIL_CATALOG: env.MAIL_CATALOG,
      API_ORIGIN: "https://mail.example.invalid",
      WEB_PUSH_VAPID: JSON.stringify(await vapidPair()),
    },
    owner,
    "Asia/Tokyo",
  );
});
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    ["web_push_subscriptions", "web_push_removed"].map((table) =>
      env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`),
    ),
  );
});
afterEach(() => vi.restoreAllMocks());

/** A browser as its tabs see it: one subscription, one storage and one lock for all. */
function aBrowser(name = "Synthetic, Chrome") {
  let made: { endpoint: string; keys: { p256dh: string; auth: string } } | null = null;
  let permission: "default" | "granted" = "default";
  let off = false;
  let last: Promise<unknown> = Promise.resolve();
  const withEnd = (subscription: NonNullable<typeof made>) => ({
    ...subscription,
    unsubscribe: async () => {
      if (made?.endpoint === subscription.endpoint) made = null;
    },
  });
  const browser: PushBrowser = {
    supported: () => true,
    permission: () => permission,
    ask: async () => (permission = "granted"),
    current: async () => made && withEnd(made),
    // As Chrome does: the one it has, also when the push service refuses it.
    subscribe: async () => withEnd((made ??= (await pushDevice(crypto.randomUUID())).subscription)),
    isOff: () => off,
    setOff: (now) => {
      off = now;
    },
    alone: (work) => {
      const mine = last.then(work);
      last = mine.catch(() => {});
      return mine;
    },
    name: async () => name,
  };
  return {
    browser,
    endpoint: () => made?.endpoint,
    isOff: () => off,
    lose: () => {
      made = null;
    },
  };
}
const rows = async () =>
  (
    await env.MAIL_CATALOG.prepare("SELECT endpoint, name FROM web_push_subscriptions").all<{
      endpoint: string;
      name: string | null;
    }>()
  ).results;
const forget = () => env.MAIL_CATALOG.prepare("DELETE FROM web_push_subscriptions").run();
const listed = async () => {
  const state = await fumi.state();
  return state.status === "ready" ? state.devices.map(({ id }) => id) : [];
};

describe("the notifications of a browser", () => {
  it("are on after the switch, and leave nothing behind when it is off", async () => {
    const one = aBrowser();
    const { keep, thisDevice, turnOn, turnOff } = pushSwitch(one.browser, fumi);
    expect(await keep()).toBe(false);
    expect(await turnOn("key")).toEqual({ saved: true });
    expect(await rows()).toEqual([{ endpoint: one.endpoint(), name: "Synthetic, Chrome" }]);
    expect(await thisDevice()).toEqual({ status: "ready", device: (await listed())[0] });
    expect(await keep()).toBe(false);

    expect(await turnOff()).toBe(true);
    expect([await rows(), one.endpoint()]).toEqual([[], undefined]);
    // The permission is still there, and the next visit does not take it as a yes.
    expect(await keep()).toBe(false);
    expect(await rows()).toEqual([]);
    expect(await turnOn("key")).toEqual({ saved: true });
    expect([await rows(), one.isOff()]).toEqual([[expect.anything()], false]);
  });

  it("come back with a new subscription when the push service gave up the old one", async () => {
    const one = aBrowser();
    const { keep, turnOn } = pushSwitch(one.browser, fumi);
    await turnOn("key");
    const dead = one.endpoint();
    // By the switch, and as the app opens.
    for (const again of [() => turnOn("key"), keep]) {
      // oxlint-disable-next-line no-await-in-loop -- One after the other.
      await forget();
      const before = one.endpoint();
      // oxlint-disable-next-line no-await-in-loop -- See above.
      expect(await again()).toBeTruthy();
      expect(one.endpoint()).not.toBe(before);
      // oxlint-disable-next-line no-await-in-loop -- See above.
      expect((await rows()).map(({ endpoint }) => endpoint)).toEqual([one.endpoint()]);
    }
    expect(one.endpoint()).not.toBe(dead);
    // The browser dropped it.
    one.lose();
    await forget();
    expect(await keep()).toBe(true);
    expect((await rows()).map(({ endpoint }) => endpoint)).toEqual([one.endpoint()]);
  });

  it("stay off in a browser that was removed on another device", async () => {
    const one = aBrowser();
    const { keep, thisDevice, turnOn } = pushSwitch(one.browser, fumi);
    await turnOn("key");
    const [id] = await listed();
    // Also when the push service's answer had just deleted its row.
    await forget();
    expect(await fumi.remove(id!)).toBe("gone");
    expect(await keep()).toBe(true);
    expect(await thisDevice()).toEqual({ status: "ready", device: null });
    expect(await keep()).toBe(false);
    expect(await rows()).toEqual([]);
    expect(await turnOn("key")).toEqual({ saved: true });
    expect(await rows()).toHaveLength(1);
  });

  it("are not subscribed again by a tab that opened while another turned them off", async () => {
    const one = aBrowser();
    const { keep, turnOn, turnOff } = pushSwitch(one.browser, fumi);
    await turnOn("key");
    expect(await Promise.all([turnOff(), keep()])).toEqual([true, false]);
    expect([await rows(), one.isOff()]).toEqual([[], true]);
  });

  it("are put right at the next visit when an answer was lost", async () => {
    const one = aBrowser();
    const { turnOn, turnOff } = pushSwitch(one.browser, fumi);
    await turnOn("key");
    await turnOff();
    const lost = (stored: boolean) =>
      pushSwitch(one.browser, {
        ...fumi,
        save: async (...input) => {
          if (stored) await fumi.save(...input);
          throw new Error("Synthetic network error");
        },
      });
    const { keep, thisDevice } = pushSwitch(one.browser, fumi);
    await expect(lost(true).turnOn("key")).rejects.toThrow("Synthetic");
    // Stored after all, and the switch says so.
    expect(await thisDevice()).toEqual({ status: "ready", device: (await listed())[0] });
    await turnOff();
    await expect(lost(false).turnOn("key")).rejects.toThrow("Synthetic");
    expect(await rows()).toEqual([]);
    expect(await keep()).toBe(true);
    expect(await rows()).toHaveLength(1);
    // Turning off that fumi was not told of is not off.
    const deaf = pushSwitch(one.browser, { ...fumi, remove: async () => "failed" });
    expect(await deaf.turnOff()).toBe(false);
    expect([await rows(), one.isOff()]).toEqual([[expect.anything()], false]);
  });

  it("come back once there is room, also when the switch was refused before", async () => {
    const one = aBrowser();
    const { keep, turnOn } = pushSwitch(one.browser, fumi);
    await turnOn("key");
    await forget();
    const others = Array.from({ length: PUSH_DEVICE_LIMITS.devices }, () =>
      pushSwitch(aBrowser().browser, fumi),
    );
    // oxlint-disable-next-line no-await-in-loop -- One after another, as devices are.
    for (const other of others) await other.turnOn("key");
    expect(await turnOn("key")).toEqual({ saved: false, reason: "too_many_devices" });
    expect(await keep()).toBe(false);
    await others[0]!.turnOff();
    expect(await keep()).toBe(true);
    expect((await rows()).map(({ endpoint }) => endpoint)).toContain(one.endpoint());
  });

  it("get their name in the list of devices when they had none", async () => {
    const one = aBrowser("Pixel 8, Chrome");
    const { keep, turnOn } = pushSwitch(one.browser, fumi);
    await turnOn("key");
    await env.MAIL_CATALOG.prepare("UPDATE web_push_subscriptions SET name = NULL").run();
    expect(await keep()).toBe(true);
    expect(await rows()).toEqual([{ endpoint: one.endpoint(), name: "Pixel 8, Chrome" }]);
  });
});
