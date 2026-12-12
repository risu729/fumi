import * as v from "valibot";
import { BoundedObjectReadError, boundedObjectText } from "./model-request.ts";
import type { MailPrincipal } from "./principal.ts";
import { readRoutingConfig } from "./routing.ts";
import {
  artifactJson,
  policyJson,
  policyStatement,
  readPolicy,
  readRuleSet,
  ruleSetFromArtifact,
  ruleSetStatements,
  type StoredPolicy,
} from "./routing-config-store.ts";
import {
  DispatchConfigurationUnavailableError,
  loadR2DispatchConfiguration,
  parseDispatchArtifact,
} from "./routing-dispatch-config.ts";
import { POLICY_BYTES, ROUTING_POLICY_KEY, routingPolicyConfigSchema } from "./routing-policy.ts";

/**
 * Copy the R2 routing configuration and classifier policy into D1, once (ADR 0020,
 * migration step 2). The rule set keeps the artifact's revision, generation, destination
 * and owner manifest bytes. Its configuration hash is the hash of the rows' shape, so the
 * same batch moves the control row of that revision to the new hash; a pass that read the
 * R2 artifact just before fails its claim fence and retries at the next pass. Nothing is
 * written unless the rows describe exactly what the R2 object holds.
 */
export type ImportCode =
  | "configuration_unavailable"
  | "configuration_invalid"
  | "import_mismatch"
  | "import_conflict";
export class ImportError extends Error {
  readonly code: ImportCode;
  constructor(code: ImportCode) {
    super(code);
    this.code = code;
  }
}

interface ImportEnvironment {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_CATALOG: D1Database;
}

/** What a dispatch configuration decides, independent of key and list order. */
function content(artifact: Awaited<ReturnType<typeof parseDispatchArtifact>>["artifact"]) {
  const config = readRoutingConfig(artifact.routing.configJson);
  return JSON.stringify({
    revision: artifact.revision,
    generation: artifact.generation,
    enabled: artifact.enabled,
    destination: artifact.destination,
    notifyReceivedAfter: artifact.notifyReceivedAfter ?? null,
    fallback: config.fallback,
    rules: config.rules,
    adoptions: [...config.adoptions].sort((a, b) => (a.pluginId < b.pluginId ? -1 : 1)),
    manifests: artifact.routing.manifests.map((entry) => entry.json).sort(),
  });
}

/** Every check of the rule set import, before anything is written. */
async function planRuleSet(env: ImportEnvironment, principal: MailPrincipal, now: number) {
  let existing;
  try {
    existing = await readRuleSet(env.MAIL_CATALOG);
  } catch {
    throw new ImportError("configuration_unavailable");
  }
  if (existing)
    return { result: { status: "already_imported" as const, rule_set_id: existing.id } };
  let r2;
  try {
    r2 = await loadR2DispatchConfiguration(env.MAIL_ARCHIVE);
  } catch (error) {
    throw new ImportError(
      error instanceof DispatchConfigurationUnavailableError
        ? "configuration_unavailable"
        : "configuration_invalid",
    );
  }
  if (!r2) return { result: { status: "absent" as const, rule_set_id: null } };
  let set, rows;
  try {
    set = ruleSetFromArtifact(r2.artifact, {
      createdAt: now,
      createdBy: principal.id,
      operation: "import",
      ruleId: null,
      rolledBackTo: null,
    });
    // D1 stores each column as UTF-8: text that does not survive it (an unpaired
    // surrogate) would read back as other text under another hash.
    JSON.stringify(set, (_key, value: unknown) => {
      if (typeof value === "string" && !value.isWellFormed())
        throw new Error("Text D1 cannot store");
      return value;
    });
    rows = await parseDispatchArtifact(artifactJson(set));
  } catch {
    // For example a pinned manifest that no adoption names, which rows cannot hold.
    throw new ImportError("import_mismatch");
  }
  if (
    rows.destinationSha256 !== r2.destinationSha256 ||
    content(rows.artifact) !== content(r2.artifact)
  )
    throw new ImportError("import_mismatch");
  return { set, r2, rows };
}

/**
 * Write the planned rule set. The control row must be at this revision under the R2 hash,
 * that is dispatch is active on the artifact being imported, and the same batch moves it
 * to the hash of the rows. An absent row, or one still at an older revision, is refused:
 * a pass that read the R2 artifact before the import could then seed or activate the row
 * under the R2 hash after it, and every later pass would find the D1 configuration stale.
 */
async function writeRuleSet(
  env: ImportEnvironment,
  plan: Exclude<Awaited<ReturnType<typeof planRuleSet>>, { result: unknown }>,
) {
  const { set, r2, rows } = plan;
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const fence = {
    sql: "EXISTS(SELECT 1 FROM routing_dispatch_control WHERE id=1 AND revision=? AND configuration_sha256=?)",
    binds: [set.id, r2.configurationSha256],
  };
  try {
    await db.batch([
      ...ruleSetStatements(db, set, null, fence),
      db
        .prepare(
          "UPDATE routing_dispatch_control SET configuration_sha256=? WHERE id=1 AND revision=? AND configuration_sha256=?",
        )
        .bind(rows.configurationSha256, set.id, r2.configurationSha256),
    ]);
  } catch {
    // Also a storage error after which the write may have landed: calling again returns
    // already_imported if it did.
    throw new ImportError("import_conflict");
  }
  return {
    status: "imported" as const,
    rule_set_id: set.id,
    previous_configuration_sha256: r2.configurationSha256,
    configuration_sha256: rows.configurationSha256,
  };
}

