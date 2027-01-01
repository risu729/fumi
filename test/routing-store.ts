import { env } from "cloudflare:workers";
import {
  policyStatements,
  ruleSetFromArtifact,
  ruleSetStatements,
  type StoredPolicy,
  type StoredRuleSet,
} from "../src/routing/routing-config-store.ts";
import { parseDispatchArtifact } from "../src/routing/routing-dispatch-config.ts";

/**
 * Test fixtures for the routing configuration in D1 (ADR 0020). `storeRuleSet` stands
 * in for what an R2 upload of the dispatch artifact used to be: it validates the
 * artifact with the dispatch loader and stores it as rule set `artifact.revision`,
 * replacing that id and any newer one, so a test can overwrite a revision as it once
 * overwrote the object.
 */
const TABLES = [
  "routing_destination_fields",
  "routing_rules",
  "routing_owners",
  "routing_rule_sets",
] as const;

export async function storeRuleSet(
  artifact: unknown,
  createdBy = "service:synthetic-operator",
  database: D1Database = env.MAIL_CATALOG,
): Promise<StoredRuleSet> {
  const parsed = await parseDispatchArtifact(
    typeof artifact === "string" ? artifact : JSON.stringify(artifact),
  );
  return insertRuleSet(parsed.artifact, createdBy, database);
}

/** Store `artifact` without the dispatch loader's check, as rows the loader may refuse
 * (the tables check only their structure): for tests of what a reader does with them. */
export async function storeUncheckedRuleSet(
  artifact: Parameters<typeof ruleSetFromArtifact>[0],
  createdBy = "service:synthetic-operator",
  database: D1Database = env.MAIL_CATALOG,
): Promise<StoredRuleSet> {
  return insertRuleSet(artifact, createdBy, database);
}

async function insertRuleSet(
  artifact: Parameters<typeof ruleSetFromArtifact>[0],
  createdBy: string,
  database: D1Database,
): Promise<StoredRuleSet> {
  const db = database.withSession("first-primary");
  const id = artifact.revision;
  await db.batch(
    TABLES.map((table) =>
      db
        .prepare(
          `DELETE FROM ${table} WHERE ${table === "routing_rule_sets" ? "id" : "rule_set_id"}>=?`,
        )
        .bind(id),
    ),
  );
  const newest = await db
    .prepare("SELECT max(id) AS id FROM routing_rule_sets")
    .first<{ id: number | null }>();
  const set = ruleSetFromArtifact(artifact, {
    createdAt: Date.now(),
    createdBy,
    operation: "import",
    ruleId: null,
    rolledBackTo: null,
  });
  await db.batch(ruleSetStatements(db, set, newest?.id ?? null));
  return set;
}

/** Store `config` (the policy object's shape) as the next policy. */
export async function storePolicy(
  config: Record<string, unknown>,
  createdBy = "service:synthetic-operator",
  database: D1Database = env.MAIL_CATALOG,
): Promise<StoredPolicy> {
  const db = database.withSession("first-primary");
  const newest = await db
    .prepare("SELECT max(id) AS id FROM routing_policies")
    .first<{ id: number | null }>();
  const linkSelection = config["linkSelection"] as { enabled: boolean } | undefined;
  const policy: StoredPolicy = {
    id: (newest?.id ?? 0) + 1,
    createdAt: Date.now(),
    createdBy,
    operation: newest?.id ? "update" : "import",
    rolledBackTo: null,
    enabled: config["enabled"] as boolean,
    provider: config["provider"] as "anthropic",
    model: config["model"] as string,
    instructions: config["instructions"] as string,
    minimumConfidence: config["minimumConfidence"] as number,
    maxCallsPerDay: config["maxCallsPerDay"] as number,
    allowModelIgnore: config["allowModelIgnore"] as boolean,
    allowSpamIgnore: config["allowSpamIgnore"] === true,
    closeCheckModel: (config["closeCheckModel"] as string | undefined) ?? null,
    linkSelectionEnabled: linkSelection ? linkSelection.enabled : null,
    // Notes in the policy object's shape: `expiresAt` as a `toISOString` instant.
    senderNotes: (
      (config["senderNotes"] as
        | (Omit<StoredPolicy["senderNotes"][number], "expiresAt"> & { expiresAt?: string })[]
        | undefined) ?? []
    ).map(({ expiresAt, ...note }) => ({
      ...note,
      ...(expiresAt !== undefined ? { expiresAt: Date.parse(expiresAt) } : {}),
    })),
  };
  await db.batch(policyStatements(db, policy, newest?.id ?? null));
  return policy;
}

/** Remove every stored rule set and policy. */
export async function clearRoutingConfiguration(database: D1Database = env.MAIL_CATALOG) {
  await database.batch(
    [...TABLES, "routing_sender_note_ignores", "routing_sender_notes", "routing_policies"].map(
      (table) => database.prepare(`DELETE FROM ${table}`),
    ),
  );
}
