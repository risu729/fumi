import * as v from "valibot";
import { standardWebhookHeaders, validSigningSecret } from "./webhook-signature.ts";

const id = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
const url = v.pipe(
  v.string(),
  v.maxLength(2048),
  v.check((value) => {
    try {
      const parsed = new URL(value);
      return (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        !parsed.hash &&
        !parsed.search &&
        !parsed.port &&
        /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(parsed.hostname) &&
        !/(?:^|\.)(?:localhost|local|internal|invalid|test|onion|home|lan)$/.test(parsed.hostname)
      );
    } catch {
      return false;
    }
  }),
);
const httpAdapterSchema = v.strictObject({
  kind: v.picklist(["https", "service"]),
  offerUrl: url,
  statusUrl: url,
  authRef: id,
  serviceRef: v.nullable(id),
  timeoutMs: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(5000)),
});
export const adapterSchema = v.union([
  httpAdapterSchema,
  v.strictObject({
    kind: v.literal("rpc"),
    serviceRef: id,
    timeoutMs: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(5000)),
  }),
]);
export type PluginAdapter = v.InferOutput<typeof adapterSchema>;
export const webhookAdapterSchema = v.strictObject({
  kind: v.literal("webhook"),
  url,
  authRef: id,
  timeoutMs: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(5000)),
});
export const notificationAdapterSchema = v.union([adapterSchema, webhookAdapterSchema]);
export type NotificationAdapter = v.InferOutput<typeof notificationAdapterSchema>;
export type WebhookAdapter = v.InferOutput<typeof webhookAdapterSchema>;
export type OfferResult =
  | "handled"
  | "not_applicable"
  | "retryable_error"
  | "rejected"
  | "uncertain"
  | "not_found";
const receiptSchema = v.strictObject({
  schemaVersion: v.literal(1),
  operationId: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
  requestSha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
  result: v.picklist([
    "handled",
    "not_applicable",
    "retryable_error",
    "rejected",
    "uncertain",
    "not_found",
  ]),
});
export type OfferReceipt = v.InferOutput<typeof receiptSchema>;
export interface OfferTransport {
  auth: Readonly<Record<string, string>>;
  services?: Readonly<Record<string, Pick<Fetcher, "fetch">>>;
  rpcServices?: Readonly<Record<string, RoutingOfferService>>;
  rpcIdentities?: Readonly<Record<string, string>>;
  /** Workers bound to this one, by the origin they serve: a webhook to one of these
   * origins goes through the binding, one to any other origin through `fetch`. */
  webhookServices?: Readonly<Record<string, Pick<Fetcher, "fetch">>>;
  fetch?: typeof fetch;
}
/** Resolve a configured reference to an entry the trusted map defines itself. A
 * reference such as `constructor` matches the ID syntax but names an inherited
 * Object.prototype member, which is never a credential or capability. */
export function mappedEntry<T>(
  map: Readonly<Record<string, T>> | undefined,
  ref: string,
): T | undefined {
  return map && Object.hasOwn(map, ref) ? map[ref] : undefined;
}
export interface PluginOfferRequest {
  schemaVersion: 1;
  kind: "owner" | "notification";
  operationId: string;
  /** Notification requests only: the `read_email` ID of the message. */
  messageId?: string;
  source: { eventId: string; rawSha256: string; receivedAt: string | null };
  pluginId?: string;
  manifestVersion?: string;
  manifestSha256?: string;
  classification?: {
    /** The wire word for the outcome `notify` (ADR 0017), kept so that a payload built
     * earlier keeps its bytes and receivers need no change. */
    outcome: "review";
    category: string | null;
    urgent: boolean;
    evidenceCode: string;
  };
  input: Record<string, unknown>;
}
export interface RoutingOfferService {
  /** A new OpenID Connect token that names the fumi Worker to this receiver, the second
   * argument of the one call it is asked for. Never log or store it. */
  token?(): Promise<string>;
  offer(
    request: PluginOfferRequest & {
      requestSha256: string;
      attempt: { generation: number; expiresAt: number };
    },
    token?: string,
  ): Promise<unknown>;
  receipt(
    request: {
      schemaVersion: 1;
      operationId: string;
      requestSha256: string;
    },
    token?: string,
  ): Promise<unknown>;
}
/** Canonical protocol JSON: sorted object keys, preserved arrays, JSON primitive
 * encoding. Protocol values contain no floating-point numbers or undefined. */