/** Every check of the policy import, before anything is written. */
async function planPolicy(env: ImportEnvironment, principal: MailPrincipal, now: number) {
  let existing;
  try {
    existing = await readPolicy(env.MAIL_CATALOG);
  } catch {
    throw new ImportError("configuration_unavailable");
  }
  if (existing) return { result: { status: "already_imported" as const, policy_id: existing.id } };
  let loaded;
  try {
    loaded = await boundedObjectText(env.MAIL_ARCHIVE, ROUTING_POLICY_KEY, POLICY_BYTES);
  } catch (error) {
    throw new ImportError(
      error instanceof BoundedObjectReadError
        ? "configuration_invalid"
        : "configuration_unavailable",
    );
  }
  if (!loaded) return { result: { status: "absent" as const, policy_id: null } };
  let config;
  try {
    config = v.parse(routingPolicyConfigSchema, JSON.parse(loaded.input.text) as unknown);
  } catch {
    throw new ImportError("configuration_invalid");
  }
  const policy: StoredPolicy = {
    id: 1,
    createdAt: now,
    createdBy: principal.id,
    operation: "import",
    rolledBackTo: null,
    enabled: config.enabled,
    provider: config.provider,
    model: config.model,
    instructions: config.instructions,
    minimumConfidence: config.minimumConfidence,
    maxCallsPerDay: config.maxCallsPerDay,
    allowModelIgnore: config.allowModelIgnore,
    linkSelectionEnabled: config.linkSelection?.enabled ?? null,
  };
  // D1 would store an unpaired surrogate as U+FFFD: another policy under another hash.
  if (!policy.instructions.isWellFormed()) throw new ImportError("import_mismatch");
  const text = policyJson(policy);
  // The reader refuses a row whose text is over the bound, which would hold the classifier.
  if (new TextEncoder().encode(text).byteLength > POLICY_BYTES)
    throw new ImportError("import_mismatch");
  const again = v.safeParse(routingPolicyConfigSchema, JSON.parse(text) as unknown);
  if (!again.success || JSON.stringify(again.output) !== JSON.stringify(config))
    throw new ImportError("import_mismatch");
  return { policy };
}

async function writePolicy(env: ImportEnvironment, policy: StoredPolicy) {
  const db = env.MAIL_CATALOG.withSession("first-primary");
  try {
    await db.batch([policyStatement(db, policy, null)]);
  } catch {
    throw new ImportError("import_conflict");
  }
  return { status: "imported" as const, policy_id: policy.id };
}

function logImport(
  principal: MailPrincipal,
  ruleSet: { status: string; rule_set_id: number | null } | { error: ImportCode } | null,
  policy: { status: string; policy_id: number | null } | { error: ImportCode } | null,
) {
  // Who imported which revision and when; never the rules, the destination or the prompt.
  console.log(
    JSON.stringify({
      event: "routing_configuration_import",
      principal_id: principal.id,
      rule_set: ruleSet && ("error" in ruleSet ? ruleSet.error : ruleSet.status),
      rule_set_id: ruleSet && "rule_set_id" in ruleSet ? ruleSet.rule_set_id : null,
      policy: policy && ("error" in policy ? policy.error : policy.status),
      policy_id: policy && "policy_id" in policy ? policy.policy_id : null,
    }),
  );
}

export async function importRoutingConfiguration(
  env: ImportEnvironment,
  principal: MailPrincipal,
  now = Date.now(),
) {
  // Both parts are checked before either is written, so a refused policy leaves the
  // rule set unwritten too.
  let ruleSetPlan, policyPlan;
  try {
    ruleSetPlan = await planRuleSet(env, principal, now);
  } catch (error) {
    if (error instanceof ImportError) logImport(principal, { error: error.code }, null);
    throw error;
  }
  try {
    policyPlan = await planPolicy(env, principal, now);
  } catch (error) {
    if (error instanceof ImportError) logImport(principal, null, { error: error.code });
    throw error;
  }
  let ruleSet;
  try {
    ruleSet = "result" in ruleSetPlan ? ruleSetPlan.result : await writeRuleSet(env, ruleSetPlan);
  } catch (error) {
    if (error instanceof ImportError) logImport(principal, { error: error.code }, null);
    throw error;
  }
  let policy;
  try {
    policy = "result" in policyPlan ? policyPlan.result : await writePolicy(env, policyPlan.policy);
  } catch (error) {
    // The rule set is written by now: record it with the policy's refusal.
    if (error instanceof ImportError) logImport(principal, ruleSet, { error: error.code });
    throw error;
  }
  logImport(principal, ruleSet, policy);
  return {
    rule_set: ruleSet,
    policy,
    imported_by: principal.id,
    imported_at: new Date(now).toISOString(),
  };
}
