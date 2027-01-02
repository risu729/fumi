/**
 * An adopted external observer ([ADR 0031](../../docs/adr/0031-give-observers-a-copy-of-mail.md)):
 * a plugin whose pinned manifest has `mode: "observer"`. It gets the same offer as an
 * exclusive owner, over the same kind of binding, but its answer decides nothing.
 */
import { dispatchDigest, exchangeOffer } from "../routing/plugin-offer.ts";
import type { DispatchOwner } from "../routing/routing-dispatch-config.ts";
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

const OBSERVER_LIMITS = {
  /** The largest request body, as for an owner's offer.
   * From: twice the text that a body may carry (`GRANTED_TEXT_BYTES`), for its JSON escapes and
   * the other fields. The largest of an owner had 9 KB (2027-01-02). */
  payloadBytes: 32 * 1024,
} as const;

export interface RpcContext {
  env: RoutingDispatchEnvironment;
  runtime: Pick<RoutingDispatchRuntime, "transport">;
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
  retry: observer.retry,
  observer,
  wants: ({ candidates }) => candidates.some(({ pluginId }) => pluginId === observer.pluginId),
  async deliver({ env, runtime, delivery }) {
    return exchangeOffer(
      observer.adapter,
      transportFor(env, runtime),
      delivery.operation_id,
      delivery.payload_json!,
    );
  },
});

/** Why a message is never given to an observer: it cannot supply what was granted, or the
 * observer is granted `signIn` and it has no code or link (ADR 0014 decision 8). */
export type NoPayload = "input_unavailable" | "no_sign_in";

/** The body for one message: the request of an owner's offer, so that a receiver needs no
 * second protocol. Anything that a later try may read throws. */
export async function observerPayload(
  env: RoutingDispatchEnvironment,
  item: RoutingDispatchSource,
  candidate: ShadowCandidate,
  observer: DispatchOwner,
  operationId: string,
): Promise<{ json: string } | { none: NoPayload }> {
  const input = await grantedInput(env, item, observer);
  if (typeof input === "string") return { none: input };
  const json = JSON.stringify({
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
    input,
  });
  return new TextEncoder().encode(json).byteLength <= OBSERVER_LIMITS.payloadBytes
    ? { json }
    : { none: "input_unavailable" };
}

async function grantedInput(
  env: RoutingDispatchEnvironment,
  item: RoutingDispatchSource,
  { offerFields, choosesSignIn }: DispatchOwner,
): Promise<Record<string, unknown> | NoPayload> {
  try {
    // An owner's offer says `null` for an original that cannot be read, which an observer
    // would take for an unauthenticated sender.
    const options = { chosen: choosesSignIn, mustReadSender: true };
    return (await projectedInput(env, item, offerFields, options)) ?? "no_sign_in";
  } catch (error) {
    if (error instanceof GrantUnavailableError) return "input_unavailable";
    throw error;
  }
}
