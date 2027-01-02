import * as v from "valibot";
import { BoundedReadError, cancelStream, readStreamBytes } from "../shared/bounded-io.ts";
import { standardWebhookHeaders, validSigningSecret } from "./webhook-signature.ts";

const id = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
export const adapterSchema = v.strictObject({
  kind: v.literal("rpc"),
  serviceRef: id,
  timeoutMs: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(5000)),
});
export type PluginAdapter = v.InferOutput<typeof adapterSchema>;
/** A receiver of signed webhooks. */
export interface WebhookAdapter {
  url: string;
  /** The name of its signing secret. */
  authRef: string;
  timeoutMs: number;
}
export type OfferResult =
  | "handled"
  | "not_applicable"
  | "retryable_error"
  | "rejected"
  | "uncertain"
  | "not_found";
/** An owner's answer; its other keys are ignored. */
const receiptSchema = v.object({
  schemaVersion: v.literal(1),
  operationId: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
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
  offer(request: PluginOfferRequest, token?: string): Promise<unknown>;
  receipt(request: { schemaVersion: 1; operationId: string }, token?: string): Promise<unknown>;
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
  let bytes: Uint8Array;
  try {
    bytes = await readStreamBytes(body, {
      maxBytes: limit,
      initialCapacity: limit,
      timeoutMs: deadlineMs,
      maxEmptyChunks: 8,
    });
  } catch (error) {
    if (error instanceof BoundedReadError) {
      if (error.code === "timeout") throw new Error("Bounded read deadline", { cause: error });
      if (error.code === "stalled") throw new Error("Bounded stream stalled", { cause: error });
      if (error.code === "too_large") throw new Error("Bounded data too large", { cause: error });
    }
    throw error;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new DispatchDecodeError("Bounded data is not UTF-8");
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
    await cancelStream(response.body);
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

/** Offers a body to an owner, which must atomically deduplicate its `operationId`, or asks for
 * the operation's stored result. */
export async function exchangeOffer(
  adapter: PluginAdapter,
  transport: OfferTransport,
  operationId: string,
  /** As it was frozen in the outbox or the observer's copy (`payload_json`); null asks for the
   * result alone. */
  payloadJson: string | null,
): Promise<OfferReceipt> {
  const uncertain: OfferReceipt = { schemaVersion: 1, operationId, result: "uncertain" };
  const rpc = mappedEntry(transport.rpcServices, adapter.serviceRef);
  if (!rpc) return uncertain;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(DEADLINE)), adapter.timeoutMs);
  });
  try {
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
      return payloadJson === null ? uncertain : { ...uncertain, result: "retryable_error" };
    }
    const value = await Promise.race([
      payloadJson === null
        ? rpc.receipt({ schemaVersion: 1, operationId }, token)
        : rpc.offer(JSON.parse(payloadJson) as PluginOfferRequest, token),
      deadline,
    ]);
    const receipt = v.parse(receiptSchema, value);
    return receipt.operationId === operationId &&
      (payloadJson === null || receipt.result !== "not_found")
      ? receipt
      : uncertain;
  } catch {
    return uncertain;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
