import * as v from "valibot";
import { isValidRoutingRuleMatch, ROUTING_LIMITS, type RoutingRule } from "./routing.ts";
import {
  loadShadowConfiguration,
  parseShadowArtifact,
  ROUTING_CONFIG_KEY,
} from "./routing-shadow-runtime.ts";
import { readDispatchBytes } from "./plugin-offer.ts";

/**
 * The candidate (shadow) configuration `config/routing-shadow-v1.json` and its revision
 * records. Since ADR 0020 the MCP rule tools write the live rule set in D1
 * (`routing-rule-sets.ts`); only the owner manifest pass still pins manifests here, until
 * the candidate is removed. The rule checks and error codes are shared with the live
 * writer. Errors are fixed codes with a key path. Rule text is never logged.
 */
export const RULE_REVISION_PREFIX = "config/routing-shadow-revisions/";
const ARTIFACT_BYTES = 256 * 1024;
// The record embeds the artifact as a JSON string, whose escaping can double it.
const REVISION_BYTES = 1024 * 1024;
const uuid = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
);
const sha256 = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const ruleId = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
const time = v.pipe(v.string(), v.isoTimestamp());
const operationSchema = v.picklist(["propose", "update", "retire", "manifest"]);
const revisionSchema = v.strictObject({
  schemaVersion: v.literal(1),
  revisionId: uuid,
  previousRevisionId: v.nullable(uuid),
  previousConfigurationSha256: sha256,
  configurationSha256: sha256,
  operation: operationSchema,
  ruleId,
  principalId: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
  createdAt: time,
  // When each rule of this revision was added and last changed, carried forward
  // from the previous record. null: the change happened outside these tools.
  ruleTimes: v.pipe(
    v.array(v.strictObject({ id: ruleId, addedAt: v.nullable(time), changedAt: v.nullable(time) })),
    v.maxLength(ROUTING_LIMITS.rules),
  ),
  // The exact committed artifact, so earlier rule sets can be compared or restored.
  artifactJson: v.pipe(v.string(), v.maxLength(ARTIFACT_BYTES)),
});
export type RuleRevision = v.InferOutput<typeof revisionSchema>;
export type RuleChangeOperation = v.InferOutput<typeof operationSchema>;

export type RuleChangeCode =
  | "invalid_arguments"
  | "configuration_absent"
  | "configuration_unreadable"
  | "configuration_unavailable"
  | "configuration_conflict"
  | "configuration_too_large"
  | "configuration_invalid"
  | "rule_id_exists"
  | "rule_not_found"
  | "rule_unchanged"
  | "rule_limit_exceeded"
  | "rule_match_invalid"
  | "rule_category_not_allowed"
  | "rule_set_not_found"
  | "policy_not_found"
  | "configuration_unchanged"
  | "dispatch_uncertain";

/** A fixed code and the key path of the input it concerns, never a value. */
export class RuleChangeError extends Error {
  readonly code: RuleChangeCode;
  readonly path: string | null;
  constructor(code: RuleChangeCode, path: string | null = null) {
    super(code);
    this.code = code;
    this.path = path;
  }
}

/** Read the committed revision record the candidate names. No named record, an
 * absent object, or a record that is invalid or describes another revision or
 * configuration means no history, never a guessed one. A named record that storage
 * cannot return fails with `configuration_unavailable`: treating a transient error as
 * no history would start a new audit chain at the next change. */
export async function readRuleRevision(
  bucket: R2Bucket,
  metadata: Record<string, string>,
  configurationSha256: string,
): Promise<RuleRevision | null> {
  const id = metadata["revision_id"];
  if (!id || !v.is(uuid, id)) return null;
  let text;
  try {
    const object = await bucket.get(`${RULE_REVISION_PREFIX}${id}.json`);
    if (!object) return null;
    if (object.size > REVISION_BYTES) {
      await object.body.cancel().catch(() => undefined);
      return null;
    }
    text = await readDispatchBytes(object.body, REVISION_BYTES, 5000);
  } catch {
    throw new RuleChangeError("configuration_unavailable");
  }
  let parsed;
  try {
    parsed = v.safeParse(revisionSchema, JSON.parse(text) as unknown);
  } catch {
    return null;
  }
  if (
    !parsed.success ||
    parsed.output.revisionId !== id ||
    parsed.output.configurationSha256 !== configurationSha256
  )
    return null;
  return parsed.output;
}

export function normalized(rule: RoutingRule): RoutingRule {
  return {
    id: rule.id,
    priority: rule.priority,
    match: rule.match,
    outcome: rule.outcome,
    ...(rule.category !== undefined ? { category: rule.category } : {}),
    ...(rule.urgent !== undefined ? { urgent: rule.urgent } : {}),
    ...(rule.label !== undefined ? { label: rule.label } : {}),
    // false is no push: left out, so it is stored as NULL and changes no hash.
    ...(rule.push ? { push: true } : {}),
  };
}

