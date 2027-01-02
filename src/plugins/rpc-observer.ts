/**
 * An adopted external observer ([ADR 0031](../../docs/adr/0031-give-observers-a-copy-of-mail.md)):
 * a plugin whose pinned manifest has `mode: "observer"`. It gets the same offer as an
 * exclusive owner, over the same kind of binding, but its answer decides nothing.
 */
import { canonicalOfferJson, dispatchDigest, exchangeOffer } from "../routing/plugin-offer.ts";
import { routingSignals } from "../routing/routing-auth.ts";
import type { DispatchConfiguration, DispatchOwner } from "../routing/routing-dispatch-config.ts";
import { GrantUnavailableError, projectedInput } from "../routing/routing-dispatch-input.ts";
import { transportFor } from "../routing/routing-dispatch-transport.ts";
import type { RoutingDispatchSource } from "../routing/routing-dispatch-source.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "../routing/routing-dispatch-transport.ts";
import type { ShadowCandidate } from "../routing/routing.ts";
import type { PluginDelivery } from "./deliveries.ts";
import type { RoutingPlugin } from "./plugin.ts";

/** The largest request body, as for an owner's offer. */
const PAYLOAD_BYTES = 32 * 1024;

export interface RpcContext {
  env: RoutingDispatchEnvironment;
  runtime: Pick<RoutingDispatchRuntime, "transport">;
  config: DispatchConfiguration;
  delivery: PluginDelivery;
}
export interface RpcObserver extends RoutingPlugin<RpcContext> {
  readonly observer: DispatchOwner;
}

export const rpcObserver = (observer: DispatchOwner): RpcObserver => ({
  id: observer.pluginId,
  mode: "observer",
  stage: "post-routing",
  source: "rpc",
  // The body and its operation ID never change, so a receiver that saved an earlier try
  // answers the next from what it saved.
  retry: "long",
  observer,
  wants: ({ candidates }) => candidates.some(({ pluginId }) => pluginId === observer.pluginId),
  async deliver({ env, runtime, config, delivery }) {
    return exchangeOffer(
      observer.adapter,
      transportFor(env, runtime),
      delivery.operation_id,
      delivery.request_sha256!,
      delivery.payload_json!,
      false,
      {
        generation: config.stored.generation,
        expiresAt: Date.now() + observer.adapter.timeoutMs,
      },
    );
  },
});

/** The body for one mail: the request of an owner's offer, so that a receiver needs no
 * second protocol. Null when the mail can never supply what was granted; anything that a
 * later try may read throws. */
export async function observerPayload(
  env: RoutingDispatchEnvironment,
  item: RoutingDispatchSource,
  candidate: ShadowCandidate,
  observer: DispatchOwner,
  operationId: string,
): Promise<string | null> {
  const input = await grantedInput(env, item, observer);
  if (!input) return null;
  const payload = canonicalOfferJson({
    schemaVersion: 1,
    kind: "owner",
    operationId,
    source: {
      eventId: await dispatchDigest(JSON.stringify(["fumi-event-v1", item.rawKey])),
      rawSha256: item.rawSha256,
      receivedAt: item.receivedAt,
    },
    pluginId: candidate.pluginId,
    manifestVersion: candidate.manifestVersion,
    manifestSha256: candidate.manifestSha256,
    input,
  });
  return new TextEncoder().encode(payload).byteLength <= PAYLOAD_BYTES ? payload : null;
}

async function grantedInput(
  env: RoutingDispatchEnvironment,
  item: RoutingDispatchSource,
  observer: DispatchOwner,
) {
  const fields = observer.offerFields.filter((field) => field !== "authenticatedDomain");
  try {
    const input = await projectedInput(env, item, fields);
    if (!input || fields.length === observer.offerFields.length) return input;
    // Read as rules read it: an original that cannot be read throws, where an owner's
    // offer would say `null`, which an observer takes for an unauthenticated sender.
    const { authDomain } = await routingSignals(env, item.rawKey, item.rawSha256);
    return { ...input, authenticatedDomain: authDomain || null };
  } catch (error) {
    if (error instanceof GrantUnavailableError) return null;
    throw error;
  }
}
