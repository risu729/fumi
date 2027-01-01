import * as v from "valibot";
import { withFallbackTimeout } from "../shared/bounded-io.ts";
import { compileShadowRouter, readRoutingConfig, ROUTING_LIMITS } from "./routing.ts";
import { dispatchDigest, webhookAdapterSchema } from "./plugin-offer.ts";
import { artifactJson, readRuleSet } from "./routing-config-store.ts";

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
const artifactSchema = v.strictObject({
  schemaVersion: v.literal(1),
  revision: positive,
  generation: positive,
  enabled: v.boolean(),
  routing: v.strictObject({
    configJson: v.pipe(v.string(), v.maxLength(ROUTING_LIMITS.configBytes)),
    manifests: v.pipe(
      v.array(v.strictObject({ json: v.pipe(v.string(), v.maxLength(8192)) })),
      v.maxLength(16),
    ),
  }),
  /** Where notifications go: a signed webhook, which carries identifiers and the
   * classification only. Its receiver reads mail through fumi's MCP tools (ADR 0003). */
  destination: v.nullable(v.strictObject({ id, adapter: webhookAdapterSchema })),
  /** Mail received before this instant is never notified. */
  notifyReceivedAfter: v.optional(instant),
});
/** The RPC deadline of an owner (ADR 0015). */
export const OWNER_TIMEOUT_MS = 5000;

/** The dispatch artifact or its activation state could not be read from storage. */
export class DispatchConfigurationUnavailableError extends Error {
  constructor() {
    super("Dispatch configuration unavailable");
  }
}

/** Where the dispatch configuration is read from: the D1 rule set tables (ADR 0020). */
export interface DispatchConfigurationSource {
  MAIL_CATALOG: D1Database;
}

/** The newest rule set in D1; null when none is stored. */
export async function loadDispatchConfiguration(env: DispatchConfigurationSource) {
  let stored;
  try {
    stored = await readRuleSet(env.MAIL_CATALOG);
  } catch {
    throw new DispatchConfigurationUnavailableError();
  }
  if (!stored) return null;
  return {
    ...(await parseDispatchArtifact(artifactJson(stored))),
    uploaded: new Date(stored.createdAt),
    stored,
  };
}

/**
 * The readable labels of the active rules by rule ID, for the screens that name the rule
 * that decided (docs/web-client.md, "Outcome"). Read without compiling the rules: a
 * label decides nothing. A missing artifact, or one that cannot be read, gives none, and
 * the screens name those rules by their IDs.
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
    const stored = await readRuleSet(env.MAIL_CATALOG);
    if (!stored) return new Map();
    // The same validation as the dispatch loader's rules: a label the pattern refuses is
    // never shown.
    const artifact = JSON.parse(artifactJson(stored)) as { routing: { configJson: string } };
    const { rules } = readRoutingConfig(artifact.routing.configJson);
    return new Map(rules.flatMap((rule) => (rule.label ? [[rule.id, rule.label] as const] : [])));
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

/** Every check the loader makes, on artifact bytes that may not be stored yet. */
export async function parseDispatchArtifact(json: string) {
  if (new TextEncoder().encode(json).byteLength > 256 * 1024)
    throw new Error("Invalid dispatch configuration");
  const artifact = v.parse(artifactSchema, JSON.parse(json) as unknown);
  const router = await compileShadowRouter(artifact.routing.configJson, artifact.routing.manifests);
  const adoptions = router.adoptions;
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
  // Without a cutoff, configuring a destination would notify every held backlog source.
  if (artifact.destination && artifact.notifyReceivedAfter === undefined)
    throw new Error("Invalid dispatch configuration");
  // A destination had a list of granted fields until 2027-01, always empty for a webhook.
  // The digests keep it: another digest for the rule set in force, or for its destination
  // under the same generation, would stop dispatch as `stale`.
  const destination = artifact.destination && { ...artifact.destination, offerFields: [] };
  const configurationSha256 = await dispatchDigest(JSON.stringify({ ...artifact, destination }));
  const destinationSha256 = await dispatchDigest(JSON.stringify(destination));
  return {
    artifact,
    router,
    adoptions,
    /** The enabled exclusive owners. */
    owners: adopted("exclusive"),
    /** The enabled observers, which routing never consults (src/routing/mail-observers.ts). */
    observers: adopted("observer"),
    configurationSha256,
    destinationSha256,
    /** The bytes as stored, so a writer can change one field and keep the rest. */
    json,
  };
}
export interface DispatchOwner {
  pluginId: string;
  adapter: { kind: "rpc"; serviceRef: string; timeoutMs: number };
  offerFields: OfferField[];
}
export type DispatchConfiguration = NonNullable<
  Awaited<ReturnType<typeof loadDispatchConfiguration>>
>;
