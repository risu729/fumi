import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { importJWK, jwtVerify } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { sha256Hex } from "../src/shared/sha256.ts";
import { base64url, bytes, openPush, pushDevice, vapidPair } from "./push-device.ts";
import {
  pushDevices,
  pushToDevices,
  WEB_PUSH_LIMITS,
  webPush,
  type WebPushEnvironment,
} from "../src/push/web-push.ts";

const origin = "https://mail.example.invalid";
const owner: MailPrincipal = {
  id: "user:synthetic-push",
  scopes: ["mail:read"],
  fromAddresses: [],
};
const other: MailPrincipal = {
  id: "user:synthetic-other",
  scopes: ["mail:read"],
  fromAddresses: [],
};

const web = (environment: WebPushEnvironment, principal: MailPrincipal, now?: () => number) =>
  webPush(environment, principal, "Asia/Tokyo", now);
/** The device in the list of `principal` with this endpoint. */
const idOf = async ({ endpoint }: { endpoint: string }) =>
  sha256Hex(new TextEncoder().encode(endpoint));
const TEST = { title: "fumi", body: "Test notification", path: "/" };
const pushAll = async (principal: MailPrincipal) =>
  pushToDevices(configured, principal, await pushDevices(configured, principal), TEST, 300);

const byStatus = (a: { status?: number }, b: { status?: number }) =>
  (a.status ?? Infinity) - (b.status ?? Infinity);

