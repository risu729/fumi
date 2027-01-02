// Web Push from the web client (ADR 0013, docs/web-client.md): the subscriptions of a
// principal's browsers in D1, and sending to them with the VAPID key pair.
import { buildPushPayload } from "@block65/webcrypto-web-push";
import * as v from "valibot";
import { apiOrigin } from "../shared/auth.ts";
import { controlFree, truncateBytes } from "../shared/plain-text.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";
import { sha256Hex } from "../shared/sha256.ts";
import {
  PUSH_DEVICE_LIMITS,
  type PushDevice,
  type PushRemoveResult,
  type PushSaveResult,
  type PushState,
  type WebPush,
} from "./push-types.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      /** Optional: without it the web client reports that notifications are not set up. */
      WEB_PUSH_VAPID?: string;
    }
  }
}

export interface WebPushEnvironment {
  MAIL_CATALOG: D1Database;
  API_ORIGIN: string;
  WEB_PUSH_VAPID?: string;
}

export const WEB_PUSH_LIMITS = {
  /** From: what the settings screen shows. */
  devices: PUSH_DEVICE_LIMITS.devices,
  /** Bytes of a device's name. Choice: one line of the settings screen. */
  nameBytes: 80,
  /** How long the push service keeps a test notification for a device that is offline.
   * Choice: whoever tests waits for it. */
  testTtlSeconds: 300,
  /** How long one push request may take.
   * Measured 2027-01-02: 0.5 s at the 99th percentile. */
  requestMs: 10_000,
} as const;

/** The push service of Chrome, on Android and on desktop. No other host is contacted. */
const PUSH_HOST = "fcm.googleapis.com";

// base64url without padding: a 65-byte uncompressed P-256 point, a 32-byte scalar and a
// 16-byte secret.
const point = v.pipe(v.string(), v.regex(/^B[A-Za-z0-9_-]{86}$/));
const scalar = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/));
const secret = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{22}$/));

const vapidSchema = v.strictObject({ publicKey: point, privateKey: scalar });
const subscriptionSchema = v.object({
  endpoint: v.pipe(v.string(), v.maxLength(1024)),
  keys: v.object({ p256dh: point, auth: secret }),
});

function vapidKeys(env: WebPushEnvironment): v.InferOutput<typeof vapidSchema> | null {
  if (!env.WEB_PUSH_VAPID) return null;
  try {
    return v.parse(vapidSchema, JSON.parse(env.WEB_PUSH_VAPID));
  } catch {
    // A malformed secret must not break every page; it reads as "not set up".
    console.error(JSON.stringify({ event: "web_push_vapid_invalid" }));
    return null;
  }
}

/** The endpoint as the push service's own HTTPS URL, or null for anything else. */
function pushEndpoint(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "https:" &&
    url.hostname === PUSH_HOST &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.href === value
    ? url.href
    : null;
}

/** A device's subscription, as stored. */
export interface StoredSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

const DEVICE_ID = /^[0-9a-f]{64}$/;
const deviceId = (endpoint: string) => sha256Hex(new TextEncoder().encode(endpoint));

