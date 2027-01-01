import * as v from "valibot";
import { withFallbackTimeout } from "../shared/bounded-io.ts";
import {
  compileShadowRouter,
  type RoutingAdoption,
  ROUTING_LIMITS,
  routingLabelSchema,
  type ShadowRouter,
} from "./routing.ts";
import { dispatchDigest, webhookAdapterSchema } from "./plugin-offer.ts";
import { newestRuleSet, readRuleSet, type StoredRuleSet } from "./routing-config-store.ts";

export const offerFieldSchema = v.picklist([
  "subject",
  "from",
  "to",
  "hasAttachments",
  "channel",
  "envelope",
  "text",
  "signIn",
  "authenticatedDomain",
]);
export type OfferField = v.InferOutput<typeof offerFieldSchema>;
const id = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
const positive = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
/** A UTC instant in `Date.prototype.toISOString` form, the form of `received_at`. */
export const instant = v.pipe(
  v.string(),
  v.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  v.check((value) => {
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value;
  }),
);
/** What a rule set holds beside the router's own configuration, which
 * `compileShadowRouter` checks. */
const ruleSetSchema = v.object({
  id: positive,
  generation: positive,
  enabled: v.boolean(),
  owners: v.pipe(
    v.array(v.object({ manifestJson: v.pipe(v.string(), v.maxLength(8192)) })),
    v.maxLength(16),
  ),
  /** Where notifications go: a signed webhook, which carries identifiers and the
   * classification only. Its receiver reads mail through fumi's MCP tools (ADR 0003). */
  destination: v.nullable(v.strictObject({ id, adapter: webhookAdapterSchema })),
  /** Mail received before this instant is never notified. */
  notifyReceivedAfter: v.nullable(instant),
});
/** The RPC deadline of an owner (ADR 0015). */
export const OWNER_TIMEOUT_MS = 5000;

/** The rule sets or their activation state could not be read from storage. */
export class DispatchConfigurationUnavailableError extends Error {
  constructor() {
    super("Dispatch configuration unavailable");
  }
}
/** A rule set over one of the byte bounds. */
export class RuleSetTooLargeError extends Error {
  constructor() {
    super("Rule set too large");
  }
}

/** Where the dispatch configuration is read from: the D1 rule set tables (ADR 0020). */
export interface DispatchConfigurationSource {
  MAIL_CATALOG: D1Database;
}

/** The configuration this isolate compiled last. A rule set never changes once written, so
 * it holds for as long as its set is the newest. `database` keeps two catalogs apart. */
let compiled: { database: D1Database; configuration: DispatchConfiguration } | undefined;

/** The newest rule set in D1, checked and compiled; null when none is stored. Every call
 * asks D1 which set is the newest, and only another one than the last is read and compiled.
 * The result is shared and frozen. */
export async function loadDispatchConfiguration(
  env: DispatchConfigurationSource,
): Promise<DispatchConfiguration | null> {
  const database = env.MAIL_CATALOG;
  let stored;
  try {
    if (compiled?.database === database) {
      const { configuration } = compiled;
      const newest = await newestRuleSet(database);
      if (
        newest?.id === configuration.stored.id &&
        newest.createdAt === configuration.stored.createdAt
      )
        return configuration;
    }
    stored = await readRuleSet(database);
  } catch {
    throw new DispatchConfigurationUnavailableError();
  }
  if (!stored) return null;
  const configuration = await compileRuleSet(stored);
  compiled = { database, configuration };
  return configuration;
}

/**
 * The readable labels of the active rules by rule ID, for the screens that name the rule
 * that decided (docs/web-client.md, "Outcome"). A label decides nothing, so the rest of the
 * rule set is neither read nor checked here; a label the pattern refuses is left out. When
 * they cannot be read there are none, and the screens name those rules by their IDs.
 */