export function checkRule(rule: RoutingRule) {
  if (rule.outcome !== "review") {
    if (rule.category !== undefined)
      throw new RuleChangeError("rule_category_not_allowed", "rule.category");
    if (rule.urgent !== undefined)
      throw new RuleChangeError("rule_category_not_allowed", "rule.urgent");
  }
  if (!isValidRoutingRuleMatch(rule.match))
    throw new RuleChangeError("rule_match_invalid", "rule.match");
}

type LoadedCandidate = NonNullable<Awaited<ReturnType<typeof loadShadowConfiguration>>>;

/** Write the revision record, then the candidate on the etag that was read. */
async function commitCandidate(
  bucket: R2Bucket,
  loaded: LoadedCandidate,
  change: {
    previousSha256: string;
    nextSha256: string;
    artifactJson: string;
    operation: RuleChangeOperation;
    id: string;
    principalId: string;
    at: string;
    ruleTimes: (times: Map<string, RuleRevision["ruleTimes"][number]>) => RuleRevision["ruleTimes"];
  },
) {
  const previous = await readRuleRevision(bucket, loaded.customMetadata, change.previousSha256);
  const times = new Map((previous?.ruleTimes ?? []).map((entry) => [entry.id, entry]));
  const revisionId = crypto.randomUUID();
  const record: RuleRevision = {
    schemaVersion: 1,
    revisionId,
    previousRevisionId: previous?.revisionId ?? null,
    previousConfigurationSha256: change.previousSha256,
    configurationSha256: change.nextSha256,
    operation: change.operation,
    ruleId: change.id,
    principalId: change.principalId,
    createdAt: change.at,
    ruleTimes: change.ruleTimes(times),
    artifactJson: change.artifactJson,
  };
  const recordKey = `${RULE_REVISION_PREFIX}${revisionId}.json`;
  try {
    // A record is committed only once the candidate names it; a record left by
    // a lost race is never referenced.
    await bucket.put(recordKey, JSON.stringify(record), {
      httpMetadata: { contentType: "application/json" },
    });
  } catch {
    throw new RuleChangeError("configuration_unavailable");
  }
  let written;
  try {
    written = await bucket.put(ROUTING_CONFIG_KEY, change.artifactJson, {
      onlyIf: { etagMatches: loaded.etag },
      httpMetadata: { contentType: "application/json" },
      customMetadata: { revision_id: revisionId, configuration_sha256: change.nextSha256 },
    });
  } catch {
    // The outcome is unknown; the record stays so a committed candidate keeps it.
    throw new RuleChangeError("configuration_unavailable");
  }
  if (!written) {
    await bucket.delete(recordKey).catch(() => undefined);
    throw new RuleChangeError("configuration_conflict", "expected_configuration_sha256");
  }
  return { revisionId, record };
}

/** The principal of a candidate change fumi makes itself (ADR 0015). */
export const OWNER_MANIFEST_PRINCIPAL = "system:owner-manifest";

/**
 * Pin an owner's manifest bytes in the candidate, as fumi does for the dispatch
 * artifact (ADR 0015): only the snapshot of that adopted owner changes, with a
 * revision record whose operation is `manifest` and whose `ruleId` is the plugin ID.
 * Returns false when the candidate is absent, does not adopt the owner, already pins
 * these bytes, or would be invalid with them.
 */
export async function pinCandidateManifest(
  bucket: R2Bucket,
  pluginId: string,
  json: string,
  now: Date,
): Promise<boolean> {
  let loaded;
  try {
    loaded = await loadShadowConfiguration(bucket);
  } catch {
    throw new RuleChangeError("configuration_unavailable");
  }
  if (!loaded) return false;
  if (!loaded.router.adoptions.some((adoption) => adoption.pluginId === pluginId)) return false;
  const index = loaded.artifact.manifests.findIndex(
    (entry) => (JSON.parse(entry.json) as { pluginId?: unknown }).pluginId === pluginId,
  );
  if (index < 0 || loaded.artifact.manifests[index]!.json === json) return false;
  const manifests = loaded.artifact.manifests.map((entry, at) => (at === index ? { json } : entry));
  const artifactJson = JSON.stringify({ ...loaded.artifact, manifests });
  let next;
  try {
    next = await parseShadowArtifact(artifactJson);
  } catch {
    return false;
  }
  await commitCandidate(bucket, loaded, {
    previousSha256: loaded.router.configurationSha256,
    nextSha256: next.router.configurationSha256,
    artifactJson,
    operation: "manifest",
    id: pluginId,
    principalId: OWNER_MANIFEST_PRINCIPAL,
    at: now.toISOString(),
    // The rules did not change: their times carry forward as they were.
    ruleTimes: (known) =>
      (JSON.parse(loaded.artifact.configJson) as { rules: { id: string }[] }).rules.map((rule) => ({
        id: rule.id,
        addedAt: known.get(rule.id)?.addedAt ?? null,
        changedAt: known.get(rule.id)?.changedAt ?? null,
      })),
  });
  return true;
}
