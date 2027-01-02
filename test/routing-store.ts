import { env } from "cloudflare:workers";
import {
  policyStatements,
  readPolicy,
  readRuleSet,
  ruleSetStatements,
  type StoredPolicy,
  type StoredRule,
  type StoredRuleSet,
} from "../src/routing/routing-config-store.ts";
import { compileRuleSet } from "../src/routing/routing-dispatch-config.ts";
import type { RoutingConfig } from "../src/routing/routing.ts";

/** A rule set as the tests write it: one object, with the rules, adoptions and fallback as
 * JSON text and the manifests beside them. */
interface RuleSetFixture {
  revision: number;
  generation: number;
  enabled: boolean;
  routing: { configJson: string; manifests: { json: string }[] };
  /** Without it, nothing is notified. */
  notifyReceivedAfter?: string | undefined;
}

/** The tables of the configuration, in the order in which rows may be deleted. */
export const ROUTING_CONFIGURATION_TABLES = [
  "routing_rule_versions",
  "routing_owner_versions",
  "routing_rule_sets",
  "routing_sender_note_version_ignores",
  "routing_sender_note_versions",
  "routing_policies",
] as const;

const byPriority = (a: { priority: number }, b: { priority: number }, idA: string, idB: string) =>
  a.priority - b.priority || (idA < idB ? -1 : idA > idB ? 1 : 0);

/** The fixture as the rows `readRuleSet` returns. */
export function fixtureRuleSet(
  fixture: RuleSetFixture,
  createdBy = "service:synthetic-operator",
): StoredRuleSet {
  const config = JSON.parse(fixture.routing.configJson) as RoutingConfig;
  const manifests = new Map(
    fixture.routing.manifests.map(({ json }) => [
      (JSON.parse(json) as { pluginId: string }).pluginId,
      json,
    ]),
  );
  return {
    id: fixture.revision,
    createdAt: nextTime(),
    createdBy,
    operation: "import",
    ruleId: null,
    rolledBackTo: null,
    enabled: fixture.enabled,
    generation: fixture.generation,
    fallback: config.fallback,
    notifyReceivedAfter: fixture.notifyReceivedAfter ?? null,
    rules: config.rules
      .map(({ expiresAt, ...rule }) => ({
        ...(rule as Omit<StoredRule, "addedAt" | "changedAt">),
        ...(expiresAt !== undefined ? { expiresAt: Date.parse(expiresAt) } : {}),
        addedAt: null,
        changedAt: null,
      }))
      .sort((a, b) => byPriority(a, b, a.id, b.id)),
    owners: config.adoptions
      .map((adoption) => {
        const manifestJson = manifests.get(adoption.pluginId);
        if (manifestJson === undefined) throw new Error("Owner without a pinned manifest");
        return { ...adoption, manifestJson };
      })
      .sort((a, b) => byPriority(a, b, a.pluginId, b.pluginId)),
  };
}

/** A later time on each call, so that a set written over another with its id is a new one
 * to the isolate's compiled configuration, as it never happens in production. */
let lastTime = 0;
const nextTime = () => (lastTime = Math.max(Date.now(), lastTime + 1));

/**
 * Stores a rule set (ADR 0020) as id `revision`, replacing that id and any newer one, once
 * the dispatch loader accepts it.
 */
export async function storeRuleSet(
  fixture: unknown,
  createdBy?: string,
  database: D1Database = env.MAIL_CATALOG,
): Promise<StoredRuleSet> {
  const set = fixtureRuleSet(
    (typeof fixture === "string" ? JSON.parse(fixture) : fixture) as RuleSetFixture,
    createdBy,
  );
  await compileRuleSet(set);
  return insertRuleSet(set, database);
}

/** Stores a rule set without the dispatch loader's check, as rows the loader may refuse
 * (the tables check only their structure): for tests of what a reader does with them. */
export async function storeUncheckedRuleSet(
  fixture: RuleSetFixture,
  createdBy?: string,
  database: D1Database = env.MAIL_CATALOG,
): Promise<StoredRuleSet> {
  return insertRuleSet(fixtureRuleSet(fixture, createdBy), database);
}

async function insertRuleSet(set: StoredRuleSet, database: D1Database): Promise<StoredRuleSet> {
  const db = database.withSession("first-primary");
  const older = "(SELECT max(id) FROM routing_rule_sets WHERE id<?1)";
  await db.batch([
    ...["routing_rule_versions", "routing_owner_versions"].flatMap((table) => [
      db.prepare(`DELETE FROM ${table} WHERE first_rule_set_id>=?`).bind(set.id),
      db
        .prepare(`UPDATE ${table} SET last_rule_set_id=NULL WHERE last_rule_set_id>=${older}`)
        .bind(set.id),
    ]),
    db.prepare("DELETE FROM routing_rule_sets WHERE id>=?").bind(set.id),
  ]);
  await db.batch(ruleSetStatements(db, set, await readRuleSet(database)));
  return set;
}

/** Store `config` (the policy object's shape) as the next policy. */
export async function storePolicy(
  config: Record<string, unknown>,
  createdBy = "service:synthetic-operator",
  database: D1Database = env.MAIL_CATALOG,
): Promise<StoredPolicy> {
  const db = database.withSession("first-primary");
  const newest = await readPolicy(database);
  const linkSelection = config["linkSelection"] as { enabled: boolean } | undefined;
  const policy: StoredPolicy = {
    id: (newest?.id ?? 0) + 1,
    createdAt: Date.now(),
    createdBy,
    operation: newest ? "update" : "import",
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
  await db.batch(policyStatements(db, policy, newest));
  return policy;
}

/** Remove every stored rule set and policy. */
export async function clearRoutingConfiguration(database: D1Database = env.MAIL_CATALOG) {
  await database.batch(
    ROUTING_CONFIGURATION_TABLES.map((table) => database.prepare(`DELETE FROM ${table}`)),
  );
}
