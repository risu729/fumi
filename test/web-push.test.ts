import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { importJWK, jwtVerify } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailPrincipal } from "../src/principal.ts";
import { WEB_PUSH_LIMITS, webPush, type WebPushEnvironment } from "../src/web-push.ts";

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

const base64url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes as ArrayBuffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const bytes = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

/** A browser's side of a subscription: its key pair, its secret and what it sends to fumi. */
async function device(path: string) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const publicKey = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    pair,
    publicKey,
    auth,
    subscription: {
      endpoint: `https://fcm.googleapis.com/fcm/send/${path}`,
      keys: { p256dh: base64url(publicKey), auth: base64url(auth) },
    },
  };
}

const hkdf = async (salt: Uint8Array, ikm: ArrayBuffer, info: Uint8Array, length: number) =>
  crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info },
    await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]),
    length * 8,
  );
const text = (value: string) => new TextEncoder().encode(value);

/** Opens an aes128gcm push body as the browser does (RFC 8291) and returns its text. */
async function open(body: Uint8Array, to: Awaited<ReturnType<typeof device>>): Promise<string> {
  const salt = body.slice(0, 16);
  const keyLength = body[20]!;
  const serverKey = body.slice(21, 21 + keyLength);
  const server = await crypto.subtle.importKey(
    "raw",
    serverKey,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = await crypto.subtle.deriveBits(
    // The Workers types spell this Web Crypto field "$public"; the runtime reads "public".
    { name: "ECDH", public: server } as unknown as SubtleCryptoDeriveKeyAlgorithm,
    to.pair.privateKey,
    256,
  );
  const ikm = await hkdf(
    to.auth,
    shared,
    new Uint8Array([...text("WebPush: info\0"), ...to.publicKey, ...serverKey]),
    32,
  );
  const key = await hkdf(salt, ikm, text("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, text("Content-Encoding: nonce\0"), 12);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce },
      await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]),
      body.slice(21 + keyLength),
    ),
  );
  // The text ends at the last 0x02; zero padding follows it.
  return new TextDecoder().decode(plain.slice(0, plain.lastIndexOf(2)));
}

let vapid: { publicKey: string; privateKey: string };
let configured: WebPushEnvironment;
const unconfigured: WebPushEnvironment = { MAIL_CATALOG: env.MAIL_CATALOG, API_ORIGIN: origin };

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ])) as CryptoKeyPair;
  vapid = {
    publicKey: base64url((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
    privateKey: ((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d!,
  };
  configured = { ...unconfigured, WEB_PUSH_VAPID: JSON.stringify(vapid) };
});
beforeEach(async () => {
  await env.MAIL_CATALOG.prepare("DELETE FROM web_push_subscriptions").run();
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
    expect(await webPush(broken, owner).state()).toEqual({ publicKey: null, devices: 0 });
    expect(await webPush(broken, owner).sendTest()).toEqual({ devices: 0, accepted: 0 });
    expect(await webPush(broken, owner).save((await device("a")).subscription)).toEqual({
      saved: false,
      reason: "not_configured",
    });
    // A secret that is not a key pair reads the same, and the page still renders.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const malformed = await Promise.all(
      ["{", "{}", JSON.stringify({ ...vapid, privateKey: "short" })].map(async (value) =>
        webPush({ ...broken, WEB_PUSH_VAPID: value }, owner).state(),
      ),
    );
    expect(malformed).toEqual(Array.from({ length: 3 }, () => ({ publicKey: null, devices: 0 })));
  });

  it("stores only a subscription of Chrome's push service", async () => {
    const push = webPush(configured, owner);
    const { subscription } = await device("synthetic-a");
    const refused = await Promise.all(
      [
        { ...subscription, endpoint: "https://push.example.invalid/x" },
        { ...subscription, endpoint: "http://fcm.googleapis.com/fcm/send/x" },
        { ...subscription, endpoint: "https://fcm.googleapis.com.evil.example/fcm/send/x" },
        { ...subscription, endpoint: "https://evil.example/fcm.googleapis.com" },
        { ...subscription, endpoint: "https://user@fcm.googleapis.com/fcm/send/x" },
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
      Array.from({ length: 14 }, () => ({ saved: false, reason: "invalid_subscription" })),
    );
    expect(await push.state()).toEqual({ publicKey: vapid.publicKey, devices: 0 });

    expect(await push.save(subscription)).toEqual({ saved: true, devices: 1 });
    // The same browser subscribing again replaces its row.
    expect(await push.save(subscription)).toEqual({ saved: true, devices: 1 });
    expect(await push.state()).toEqual({ publicKey: vapid.publicKey, devices: 1 });
    // Another principal sees none of it, and takes the row over if that browser signs in
    // as them.
    expect(await webPush(configured, other).state()).toEqual({
      publicKey: vapid.publicKey,
      devices: 0,
    });
    expect(await webPush(configured, other).save(subscription)).toEqual({
      saved: true,
      devices: 1,
    });
    expect((await push.state()).devices).toBe(0);
  });

  it("stops at the device limit", async () => {
    const push = webPush(configured, owner);
    const devices = await Promise.all(
      Array.from({ length: WEB_PUSH_LIMITS.devices + 1 }, async (_, index) =>
        device(`synthetic-${index}`),
      ),
    );
    const results = [];
    for (const { subscription } of devices)
      // oxlint-disable-next-line no-await-in-loop -- The limit counts earlier saves.
      results.push(await push.save(subscription));
    expect(results.slice(0, WEB_PUSH_LIMITS.devices).every((result) => result.saved)).toBe(true);
    expect(results.at(-1)).toEqual({ saved: false, reason: "too_many_devices" });
    // A registered device can still subscribe again at the limit.
    expect(await push.save(devices[0]!.subscription)).toEqual({
      saved: true,
      devices: WEB_PUSH_LIMITS.devices,
    });
  });

  it("sends a test notification each device can open, signed with the VAPID key", async () => {
    const [first, second, gone, theirs] = await Promise.all(
      ["synthetic-1", "synthetic-2", "synthetic-gone", "synthetic-theirs"].map(device),
    );
    let time = 1000;
    const push = webPush(configured, owner, () => (time += 1));
    for (const { subscription } of [first!, second!, gone!])
      // oxlint-disable-next-line no-await-in-loop -- Rows get increasing times.
      await push.save(subscription);
    await webPush(configured, other).save(theirs!.subscription);

    const requests: { url: string; init: RequestInit }[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      requests.push({ url: String(url), init: init! });
      if (String(url).endsWith("synthetic-gone")) return new Response(null, { status: 410 });
      if (String(url).endsWith("synthetic-2")) throw new Error("Synthetic network failure");
      return new Response(null, { status: 201 });
    });
    expect(await push.sendTest()).toEqual({ devices: 3, accepted: 1 });

    // Only this principal's devices, each at its own endpoint.
    expect(requests.map(({ url }) => url).toSorted()).toEqual(
      [first!, second!, gone!].map(({ subscription }) => subscription.endpoint).toSorted(),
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
    expect(JSON.parse(await open(body, first!))).toEqual({
      title: "fumi",
      body: "Test notification",
      path: "/",
    });
    await expect(open(body, second!)).rejects.toThrow();
  });

  it("does not send to a stored row that names another host", async () => {
    const { subscription } = await device("synthetic-a");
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
    expect(await webPush(configured, owner).sendTest()).toEqual({ devices: 1, accepted: 0 });
    expect(fetched).not.toHaveBeenCalled();
  });
});