let vapid: { publicKey: string; privateKey: string };
let configured: WebPushEnvironment;
const unconfigured: WebPushEnvironment = { MAIL_CATALOG: env.MAIL_CATALOG, API_ORIGIN: origin };

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
  vapid = await vapidPair();
  configured = { ...unconfigured, WEB_PUSH_VAPID: JSON.stringify(vapid) };
});
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    ["web_push_subscriptions", "web_push_removed"].map((table) =>
      env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`),
    ),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("web push", () => {
  it("reports that it is not set up without the keys, and reads no table", async () => {
    const broken = {
      API_ORIGIN: origin,
      MAIL_CATALOG: {
        prepare() {
          throw new Error("D1 must not be read");
        },
      },
    } as unknown as WebPushEnvironment;
    expect(await web(broken, owner).state()).toEqual({ status: "not_configured" });
    expect(await web(broken, owner).sendTest("x")).toBe("refused");
    expect(await web(broken, owner).save((await pushDevice("a")).subscription)).toEqual({
      saved: false,
      reason: "not_configured",
    });
    // A secret that is not a key pair reads the same, and the page still renders.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const malformed = await Promise.all(
      ["{", "{}", JSON.stringify({ ...vapid, privateKey: "short" })].map(async (value) =>
        web({ ...broken, WEB_PUSH_VAPID: value }, owner).state(),
      ),
    );
    expect(malformed).toEqual(Array.from({ length: 3 }, () => ({ status: "not_configured" })));
  });

  it("needs the scope that reads mail", async () => {
    const limited: MailPrincipal = { id: owner.id, scopes: ["mail:import"], fromAddresses: [] };
    const { subscription } = await pushDevice("synthetic-a");
    await web(configured, owner).save(subscription);
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
    const push = web(configured, limited);
    // Not even the public key or the count of the same principal's stored devices.
    expect(await push.state()).toEqual({ status: "not_allowed" });
    expect(await push.save((await pushDevice("synthetic-b")).subscription)).toEqual({
      saved: false,
      reason: "not_allowed",
    });
    const device = await idOf(subscription);
    expect(await push.sendTest(device)).toBe("refused");
    expect(await push.remove(device)).toBe("failed");
    expect(fetched).not.toHaveBeenCalled();
    expect(await web(configured, owner).state()).toMatchObject({ devices: [{ id: device }] });
  });

  it("tells the page whether its subscription is still stored, so it subscribes again", async () => {
    const { subscription } = await pushDevice("synthetic-kept");
    await web(configured, owner).save(subscription);
    // Of before devices had names: the page stores it again, with one.
    expect(await web(configured, owner).registered(subscription.endpoint)).toBe("unnamed");
    await web(configured, owner).save(subscription, "Synthetic phone, Chrome");
    expect(await web(configured, owner).registered(subscription.endpoint)).toBe("stored");
    // Another principal's live subscription: the page leaves it.
    expect(await web(configured, other).registered(subscription.endpoint)).toBe("other");
    // Deleted after a 404 or 410, or never stored: subscribe again.
    const missing = (await pushDevice("synthetic-missing")).subscription.endpoint;
    expect(await web(configured, owner).registered(missing)).toBe("missing");
    // Nothing to repair: not allowed, not set up, or not an endpoint fumi would store.
    const limited: MailPrincipal = { id: owner.id, scopes: ["mail:import"], fromAddresses: [] };
    expect(await web(configured, limited).registered(missing)).toBe("stored");
    expect(await web(unconfigured, owner).registered(missing)).toBe("stored");
    expect(await web(configured, owner).registered("https://push.example.invalid/x")).toBe(
      "stored",
    );
  });

  it("reports the section as unavailable when the devices cannot be read", async () => {
    const failing = {
      ...configured,
      MAIL_CATALOG: {
        prepare() {
          throw new Error("Synthetic D1 failure");
        },
      },
    } as unknown as WebPushEnvironment;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await web(failing, owner).state()).toEqual({ status: "unavailable" });
    expect(logged.mock.calls).toEqual([
      [JSON.stringify({ event: "web_push_state_failed", error: "Error" })],
    ]);
  });

  it("stores only a subscription of Chrome's push service", async () => {
    const push = web(configured, owner);
    const { subscription } = await pushDevice("synthetic-a");
    // The endpoint with a password and no user name.
    const withPassword = new URL(subscription.endpoint);
    withPassword.password = crypto.randomUUID();
    expect(withPassword.href).toContain("https://:");
    const refused = await Promise.all(
      [
        { ...subscription, endpoint: "https://push.example.invalid/x" },
        { ...subscription, endpoint: "http://fcm.googleapis.com/fcm/send/x" },
        { ...subscription, endpoint: "https://fcm.googleapis.com.evil.example/fcm/send/x" },
        { ...subscription, endpoint: "https://evil.example/fcm.googleapis.com" },
        { ...subscription, endpoint: "https://evilfcm.googleapis.com/fcm/send/x" },
        { ...subscription, endpoint: "https://storage.googleapis.com/fcm/send/x" },
        { ...subscription, endpoint: "https://user@fcm.googleapis.com/fcm/send/x" },
        { ...subscription, endpoint: withPassword.href },
        { ...subscription, endpoint: "https://fcm.googleapis.com:8443/fcm/send/x" },
        { ...subscription, endpoint: "https://FCM.googleapis.com/fcm/send/x" },
        { ...subscription, endpoint: "https://fcm.googleapis.com/fcm/send/x#y" },
        { ...subscription, endpoint: `https://fcm.googleapis.com/${"x".repeat(1024)}` },
        { ...subscription, endpoint: "not a url" },
        { ...subscription, keys: { ...subscription.keys, p256dh: "short" } },
        { ...subscription, keys: { ...subscription.keys, auth: `${subscription.keys.auth}=` } },
        { endpoint: subscription.endpoint },
        null,
      ].map(async (value) => push.save(value as never)),
    );
    expect(refused).toEqual(
      Array.from({ length: 17 }, () => ({ saved: false, reason: "invalid_subscription" })),
    );
    const devices = async (principal: MailPrincipal) => {
      const state = await web(configured, principal).state();
      return state.status === "ready" ? state.devices.length : state.status;
    };
    expect(await devices(owner)).toBe(0);

    expect(await push.save(subscription)).toEqual({ saved: true });
    // The same browser subscribing again replaces its row, keys included.
    const again = { ...subscription, keys: (await pushDevice("synthetic-a")).subscription.keys };
    expect(await push.save(again)).toEqual({ saved: true });
    expect(await devices(owner)).toBe(1);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT p256dh, auth FROM web_push_subscriptions").all(),
    ).toMatchObject({ results: [again.keys] });
    // Another principal sees none of it, and takes the row over if that browser signs in
    // as them.
    expect(await devices(other)).toBe(0);
    expect(await web(configured, other).save(subscription)).toEqual({ saved: true });
    expect([await devices(owner), await devices(other)]).toEqual([0, 1]);
  });

  it("lists the devices in words, without their push addresses", async () => {
    const [phone, laptop] = await Promise.all(
      ["synthetic-phone", "synthetic-laptop"].map(pushDevice),
    );
    const at = Date.parse("2026-12-12T09:00:00.000Z");
    await web(configured, owner, () => at).save(phone!.subscription, " Synthetic\nphone, Chrome ");
    await web(configured, owner, () => at + 1000).save(laptop!.subscription, "x".repeat(500));
    const state = await web(configured, owner, () => at + 2000).state();
    expect(state).toEqual({
      status: "ready",
      publicKey: vapid.publicKey,
      devices: [
        {
          id: await idOf(laptop!.subscription),
          name: "x".repeat(WEB_PUSH_LIMITS.nameBytes),
          registeredAt: "2026-12-12T09:00:01.000Z",
        },
        {
          id: await idOf(phone!.subscription),
          name: "Synthetic phone, Chrome",
          registeredAt: "2026-12-12T09:00:00.000Z",
        },
      ],
      now: at + 2000,
      timeZone: "Asia/Tokyo",
    });
    expect(JSON.stringify(state)).not.toContain("fcm.googleapis.com");
  });

  it("removes a device, which stays off until it is turned on there again", async () => {
    const [phone, laptop] = await Promise.all(
      ["synthetic-phone", "synthetic-laptop"].map(pushDevice),
    );
    const push = web(configured, owner);
    await push.save(phone!.subscription, "Phone");
    await push.save(laptop!.subscription, "Laptop");
    const id = await idOf(phone!.subscription);
    // Not another sign-in's to remove, nor to send to.
    expect(await web(configured, other).remove(id)).toBe("gone");
    expect(await web(configured, other).sendTest(id)).toBe("gone");
    expect(await push.registered(phone!.subscription.endpoint)).toBe("stored");

    expect(await push.remove(id)).toBe("removed");
    expect(await push.state()).toMatchObject({ devices: [{ name: "Laptop" }] });
    // Not `missing`, for which its browser would subscribe again.
    expect(await push.registered(phone!.subscription.endpoint)).toBe("removed");
    expect(await push.remove(id)).toBe("gone");
    // Nor what is no ID. No push address is kept of it.
    expect(await push.remove(phone!.subscription.endpoint)).toBe("gone");
    const kept = await env.MAIL_CATALOG.prepare(
      "SELECT endpoint_sha256, principal_id FROM web_push_removed ORDER BY principal_id DESC",
    ).all();
    expect(kept.results).toEqual([
      { endpoint_sha256: id, principal_id: owner.id },
      { endpoint_sha256: id, principal_id: other.id },
    ]);

    expect(await push.save(phone!.subscription, "Phone")).toEqual({ saved: true });
    expect(await push.registered(phone!.subscription.endpoint)).toBe("stored");
  });

  it("sends a test to one device alone, and says what became of it", async () => {
    const devices = await Promise.all(
      ["synthetic-ok", "synthetic-refused", "synthetic-gone"].map(pushDevice),
    );
    const push = web(configured, owner);
    // oxlint-disable-next-line no-await-in-loop -- One after another, as devices are.
    for (const { subscription } of devices) await push.save(subscription, "Device");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const status = String(url).endsWith("ok") ? 201 : String(url).endsWith("gone") ? 410 : 500;
      return new Response(null, { status });
    });
    const answers = [];
    for (const { subscription } of devices)
      // oxlint-disable-next-line no-await-in-loop -- See above.
      answers.push(await push.sendTest(await idOf(subscription)));
    expect(answers).toEqual(["sent", "refused", "gone"]);
    expect(fetched.mock.calls.map(([url]) => url)).toEqual(
      devices.map(({ subscription }) => subscription.endpoint),
    );
    // One that the push service forgot was not removed by the owner: it subscribes again.
    expect(await push.registered(devices[2]!.subscription.endpoint)).toBe("missing");
  });

  it("stops at the device limit", async () => {
    const push = web(configured, owner);
    const devices = await Promise.all(
      Array.from({ length: WEB_PUSH_LIMITS.devices + 1 }, async (_, index) =>
        pushDevice(`synthetic-${index}`),
      ),
    );
    const results = [];
    for (const { subscription } of devices)
      // oxlint-disable-next-line no-await-in-loop -- The limit counts earlier saves.
      results.push(await push.save(subscription));
    expect(results.slice(0, WEB_PUSH_LIMITS.devices).every((result) => result.saved)).toBe(true);
    expect(results.at(-1)).toEqual({ saved: false, reason: "too_many_devices" });
    // A registered device can still subscribe again at the limit.
    expect(await push.save(devices[0]!.subscription)).toEqual({ saved: true });
    // Two at the same time for one free place: one gets it.
    await push.remove(await idOf(devices[0]!.subscription));
    const both = await Promise.all(
      [devices[0]!, devices.at(-1)!].map(({ subscription }) => push.save(subscription)),
    );
    expect(both.filter(({ saved }) => saved)).toHaveLength(1);
    expect(await push.state()).toMatchObject({ devices: { length: WEB_PUSH_LIMITS.devices } });
  });

  it("sends a notification each device can open, signed with the VAPID key", async () => {
    const [first, second, gone, missing, refused, theirs] = await Promise.all(
      [
        "synthetic-1",
        "synthetic-2",
        "synthetic-gone",
        "synthetic-missing",
        "synthetic-refused",
        "synthetic-theirs",
      ].map(pushDevice),
    );
    let time = 1000;
    const push = web(configured, owner, () => (time += 1));
    for (const { subscription } of [first!, second!, gone!, missing!, refused!])
      // oxlint-disable-next-line no-await-in-loop -- Rows get increasing times.
      await push.save(subscription);
    await web(configured, other).save(theirs!.subscription);

    const requests: { url: string; init: RequestInit }[] = [];
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      requests.push({ url: String(url), init: init! });
      if (String(url).endsWith("synthetic-gone")) return new Response(null, { status: 410 });
      if (String(url).endsWith("synthetic-missing")) return new Response(null, { status: 404 });
      if (String(url).endsWith("synthetic-refused")) return new Response(null, { status: 403 });
      if (String(url).endsWith("synthetic-2")) throw new Error("Synthetic network failure");
      return new Response(null, { status: 201 });
    });
    expect(await pushAll(owner)).toEqual({ devices: 5, accepted: 1 });

    // Only this principal's devices, each at its own endpoint.
    expect(requests.map(({ url }) => url).toSorted()).toEqual(
      [first!, second!, gone!, missing!, refused!]
        .map(({ subscription }) => subscription.endpoint)
        .toSorted(),
    );
    // The logs say what happened and name no device: an endpoint is a push address.
    expect(warned.mock.calls.map(([line]) => JSON.parse(String(line))).toSorted(byStatus)).toEqual([
      { event: "web_push_refused", status: 403 },
      { event: "web_push_refused", status: 404 },
      { event: "web_push_refused", status: 410 },
      { event: "web_push_failed", error: "Error" },
    ]);
    expect(JSON.stringify(warned.mock.calls)).not.toContain("synthetic-");
    // The two devices the push service no longer knows are forgotten; a device that
    // failed or was refused for another reason stays, and so does the other principal's.
    const kept = await env.MAIL_CATALOG.prepare(
      "SELECT endpoint FROM web_push_subscriptions ORDER BY endpoint",
    ).all();
    expect(kept.results.map((row) => row["endpoint"])).toEqual(
      [first!, second!, refused!, theirs!]
        .map(({ subscription }) => subscription.endpoint)
        .toSorted(),
    );
    const sent = requests.find(({ url }) => url === first!.subscription.endpoint)!;
    expect(sent.init.method).toBe("post");
    expect(sent.init.redirect).toBe("manual");
    const headers = new Headers(sent.init.headers);
    expect(headers.get("content-encoding")).toBe("aes128gcm");
    expect(headers.get("ttl")).toBe(String(WEB_PUSH_LIMITS.testTtlSeconds));
    expect(headers.get("urgency")).toBe("high");

    // The push service checks this signature against the key the browser subscribed with.
    const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(headers.get("authorization")!)!;
    expect(key).toBe(vapid.publicKey);
    const point = bytes(vapid.publicKey);
    const { payload } = await jwtVerify(
      token!,
      await importJWK(
        {
          kty: "EC",
          crv: "P-256",
          x: base64url(point.slice(1, 33)),
          y: base64url(point.slice(33, 65)),
        },
        "ES256",
      ),
      { audience: "https://fcm.googleapis.com", subject: origin },
    );
    expect(payload.exp! - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(24 * 60 * 60);

    // The device opens the body with its own keys; another device cannot.
    const body = new Uint8Array(sent.init.body as ArrayBuffer);
    // Every message has the same length, whatever it says.
    expect(body.length).toBe(4096);
    expect(JSON.parse(await openPush(body, first!))).toEqual({
      title: "fumi",
      body: "Test notification",
      path: "/",
    });
    await expect(openPush(body, second!)).rejects.toThrow();
  });

  it("keeps a row that moved to another principal while it was being sent to", async () => {
    const moved = await pushDevice("synthetic-moved");
    await web(configured, owner).save(moved.subscription);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      // The same browser signs in as the other principal before the answer arrives.
      await web(configured, other).save(moved.subscription);
      return new Response(null, { status: 410 });
    });
    expect(await pushAll(owner)).toEqual({ devices: 1, accepted: 0 });
    expect(await web(configured, other).state()).toMatchObject({
      devices: [{ id: await idOf(moved.subscription) }],
    });
  });

  it("does not send to a stored row that names another host", async () => {
    const { subscription } = await pushDevice("synthetic-a");
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO web_push_subscriptions (endpoint, principal_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, 1)",
    )
      .bind(
        "https://internal.example.invalid/x",
        owner.id,
        subscription.keys.p256dh,
        subscription.keys.auth,
      )
      .run();
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
    expect(await pushAll(owner)).toEqual({ devices: 1, accepted: 0 });
    expect(fetched).not.toHaveBeenCalled();
  });
});
