// What a dispatch pass runs with: its bindings and callbacks, and the transport that
// reaches owners and the receiver of notifications.
import { dispatchDigest, mappedEntry } from "./plugin-offer.ts";
import { routingRpcOwnerBindings } from "./routing-rpc-owners.ts";
import type {
  NotificationReceiver,
  OfferTransport,
  PluginAdapter,
  RoutingOfferService,
} from "./plugin-offer.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type { NotificationSink } from "./routing-notification.ts";
import type { RoutingOutcome } from "./routing-outcome.ts";
import type { ShadowDecision } from "./routing.ts";

export interface RoutingFallback {
  outcome: RoutingOutcome;
  category: string | null;
  urgent: boolean;
  evidenceCode: string;
  /** The sender note that let the classifier `ignore` the mail (ADR 0017 item 12). */
  senderNote?: string | undefined;
  /** A spam rule or the classifier's spam answer decided (ADR 0021 decision 4). */
  spam?: true | undefined;
}

export interface RoutingDispatchRuntime {
  resolveFallback?(
    source: RoutingDispatchSource,
    decision: ShadowDecision,
  ): Promise<RoutingFallback>;
  /** What carries notifications. Without it, as without a cutoff, none is made. */
  notification?: NotificationSink;
  transport?: OfferTransport;
  now?: () => number;
  /** Waits before an owner retry; tests advance their clock instead. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RoutingDispatchEnvironment {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_CATALOG: D1Database;
  /** Named RPC owners (ADR 0014); their bindings are `ROUTING_OWNER_RPC_<index>` and
   * `ROUTING_OWNER_RPC_TOKEN_<index>`. */
  ROUTING_RPC_OWNERS?: string;
  /** The entrypoint `FumiNotification` of the Worker tayori, a {@link NotificationReceiver}:
   * the type of a binding to another Worker does not name its methods. */
  TAYORI?: object;
}

export function transportFor(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime,
): OfferTransport {
  if (runtime.transport) return runtime.transport;
  const rpcServices: Record<string, RoutingOfferService> = {};
  const rpcIdentities: Record<string, string> = {};
  for (const owner of routingRpcOwnerBindings(env)) {
    rpcIdentities[owner.ref] = owner.identity;
    const service = rpcService(owner.binding, owner.tokens);
    if (service) rpcServices[owner.ref] = service;
  }
  return {
    rpcServices,
    rpcIdentities,
    ...(env.TAYORI ? { notifications: env.TAYORI as NotificationReceiver } : {}),
  };
}

/** Native external Worker bindings cannot infer the remote entrypoint type.
 * Read dynamic RPC methods without claiming that a Fetcher implements them. The build
 * declares a token binding with every RPC binding; without one, calls carry no token. */
function rpcService(binding: unknown, tokens: unknown): RoutingOfferService | undefined {
  if ((typeof binding !== "object" && typeof binding !== "function") || binding === null)
    return undefined;
  try {
    const offer: unknown = Reflect.get(binding, "offer");
    const receipt: unknown = Reflect.get(binding, "receipt");
    if (typeof offer === "function" && typeof receipt === "function")
      return {
        ...(tokens ? { token: () => (tokens as OidcTokenBinding).getToken() } : {}),
        async offer(request, token) {
          const result: unknown = Reflect.apply(offer, binding, [request, token]);
          return await result;
        },
        async receipt(request, token) {
          const result: unknown = Reflect.apply(receipt, binding, [request, token]);
          return await result;
        },
      };
  } catch {
    /* An unavailable optional capability fails closed in the offer protocol. */
  }
  return undefined;
}

export function snapshotRuntime(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime,
): RoutingDispatchRuntime {
  const transport = transportFor(env, runtime);
  return {
    ...runtime,
    transport: {
      ...transport,
      ...(transport.rpcServices
        ? { rpcServices: Object.freeze({ ...transport.rpcServices }) }
        : {}),
      ...(transport.rpcIdentities
        ? { rpcIdentities: Object.freeze({ ...transport.rpcIdentities }) }
        : {}),
    },
  };
}

/** Whether fumi is bound to the owner. */
export const ready = (adapter: PluginAdapter, transport: OfferTransport) =>
  !!mappedEntry(transport.rpcServices, adapter.serviceRef);

export async function credentialIdentity(
  adapter: PluginAdapter,
  transport: OfferTransport,
): Promise<string | null> {
  const identity = mappedEntry(transport.rpcIdentities, adapter.serviceRef);
  return identity
    ? dispatchDigest(JSON.stringify(["fumi-routing-rpc-identity-v1", identity]))
    : null;
}

/** The codes that callbacks give as evidence. */
export const reasonPattern = /^[a-z][a-z0-9_]{0,63}$/;

export async function boundedCallback<T>(pending: Promise<T>, deadlineMs = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          // The name is what a log keeps (src/shared/error-summary.ts).
          () =>
            reject(Object.assign(new Error("Routing callback deadline"), { name: "TimeoutError" })),
          deadlineMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
