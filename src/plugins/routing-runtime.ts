import type { RoutingDispatchRuntime } from "../routing/routing-dispatch-transport.ts";
import { resolveRoutingPolicy } from "../routing/routing-policy.ts";
import { tayoriNotifications } from "./tayori-webhook.ts";

/** What routing runs with: the classifier, and the plugin that notifies. Neither mail nor its
 * classification selects a transport. */
export function routingRuntime(env: Env): RoutingDispatchRuntime {
  return {
    resolveFallback: (source) => resolveRoutingPolicy(env, source),
    notification: tayoriNotifications,
  };
}
