import * as v from "valibot";
import { compileShadowRouter, readRoutingConfig } from "./routing.ts";
import { notificationAdapterSchema, dispatchDigest, readDispatchBytes } from "./plugin-offer.ts";
import { artifactJson, readRuleSet } from "./routing-config-store.ts";

export const DISPATCH_CONFIG_KEY = "config/routing-dispatch-v1.json";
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
/** Offer fields that only an exclusive owner may be granted (ADR 0014). */
export const OWNER_ONLY_FIELDS = ["signIn", "authenticatedDomain"] as const;
const id = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
const positive = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const grant = v.pipe(
  v.array(offerFieldSchema),
  v.maxLength(9),
  v.check((fields) => new Set(fields).size === fields.length),
);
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
    configJson: v.pipe(v.string(), v.maxLength(64 * 1024)),
    manifests: v.pipe(
      v.array(v.strictObject({ json: v.pipe(v.string(), v.maxLength(8192)) })),
      v.maxLength(16),
    ),
  }),
  destination: v.nullable(
    v.strictObject({ id, adapter: notificationAdapterSchema, offerFields: grant }),
  ),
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

/** Where the dispatch configuration is read from: D1 once a rule set is stored there
 * (ADR 0020), and until then the R2 object. */
export interface DispatchConfigurationSource {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_CATALOG: D1Database;
}

/** The newest rule set in D1, else the R2 artifact; null when neither exists. */
export async function loadDispatchConfiguration(env: DispatchConfigurationSource) {
  let stored;
  try {
    stored = await readRuleSet(env.MAIL_CATALOG);
  } catch {
    throw new DispatchConfigurationUnavailableError();
  }
  if (stored)
    return {
      ...(await parseDispatchArtifact(artifactJson(stored))),
      uploaded: new Date(stored.createdAt),
      /** D1: the next revision is written as a new rule set, never on an etag. */
      etag: null,
      stored,
    };
  return loadR2DispatchConfiguration(env.MAIL_ARCHIVE);
}

/** The R2 artifact alone: the source before the import, and the import's input. */
export async function loadR2DispatchConfiguration(bucket: R2Bucket) {
  let object: R2ObjectBody | null;
  try {
    object = await bucket.get(DISPATCH_CONFIG_KEY);
  } catch {
    throw new DispatchConfigurationUnavailableError();
  }
  if (!object) return null;
  if (object.size > 256 * 1024) {
    await Promise.race([object.body.cancel().catch(() => undefined), Promise.resolve()]);
    throw new Error("Invalid dispatch configuration");
  }
  const json = await readDispatchBytes(object.body, 256 * 1024, 5000);
  return {
    ...(await parseDispatchArtifact(json)),
    uploaded: object.uploaded,
    /** For a conditional write of the next revision (ADR 0015). */
    etag: object.etag as string | null,
    stored: null,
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Map<string, string>>((resolve) => {
    timer = setTimeout(() => resolve(new Map()), RULE_LABELS_WAIT_MS);
  });
  try {
    return await Promise.race([readLabels(env), late]);
  } finally {
    clearTimeout(timer);
  }
}
/** How long a screen waits for the rules' labels. */
const RULE_LABELS_WAIT_MS = 1000;
async function readLabels(env: DispatchConfigurationSource): Promise<Map<string, string>> {
  try {
    const stored = await readRuleSet(env.MAIL_CATALOG);
    if (stored) {
      // The same validation as the R2 artifact's rules: a label the pattern refuses is
      // never shown.
      const artifact = JSON.parse(artifactJson(stored)) as { routing: { configJson: string } };
      const { rules } = readRoutingConfig(artifact.routing.configJson);
      return new Map(rules.flatMap((rule) => (rule.label ? [[rule.id, rule.label] as const] : [])));
    }
    const object = await env.MAIL_ARCHIVE.get(DISPATCH_CONFIG_KEY);
    if (!object) return new Map();
    const json = await readDispatchBytes(object.body, 256 * 1024, 5000);
    const artifact = v.parse(artifactSchema, JSON.parse(json) as unknown);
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
  // its `ref` names (ADR 0015).
  const owners: DispatchOwner[] = adoptions.flatMap((adoption) =>
    adoption.enabled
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
  // A generic webhook carries identifiers and classification only; its receiver
  // reads mail through fumi's MCP tools (ADR 0003).
  if (
    artifact.destination?.adapter.kind === "webhook" &&
    artifact.destination.offerFields.length > 0
  )
    throw new Error("Invalid dispatch configuration");
  // Codes, sign-in links and the authenticated domain go only to an exclusive owner,
  // never into a notification (ADR 0014).
  if (
    artifact.destination?.offerFields.some((field) =>
      (OWNER_ONLY_FIELDS as readonly string[]).includes(field),
    )
  )
    throw new Error("Invalid dispatch configuration");
  const configurationSha256 = await dispatchDigest(JSON.stringify(artifact));
  const destinationSha256 = await dispatchDigest(JSON.stringify(artifact.destination));
  return {
    artifact,
    router,
    adoptions,
    owners,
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