/** The principal's stored devices with their IDs, the last registered first. */
async function storedDevices(env: WebPushEnvironment, principal: MailPrincipal) {
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT endpoint, p256dh, auth, name, created_at FROM web_push_subscriptions
     WHERE principal_id = ? ORDER BY created_at DESC, endpoint`,
  )
    .bind(principal.id)
    .all<StoredSubscription & { name: string | null; created_at: number }>();
  return Promise.all(results.map(async (row) => ({ ...row, id: await deviceId(row.endpoint) })));
}

/** Removes a device. Its browser learns of it as it next opens fumi (web/push-device.ts). */
async function remove(
  env: WebPushEnvironment,
  principal: MailPrincipal,
  id: string,
  now: () => number,
): Promise<PushRemoveResult> {
  if (!DEVICE_ID.test(id)) return "gone";
  const row = (await storedDevices(env, principal)).find((device) => device.id === id);
  await env.MAIL_CATALOG.batch([
    // Also without a row, which the push service's answer may just have deleted: its browser
    // would subscribe again.
    env.MAIL_CATALOG.prepare(
      `INSERT OR REPLACE INTO web_push_removed (endpoint_sha256, principal_id, removed_at)
       VALUES (?, ?, ?)`,
    ).bind(id, principal.id, now()),
    env.MAIL_CATALOG.prepare(
      "DELETE FROM web_push_subscriptions WHERE endpoint = ? AND principal_id = ?",
    ).bind(row?.endpoint ?? "", principal.id),
  ]);
  return row ? "removed" : "gone";
}

async function save(
  env: WebPushEnvironment,
  principal: MailPrincipal,
  input: unknown,
  name: unknown,
  now: () => number,
): Promise<PushSaveResult> {
  if (!vapidKeys(env)) return { saved: false, reason: "not_configured" };
  const parsed = v.safeParse(subscriptionSchema, input);
  const endpoint = parsed.success ? pushEndpoint(parsed.output.endpoint) : null;
  if (!parsed.success || !endpoint) return { saved: false, reason: "invalid_subscription" };
  const words =
    typeof name === "string"
      ? truncateBytes(controlFree(name, " ").trim(), WEB_PUSH_LIMITS.nameBytes)
      : "";
  const { p256dh, auth } = parsed.output.keys;
  const [stored] = await env.MAIL_CATALOG.batch([
    // The same browser subscribing again replaces its row and does not count twice.
    env.MAIL_CATALOG.prepare(
      `INSERT INTO web_push_subscriptions (endpoint, principal_id, p256dh, auth, name, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE (
         SELECT COUNT(*) FROM web_push_subscriptions WHERE principal_id = ?2 AND endpoint <> ?1
       ) < ?7
       ON CONFLICT (endpoint) DO UPDATE SET
         principal_id = excluded.principal_id,
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         name = excluded.name,
         created_at = excluded.created_at`,
    ).bind(endpoint, principal.id, p256dh, auth, words || null, now(), WEB_PUSH_LIMITS.devices),
    env.MAIL_CATALOG.prepare(
      `DELETE FROM web_push_removed WHERE endpoint_sha256 = ? AND EXISTS (
         SELECT 1 FROM web_push_subscriptions WHERE endpoint = ?)`,
    ).bind(await deviceId(endpoint), endpoint),
  ]);
  return stored?.meta.changes ? { saved: true } : { saved: false, reason: "too_many_devices" };
}

export interface PushNotification {
  title: string;
  body: string;
  /** The page a tap opens: a path on fumi's own origin (public/sw.js checks it again). */
  path: string;
  /**
   * A notification with the same tag replaces the one before it on the device, which
   * alerts again (public/sw.js).
   */
  tag?: string;
  /** `code`: the notification gets a "Copy code" button, which opens `path` too. */
  copy?: "code";
}

/** The principal's devices, newest first; none while notifications are not set up. */
export async function pushDevices(
  env: WebPushEnvironment,
  principal: MailPrincipal,
): Promise<StoredSubscription[]> {
  if (!vapidKeys(env)) return [];
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT endpoint, p256dh, auth FROM web_push_subscriptions
     WHERE principal_id = ? ORDER BY created_at DESC, endpoint`,
  )
    .bind(principal.id)
    .all<StoredSubscription>();
  return results;
}

/**
 * Sends one notification to the principal's `devices` and returns how many the push
 * service accepted. A device that fails does not stop the others.
 */
