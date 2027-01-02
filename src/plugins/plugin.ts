/**
 * What a plugin is ([ADR 0032](../../docs/adr/0032-give-side-effects-one-plugin-registry.md),
 * [plugins](../../docs/plugins.md)): something that acts on a message. Every notification,
 * push and integration is one, built in or external, and `plugin_deliveries` keeps what
 * each was given (src/plugins/deliveries.ts).
 */
import type { OfferResult } from "../routing/plugin-offer.ts";
import type { RetryPolicy, ShadowCandidate } from "../routing/routing.ts";
import type { SafeErrorSummary } from "../shared/error-summary.ts";

/** When a try without a final answer is made again: the wait after each. A look at
 * the message makes each retry when it is due (src/processing/message-look.ts), and the
 * sweep of messages those that no look was queued for. */
export const PLUGIN_RETRY_LIMITS = {
  /** Choice: never, as what is late is worthless, or cannot be given twice. */
  none: [],
  /** Four times, and then it is given up. A built-in plugin's is not given up sooner however
   * old it is, such as after a pause.
   * Choice: the waits grow, so that the last try outlasts a redeploy or a short outage.
   * Measured 2027-01-02: 499 of 501 notifications were delivered, 495 by the first try. */
  short: [60_000, 4 * 60_000, 16 * 60_000, 60 * 60_000],
  /** The last wait repeats until the delivery is a day old (`DELIVERY_LIMITS.keepMs`).
   * Choice: as above, for a day. */
  long: [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 60 * 60_000],
} as const satisfies Record<RetryPolicy, readonly number[]>;

/** The tries a delivery gets, the first one included. */
export const PLUGIN_TRY_LIMITS = {
  /** From: the first one. */
  none: 1,
  /** From: the first one and one after each wait. */
  short: PLUGIN_RETRY_LIMITS.short.length + 1,
  /** From: `DELIVERY_LIMITS.keepMs` ends it. */
  long: Number.POSITIVE_INFINITY,
} as const satisfies Record<RetryPolicy, number>;

/** What routing knows of a message when a plugin may want it. */
export interface PluginTrigger {
  /** The external plugins whose manifest matches it. */
  candidates: readonly Pick<ShadowCandidate, "pluginId">[];
  /** Whether the deciding rule or a push-only rule has `push`. */
  push: boolean;
  /** Whether routing decided `notify`. */
  notify: boolean;
}

/** A plugin's answer to one try. */
export interface PluginAnswer {
  /** `retryable_error` and `uncertain` are tried again, as the plugin's `retry` says. */
  result: OfferResult;
  /** Facts for the delivery's row. Never mail content, an address or a token. */
  facts?: Record<string, string | number | boolean | null>;
  /** Why the try failed, for its log line. */
  diagnostic?: SafeErrorSummary;
}

export interface RoutingPlugin<Context = never> {
  readonly id: string;
  /**
   * `exclusive`: may take a message and end its routing. Routing itself asks these
   * (src/routing/routing-dispatch-engine.ts), and all of them are external.
   * `observer`: only acts on it. Its failure changes neither the outcome nor the mail's
   * state.
   */
  readonly mode: "observer";
  /** `fast`: may act before the classifier and the rules decide. `post-routing`: acts only
   * once no exclusive owner can take the message. */
  readonly stage: "fast" | "post-routing";
  /** In this Worker, or another one over a Service Binding. */
  readonly source: "builtin" | "rpc";
  readonly retry: RetryPolicy;
  /** The trigger. Reads and writes nothing. */
  wants(trigger: PluginTrigger): boolean;
  /** One try of a delivery that this Worker has claimed. */
  deliver(context: Context): Promise<PluginAnswer>;
}
