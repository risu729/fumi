// Web Push from the web client (ADR 0013, docs/web-client.md): the subscriptions of a
// principal's browsers in D1, and sending to them with the VAPID key pair.
import { buildPushPayload } from "@block65/webcrypto-web-push";
import * as v from "valibot";
import { apiOrigin } from "./auth.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";
import {
  WEB_PUSH_DEVICES,
  type PushSaveResult,
  type PushState,
  type WebPush,
} from "./web-context.ts";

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
  devices: WEB_PUSH_DEVICES,
  /** How long the push service keeps a test notification for a device that is offline. */
  testTtlSeconds: 300,
  /** How long one push request may take. */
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

async function deviceCount(env: WebPushEnvironment, principal: MailPrincipal): Promise<number> {
  const row = await env.MAIL_CATALOG.prepare(
    "SELECT COUNT(*) AS count FROM web_push_subscriptions WHERE principal_id = ?",
  )
    .bind(principal.id)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function save(
  env: WebPushEnvironment,
  principal: MailPrincipal,
  input: unknown,
  now: () => number,
): Promise<PushSaveResult> {
  if (!vapidKeys(env)) return { saved: false, reason: "not_configured" };
  const parsed = v.safeParse(subscriptionSchema, input);
  const endpoint = parsed.success ? pushEndpoint(parsed.output.endpoint) : null;
  if (!parsed.success || !endpoint) return { saved: false, reason: "invalid_subscription" };
  // The same browser subscribing again replaces its row and does not count twice.
  const others = await env.MAIL_CATALOG.prepare(
    "SELECT COUNT(*) AS count FROM web_push_subscriptions WHERE principal_id = ? AND endpoint <> ?",
  )
    .bind(principal.id, endpoint)
    .first<{ count: number }>();
  if ((others?.count ?? 0) >= WEB_PUSH_LIMITS.devices)
    return { saved: false, reason: "too_many_devices" };
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO web_push_subscriptions (endpoint, principal_id, p256dh, auth, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET
       principal_id = excluded.principal_id,
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       created_at = excluded.created_at`,
  )
    .bind(endpoint, principal.id, parsed.output.keys.p256dh, parsed.output.keys.auth, now())
    .run();
  return { saved: true, devices: await deviceCount(env, principal) };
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
     WHERE principal_id = ? ORDER BY created_at DESC, endpoint LIMIT ?`,
  )
    .bind(principal.id, WEB_PUSH_LIMITS.devices)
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
  now: () => number = Date.now,
): WebPush {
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
          devices: await deviceCount(env, principal),
        };
      } catch (error) {
        // The page loads this with everything else it shows; a failed count costs this
        // section, not the page.
        console.error(
          JSON.stringify({
            event: "web_push_state_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return { status: "unavailable" };
      }
    },
    save: async (subscription) =>
      allowed ? save(env, principal, subscription, now) : { saved: false, reason: "not_allowed" },
    registered: async (endpoint) => {
      // Not allowed or not set up: nothing to repair, so the page does not subscribe.
      if (!allowed || !vapidKeys(env)) return "stored";
      const stored = typeof endpoint === "string" ? pushEndpoint(endpoint) : null;
      if (!stored) return "stored";
      const row = await env.MAIL_CATALOG.prepare(
        "SELECT principal_id FROM web_push_subscriptions WHERE endpoint = ?",
      )
        .bind(stored)
        .first<{ principal_id: string }>();
      // Another principal's live subscription is not taken over on page open.
      return row === null ? "missing" : row.principal_id === principal.id ? "stored" : "other";
    },
    sendTest: async () =>
      allowed
        ? pushToDevices(
            env,
            principal,
            await pushDevices(env, principal),
            { title: "fumi", body: "Test notification", path: "/" },
            WEB_PUSH_LIMITS.testTtlSeconds,
          )
        : { devices: 0, accepted: 0 },
  };
}