export async function readRuleLabels(
  env: DispatchConfigurationSource,
): Promise<Map<string, string>> {
  // The screens wait for it, so a slow read gives up and they show the IDs.
  return withFallbackTimeout(readLabels(env), RULE_LABELS_WAIT_MS, () => new Map());
}
/** How long a screen waits for the rules' labels. */
const RULE_LABELS_WAIT_MS = 1000;
async function readLabels(env: DispatchConfigurationSource): Promise<Map<string, string>> {
  try {
    const { results } = await env.MAIL_CATALOG.withSession("first-primary")
      .prepare(`SELECT rule_id,label FROM routing_rules
        WHERE rule_set_id=(SELECT max(id) FROM routing_rule_sets) AND label IS NOT NULL`)
      .all<{ rule_id: string; label: string }>();
    return new Map(
      results.flatMap((rule) =>
        v.is(routingLabelSchema, rule.label) ? [[rule.rule_id, rule.label] as const] : [],
      ),
    );
  } catch (error) {
    // The log gets the error's name only, never the configuration.
    console.error(
      JSON.stringify({
        event: "rule_labels_read_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return new Map();
  }
}

/** The rules, owners and fallback as `compileShadowRouter` reads them. */
function routerConfiguration(set: StoredRuleSet) {
  return {
    schemaVersion: 1,
    adoptions: set.owners.map((owner) => ({
      pluginId: owner.pluginId,
      ref: owner.ref,
      priority: owner.priority,
      enabled: owner.enabled,
    })),
    rules: set.rules.map((rule) => ({
      id: rule.id,
      priority: rule.priority,
      match: rule.match,
      ...(rule.outcome !== undefined ? { outcome: rule.outcome } : {}),
      ...(rule.category !== undefined ? { category: rule.category } : {}),
      ...(rule.urgent !== undefined ? { urgent: rule.urgent } : {}),
      ...(rule.label !== undefined ? { label: rule.label } : {}),
      ...(rule.push !== undefined ? { push: rule.push } : {}),
      ...(rule.spam !== undefined ? { spam: rule.spam } : {}),
      ...(rule.expiresAt !== undefined
        ? { expiresAt: new Date(rule.expiresAt).toISOString() }
        : {}),
    })),
    fallback: set.fallback,
  };
}

/**
 * The text whose SHA-256 names a rule set in `routing_dispatch_control`, and that of its
 * destination. Changing one byte of it for the set in force would stop dispatch as `stale`
 * until the next rule change, so it keeps the shape and key order of the private R2 object
 * that held the configuration until ADR 0020: the rules as a JSON string inside the JSON,
 * and the list of fields granted to a destination, always empty for a webhook.
 */
export function digestInput(set: StoredRuleSet) {
  const destination = set.destination && {
    id: set.destination.id,
    adapter: {
      kind: set.destination.adapter.kind,
      url: set.destination.adapter.url,
      authRef: set.destination.adapter.authRef,
      timeoutMs: set.destination.adapter.timeoutMs,
    },
    offerFields: [],
  };
  const configJson = JSON.stringify(routerConfiguration(set));
  return {
    configJson,
    destination: JSON.stringify(destination),
    configuration: JSON.stringify({
      schemaVersion: 1,
      revision: set.id,
      generation: set.generation,
      enabled: set.enabled,
      routing: {
        configJson,
        manifests: set.owners.map((owner) => ({ json: owner.manifestJson })),
      },
      destination,
      ...(set.notifyReceivedAfter !== null ? { notifyReceivedAfter: set.notifyReceivedAfter } : {}),
    }),
  };
}

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
/** Goes into what is frozen already too: its own fields may not be. */
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/** Checks a rule set, stored or about to be, and compiles it for dispatch. */
export async function compileRuleSet(stored: StoredRuleSet): Promise<DispatchConfiguration> {
  const input = digestInput(stored);
  if (
    bytes(input.configuration) > 256 * 1024 ||
    bytes(input.configJson) > ROUTING_LIMITS.configBytes
  )
    throw new RuleSetTooLargeError();
  v.assert(ruleSetSchema, stored);
  // Without a cutoff, configuring a destination would notify every held backlog source.
  if (stored.destination && stored.notifyReceivedAfter === null)
    throw new Error("Invalid dispatch configuration");
  const router = await compileShadowRouter(
    routerConfiguration(stored),
    stored.owners.map((owner) => ({ json: owner.manifestJson })),
  );
  const { adoptions } = router;
  // An enabled owner is offered what its pinned manifest asks for, through the binding
  // its `ref` names (ADR 0015). An observer is given its copies the same way (ADR 0031).
  const adopted = (mode: "exclusive" | "observer"): DispatchOwner[] =>
    adoptions.flatMap((adoption) =>
      adoption.enabled && adoption.mode === mode
        ? [
            {
              pluginId: adoption.pluginId,
              adapter: {
                kind: "rpc" as const,
                serviceRef: adoption.ref,
                timeoutMs: OWNER_TIMEOUT_MS,
              },
              offerFields: [...adoption.offerInputFields],
            },
          ]
        : [],
    );
  return deepFreeze({
    stored,
    router,
    adoptions,
    owners: adopted("exclusive"),
    observers: adopted("observer"),
    configurationSha256: await dispatchDigest(input.configuration),
    destinationSha256: await dispatchDigest(input.destination),
  });
}
export interface DispatchOwner {
  pluginId: string;
  adapter: { kind: "rpc"; serviceRef: string; timeoutMs: number };
  offerFields: OfferField[];
}
/** A rule set as dispatch runs it. */
export interface DispatchConfiguration {
  /** The rule set; its `id` is the dispatch revision. */
  readonly stored: StoredRuleSet;
  readonly router: ShadowRouter;
  readonly adoptions: readonly RoutingAdoption[];
  /** The enabled exclusive owners. */
  readonly owners: readonly DispatchOwner[];
  /** The enabled observers, which routing never consults (src/routing/mail-observers.ts). */
  readonly observers: readonly DispatchOwner[];
  readonly configurationSha256: string;
  readonly destinationSha256: string;
}
