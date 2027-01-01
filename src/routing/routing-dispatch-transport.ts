// What a dispatch pass runs with: its bindings and callbacks, and the transport that
// reaches owners and notification destinations with their credentials.
import * as v from "valibot";
import { dispatchDigest, mappedEntry } from "./plugin-offer.ts";
import { routingRpcOwnerBindings } from "./routing-rpc-owners.ts";
import { validSigningSecret } from "./webhook-signature.ts";
import type { OfferAdapter, OfferTransport, RoutingOfferService } from "./plugin-offer.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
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
  gateNotification?(
    source: RoutingDispatchSource,
    resolution: RoutingFallback,
    operationId: string,
  ): Promise<{ outcome: "allow" | "ignore" | "hold"; evidenceCode: string }>;
  transport?: OfferTransport;
  now?: () => number;
  /** Waits before an owner retry; tests advance their clock instead. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RoutingDispatchEnvironment {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_CATALOG: D1Database;
  ROUTING_DISPATCH_AUTH?: string;
  /** Named RPC owners (ADR 0014); their bindings are `ROUTING_OWNER_RPC_<index>` and
   * `ROUTING_OWNER_RPC_TOKEN_<index>`. */
  ROUTING_RPC_OWNERS?: string;
  /** The tayori Worker, which serves `TAYORI_ORIGIN`. */
  TAYORI?: Pick<Fetcher, "fetch">;
}

/** The origin of tayori, the relay that receives the notification webhook. */
export const TAYORI_ORIGIN = "https://tayori.takuk.me";

declare global {
  interface Env {
    ROUTING_DISPATCH_AUTH?: string;
  }
}

export function transportFor(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime,
): OfferTransport {
  if (runtime.transport) return runtime.transport;
  let auth: Record<string, string> = {};
  try {
    const json = env.ROUTING_DISPATCH_AUTH ?? "{}";
    if (json.length <= 64 * 1024)
      auth = v.parse(v.record(v.string(), v.string()), JSON.parse(json) as unknown);
  } catch {
    /* Missing or malformed credentials fail closed. */
  }
  const rpcServices: Record<string, RoutingOfferService> = {};
  const rpcIdentities: Record<string, string> = {};
  for (const owner of routingRpcOwnerBindings(env)) {
    rpcIdentities[owner.ref] = owner.identity;
    const service = rpcService(owner.binding, owner.tokens);
    if (service) rpcServices[owner.ref] = service;
  }
  return {
    auth,
    rpcServices,
    rpcIdentities,
    webhookServices: env.TAYORI ? { [TAYORI_ORIGIN]: env.TAYORI } : {},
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
      auth: Object.freeze({ ...transport.auth }),
      ...(transport.rpcServices
        ? { rpcServices: Object.freeze({ ...transport.rpcServices }) }
        : {}),
      ...(transport.rpcIdentities
        ? { rpcIdentities: Object.freeze({ ...transport.rpcIdentities }) }
        : {}),
      ...(transport.webhookServices
        ? { webhookServices: Object.freeze({ ...transport.webhookServices }) }
        : {}),
    },
  };
}

export function ready(adapter: OfferAdapter, transport: OfferTransport) {
  if (adapter.kind === "rpc") return !!mappedEntry(transport.rpcServices, adapter.serviceRef);
  return validSigningSecret(mappedEntry(transport.auth, adapter.authRef));
}

export async function credentialIdentity(
  adapter: OfferAdapter,
  transport: OfferTransport,
): Promise<string | null> {
  if (adapter.kind === "rpc") {
    const identity = mappedEntry(transport.rpcIdentities, adapter.serviceRef);
    return identity
      ? dispatchDigest(JSON.stringify(["fumi-routing-rpc-identity-v1", identity]))
      : null;
  }
  const secret = mappedEntry(transport.auth, adapter.authRef);
  return secret ? dispatchDigest(JSON.stringify(["fumi-routing-credential-v1", secret])) : null;
}

/** The configuration with the credential of its destination in `destinationSha256`. */
export async function bindDestinationIdentity(
  config: DispatchConfiguration,
  transport: OfferTransport,
): Promise<DispatchConfiguration> {
  const { destination } = config.stored;
  if (!destination) return config;
  return {
    ...config,
    destinationSha256: await dispatchDigest(
      JSON.stringify([
        config.destinationSha256,
        await credentialIdentity(destination.adapter, transport),
      ]),
    ),
  };
}

/** The codes that callbacks give as evidence. */
export const reasonPattern = /^[a-z][a-z0-9_]{0,63}$/;

export async function boundedCallback<T>(pending: Promise<T>, deadlineMs = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Routing callback deadline")), deadlineMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