export function canonicalOfferJson(value: unknown): string {
  function canonical(input: unknown, depth: number): unknown {
    if (depth > 16) throw new Error("Invalid protocol value");
    if (input === null || typeof input === "string" || typeof input === "boolean" || input === 1)
      return input;
    if (Array.isArray(input) && input.length <= 32)
      return input.map((item) => canonical(item, depth + 1));
    if (input && typeof input === "object") {
      const entries = Object.entries(input).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      if (entries.length > 32) throw new Error("Invalid protocol value");
      return Object.fromEntries(entries.map(([key, item]) => [key, canonical(item, depth + 1)]));
    }
    throw new Error("Invalid protocol value");
  }
  return JSON.stringify(canonical(value, 0));
}

/** Exact-size/byte bounded reads; the caller supplies the shared operation deadline. */
/** {@link readDispatchBytes} read the whole body, but it is not UTF-8: reading it again
 * gives the same bytes. */
export class DispatchDecodeError extends Error {}

export async function readDispatchBytes(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  deadlineMs: number,
): Promise<string> {
  if (!body) throw new Error("Missing bounded data");
  const reader = body.getReader();
  const bytes = new Uint8Array(limit);
  let offset = 0;
  let emptyChunks = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Bounded read deadline")), deadlineMs);
  });
  try {
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- A byte cap and one shared deadline bound streaming.
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk.done) break;
      if (chunk.value.byteLength === 0) {
        if (++emptyChunks > 8) throw new Error("Bounded stream stalled");
        continue;
      }
      emptyChunks = 0;
      if (chunk.value.byteLength > limit - offset) throw new Error("Bounded data too large");
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        bytes.subarray(0, offset),
      );
    } catch {
      throw new DispatchDecodeError("Bounded data is not UTF-8");
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await Promise.race([reader.cancel().catch(() => undefined), Promise.resolve()]);
    reader.releaseLock();
  }
}

export async function dispatchDigest(value: string): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Generic webhooks are signed with Standard Webhooks and acknowledge only HTTP
 * acceptance. `webhook-id` is the stable operation ID and the body is the frozen
 * payload, so a resend is byte-identical and receivers deduplicate on the ID
 * (ADR 0003). Anything but a 2xx, including a timeout, is a retry. */
export async function exchangeWebhook(
  adapter: WebhookAdapter,
  transport: OfferTransport,
  operationId: string,
  payload: string,
): Promise<"accepted" | "retry"> {
  const secret = mappedEntry(transport.auth, adapter.authRef);
  if (!validSigningSecret(secret)) return "retry";
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Webhook deadline"));
    }, adapter.timeoutMs);
  });
  try {
    const headers = await standardWebhookHeaders(secret, operationId, payload, Date.now());
    const init = {
      method: "POST",
      redirect: "manual",
      signal: controller.signal,
      headers,
      body: payload,
    } as const;
    const service = mappedEntry(transport.webhookServices, new URL(adapter.url).origin);
    const response = await Promise.race([
      service ? service.fetch(adapter.url, init) : (transport.fetch ?? fetch)(adapter.url, init),
      deadline,
    ]);
    await Promise.race([response.body?.cancel().catch(() => undefined), Promise.resolve()]);
    return response.status >= 200 && response.status < 300 ? "accepted" : "retry";
  } catch {
    return "retry";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const DEADLINE = "Adapter deadline";
/** Why no token was issued, from a fixed list; the error's own text is not kept. Cloudflare
 * documents two errors:
 * https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-tokens/ */
function tokenFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message === DEADLINE) return "deadline";
  if (message.startsWith("authorization_error")) return "authorization_error";
  return message.startsWith("Internal error") ? "internal_error" : "unknown";
}