export async function pushToDevices(
  env: WebPushEnvironment,
  principal: MailPrincipal,
  devices: readonly StoredSubscription[],
  notification: PushNotification,
  ttlSeconds: number,
): Promise<{ devices: number; accepted: number }> {
  const vapid = vapidKeys(env);
  if (!vapid) return { devices: 0, accepted: 0 };
  const subject = apiOrigin(env);
  const outcomes = await Promise.all(
    devices.map(async (row) => {
      // Stored rows were checked when saved; the host is checked again before a request
      // leaves, so a row written any other way cannot point the Worker elsewhere.
      const endpoint = pushEndpoint(row.endpoint);
      if (!endpoint) return 0;
      try {
        const request = await buildPushPayload(
          { data: { ...notification }, options: { ttl: ttlSeconds, urgency: "high" } },
          { endpoint, expirationTime: null, keys: { p256dh: row.p256dh, auth: row.auth } },
          { subject, ...vapid },
        );
        const response = await fetch(endpoint, {
          ...request,
          // A redirect is not followed: it counts as refused.
          redirect: "manual",
          signal: AbortSignal.timeout(WEB_PUSH_LIMITS.requestMs),
        });
        await response.body?.cancel();
        if (response.ok) return 1;
        // The log names no endpoint: its path is the device's push address.
        console.warn(JSON.stringify({ event: "web_push_refused", status: response.status }));
        // The push service says the subscription is gone (unsubscribed or expired): the
        // row would only fill the device limit. Any other refusal may be fumi's own
        // fault or an outage, and keeps the row.
        if (response.status === 404 || response.status === 410)
          await env.MAIL_CATALOG.prepare(
            "DELETE FROM web_push_subscriptions WHERE endpoint = ? AND principal_id = ?",
          )
            .bind(row.endpoint, principal.id)
            .run();
        return 0;
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: "web_push_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return 0;
      }
    }),
  );
  return { devices: devices.length, accepted: outcomes.reduce<number>((a, b) => a + b, 0) };
}

/** The functions the web client's server code gets for this request's principal. */
export function webPush(
  env: WebPushEnvironment,
  principal: MailPrincipal,
  timeZone: string,
  now: () => number = Date.now,
): WebPush {
  const failed = (what: string, error: unknown) =>
    console.error(
      JSON.stringify({
        event: `web_push_${what}_failed`,
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
  // Notifications will carry mail content, so they need the scope that reads mail.
  const allowed = hasScope(principal, "mail:read");
  return {
    state: async (): Promise<PushState> => {
      if (!allowed) return { status: "not_allowed" };
      const vapid = vapidKeys(env);
      // Without the keys nothing reads D1, so the page works before notifications are set up.
      if (!vapid) return { status: "not_configured" };
      try {
        return {
          status: "ready",
          publicKey: vapid.publicKey,
          devices: (await storedDevices(env, principal)).map(
            ({ id, name, created_at: at }): PushDevice => ({
              id,
              name,
              registeredAt: new Date(at).toISOString(),
            }),
          ),
          now: now(),
          timeZone,
        };
      } catch (error) {
        // The page loads this with everything else it shows; a failed read costs this
        // section, not the page.
        failed("state", error);
        return { status: "unavailable" };
      }
    },
    save: async (subscription, name) =>
      allowed
        ? save(env, principal, subscription, name, now)
        : { saved: false, reason: "not_allowed" },
    registered: async (endpoint) => {
      // Not allowed or not set up: nothing to repair, so the page does not subscribe.
      if (!allowed || !vapidKeys(env)) return "stored";
      const stored = typeof endpoint === "string" ? pushEndpoint(endpoint) : null;
      if (!stored) return "stored";
      const row = await env.MAIL_CATALOG.prepare(
        "SELECT principal_id, name FROM web_push_subscriptions WHERE endpoint = ?",
      )
        .bind(stored)
        .first<{ principal_id: string; name: string | null }>();
      // Another principal's live subscription is not taken over on page open.
      if (row)
        return row.principal_id !== principal.id
          ? "other"
          : row.name === null
            ? "unnamed"
            : "stored";
      const removed = await env.MAIL_CATALOG.prepare(
        "SELECT 1 FROM web_push_removed WHERE endpoint_sha256 = ? AND principal_id = ?",
      )
        .bind(await deviceId(stored), principal.id)
        .first();
      return removed ? "removed" : "missing";
    },
    remove: async (device) => {
      if (!allowed) return "failed";
      try {
        return await remove(env, principal, device, now);
      } catch (error) {
        failed("remove", error);
        return "failed";
      }
    },
    sendTest: async (id) => {
      if (!allowed || !vapidKeys(env)) return "refused";
      const find = async () => (await storedDevices(env, principal)).find((one) => one.id === id);
      const device = await find();
      if (!device) return "gone";
      const { accepted } = await pushToDevices(
        env,
        principal,
        [device],
        { title: "fumi", body: "Test notification", path: "/" },
        WEB_PUSH_LIMITS.testTtlSeconds,
      );
      return accepted ? "sent" : (await find()) ? "refused" : "gone";
    },
  };
}
