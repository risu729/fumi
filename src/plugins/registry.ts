/** The plugins there are: fumi's own, written here, and the adopted external ones, which
 * the rule set in force names. */
import type { DispatchConfiguration } from "../routing/routing-dispatch-config.ts";
import type { RoutingPlugin } from "./plugin.ts";
import { rpcObserver } from "./rpc-observer.ts";
import { tayoriWebhookPlugin } from "./tayori-webhook.ts";
import { webPushPlugin } from "./web-push.ts";

export const BUILTIN_PLUGINS: readonly RoutingPlugin[] = [webPushPlugin, tayoriWebhookPlugin];

/** The adopted external observers. */
export const adoptedPlugins = (config: DispatchConfiguration) => config.observers.map(rpcObserver);