/** The endpoint must atomically deduplicate operationId + requestSha256. HTTP status
 * alone is never proof of acceptance or of the absence of a committed side effect. */
export async function exchangeOffer(
  adapter: PluginAdapter,
  transport: OfferTransport,
  operationId: string,
  requestSha256: string,
  payload: string,
  statusOnly: boolean,
  attempt: { generation: number; expiresAt: number } = { generation: 1, expiresAt: 0 },
): Promise<OfferReceipt> {
  const uncertain: OfferReceipt = {
    schemaVersion: 1,
    operationId,
    requestSha256,
    result: "uncertain",
  };
  const secret = adapter.kind === "rpc" ? null : mappedEntry(transport.auth, adapter.authRef);
  if (
    adapter.kind !== "rpc" &&
    (!secret || secret.length < 24 || secret.length > 4096 || /[\r\n]/.test(secret))
  )
    return uncertain;
  const service =
    adapter.kind !== "rpc" && adapter.serviceRef
      ? mappedEntry(transport.services, adapter.serviceRef)
      : undefined;
  const rpc =
    adapter.kind === "rpc" ? mappedEntry(transport.rpcServices, adapter.serviceRef) : undefined;
  if (
    (adapter.kind === "rpc" && !rpc) ||
    (adapter.kind === "service" && !service) ||
    (adapter.kind === "https" && adapter.serviceRef !== null)
  )
    return uncertain;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(DEADLINE));
    }, adapter.timeoutMs);
  });
  try {
    if (adapter.kind === "rpc" && rpc) {
      let token: string | undefined;
      try {
        token = rpc.token && (await Promise.race([rpc.token(), deadline]));
      } catch (error) {
        // Nothing was sent, so an offer had no effect; a status lookup learned nothing.
        const { serviceRef } = adapter;
        console.error(
          JSON.stringify({
            event: "offer_token",
            status: "unavailable",
            serviceRef,
            cause: tokenFailure(error),
          }),
        );
        return statusOnly ? uncertain : { ...uncertain, result: "retryable_error" };
      }
      const value = await Promise.race([
        statusOnly
          ? rpc.receipt({ schemaVersion: 1, operationId, requestSha256 }, token)
          : rpc.offer(
              { ...(JSON.parse(payload) as PluginOfferRequest), requestSha256, attempt },
              token,
            ),
        deadline,
      ]);
      const receipt = v.parse(receiptSchema, value);
      return receipt.operationId === operationId &&
        receipt.requestSha256 === requestSha256 &&
        (statusOnly || receipt.result !== "not_found")
        ? receipt
        : uncertain;
    }
    if (adapter.kind === "rpc") return uncertain;
    const request = new Request(statusOnly ? adapter.statusUrl : adapter.offerUrl, {
      method: "POST",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
        "Idempotency-Key": operationId,
        "X-Fumi-Request-Sha256": requestSha256,
      },
      body: statusOnly ? JSON.stringify({ schemaVersion: 1, operationId, requestSha256 }) : payload,
    });
    if (!statusOnly) {
      request.headers.set("X-Fumi-Generation", String(attempt.generation));
      request.headers.set("X-Fumi-Attempt-Expires-At", String(attempt.expiresAt));
    }
    const pending =
      adapter.kind === "service" && service
        ? service.fetch(request)
        : (transport.fetch ?? fetch)(request);
    const response = await Promise.race([pending, deadline]);
    if (response.status !== 200) {
      await Promise.race([response.body?.cancel().catch(() => undefined), Promise.resolve()]);
      return uncertain;
    }
    const json = await Promise.race([
      readDispatchBytes(response.body, 4096, adapter.timeoutMs),
      deadline,
    ]);
    const receipt = v.parse(receiptSchema, JSON.parse(json) as unknown);
    if (
      receipt.operationId !== operationId ||
      receipt.requestSha256 !== requestSha256 ||
      (!statusOnly && receipt.result === "not_found")
    )
      return uncertain;
    return receipt;
  } catch {
    return uncertain;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
