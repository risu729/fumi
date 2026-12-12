import type { MailPrincipal } from "./principal.ts";
import { type RoutingRule, ROUTING_LIMITS } from "./routing.ts";
import {
  artifactJson,
  readRuleSet,
  ruleSetStatements,
  type StoredRule,
  type StoredRuleSet,
} from "./routing-config-store.ts";
import { parseDispatchArtifact } from "./routing-dispatch-config.ts";
import {
  observeRoutingDispatch,
  type RoutingDispatchEnvironment,
  type RoutingDispatchRuntime,
} from "./routing-dispatch.ts";
import { checkRule, normalized, RuleChangeError } from "./routing-rule-changes.ts";

/**
 * Changes to the live routing rule set over MCP (ADR 0020 decision 2). Each change reads
 * the newest rule set, builds the whole next one with the change applied, checks it with
 * the dispatch loader, and inserts it as id `expected + 1` in one D1 batch; another
 * writer that came first makes the batch fail and nothing is written. Dispatch then
 * moves to the new set by the same observation step a dispatch pass runs. Rules,
 * expressions and destinations are never logged.
 */
type RuleFields = Omit<RoutingRule, "id">;
export type RuleSetChange =
  | { operation: "propose"; expectedRuleSetId: number; rule: RoutingRule }
  | { operation: "update"; expectedRuleSetId: number; ruleId: string; rule: RuleFields }
  | { operation: "retire"; expectedRuleSetId: number; ruleId: string }
  | { operation: "rollback"; expectedRuleSetId: number; toRuleSetId: number }
  | {
      operation: "settings";
      expectedRuleSetId: number;
      enabled?: boolean | undefined;
      fallback?: StoredRuleSet["fallback"] | undefined;
      notifyReceivedAfter?: string | undefined;
    };

function stored(rule: RoutingRule, addedAt: number | null, changedAt: number | null): StoredRule {
  return {
    id: rule.id,
    priority: rule.priority,
    match: rule.match,
    outcome: rule.outcome,
    ...(rule.category !== undefined ? { category: rule.category } : {}),
    ...(rule.urgent !== undefined ? { urgent: rule.urgent } : {}),
    ...(rule.label !== undefined ? { label: rule.label } : {}),
    addedAt,
    changedAt,
  };
}
const publicRule = (rule: StoredRule): RoutingRule => {
  const { addedAt: _added, changedAt: _changed, ...fields } = rule;
  return normalized(fields);
};

/** The next rule set: `current` with the change applied, as id `current.id + 1`. */
async function nextRuleSet(
  database: D1Database,
  current: StoredRuleSet,
  change: RuleSetChange,
  principal: MailPrincipal,
  now: number,
): Promise<StoredRuleSet> {
  const next: StoredRuleSet = {
    ...current,
    id: current.id + 1,
    createdAt: now,
    createdBy: principal.id,
    operation: change.operation,
    ruleId: null,
    rolledBackTo: null,
  };
  const rules = [...current.rules];
  switch (change.operation) {
    case "propose": {
      if (rules.some((rule) => rule.id === change.rule.id))
        throw new RuleChangeError("rule_id_exists", "rule.id");
      if (rules.length >= ROUTING_LIMITS.rules)
        throw new RuleChangeError("rule_limit_exceeded", "rule");
      const rule = normalized(change.rule);
      checkRule(rule);
      return { ...next, ruleId: rule.id, rules: [...rules, stored(rule, now, now)] };
    }
    case "update":
    case "retire": {
      const index = rules.findIndex((rule) => rule.id === change.ruleId);
      if (index < 0) throw new RuleChangeError("rule_not_found", "rule_id");
      if (change.operation === "retire") {
        rules.splice(index, 1);
        return { ...next, ruleId: change.ruleId, rules };
      }
      const rule = normalized({ ...change.rule, id: change.ruleId });
      checkRule(rule);
      const before = rules[index]!;
      if (JSON.stringify(rule) === JSON.stringify(publicRule(before)))
        throw new RuleChangeError("rule_unchanged", "rule");
      rules[index] = stored(rule, before.addedAt, now);
      return { ...next, ruleId: change.ruleId, rules };
    }
    case "rollback": {
      let target;
      try {
        target = await readRuleSet(database, change.toRuleSetId);
      } catch {
        throw new RuleChangeError("configuration_unavailable");
      }
      if (!target) throw new RuleChangeError("rule_set_not_found", "to_rule_set_id");
      // Rules and fallback come back; owners, destination, cutoff and generation stay.
      if (
        JSON.stringify([target.rules.map(publicRule), target.fallback]) ===
        JSON.stringify([current.rules.map(publicRule), current.fallback])
      )
        throw new RuleChangeError("configuration_unchanged", "to_rule_set_id");
      return {
        ...next,
        rolledBackTo: target.id,
        fallback: target.fallback,
        rules: target.rules.map((rule) => ({ ...rule })),
      };
    }
    case "settings": {
      const settings = {
        enabled: change.enabled ?? current.enabled,
        fallback: change.fallback ?? current.fallback,
        notifyReceivedAfter: change.notifyReceivedAfter ?? current.notifyReceivedAfter,
      };
      if (
        settings.enabled === current.enabled &&
        settings.fallback === current.fallback &&
        settings.notifyReceivedAfter === current.notifyReceivedAfter
      )
        throw new RuleChangeError("configuration_unchanged");
      return { ...next, ...settings };
    }
  }
}

export async function changeRuleSet(
  env: RoutingDispatchEnvironment,
  principal: MailPrincipal,
  change: RuleSetChange,
  now = Date.now(),
  runtime: RoutingDispatchRuntime = {},
) {
  const db = env.MAIL_CATALOG.withSession("first-primary");
  let current, uncertain;
  try {
    current = await readRuleSet(env.MAIL_CATALOG);
    uncertain = await db
      .prepare("SELECT count(*) AS n FROM routing_dispatch_outbox WHERE state='uncertain'")
      .first<{ n: number }>();
  } catch {
    throw new RuleChangeError("configuration_unavailable");
  }
  // Before the one-time import, the configuration is still the R2 object.
  if (!current) throw new RuleChangeError("configuration_absent");
  if (current.id !== change.expectedRuleSetId)
    throw new RuleChangeError("configuration_conflict", "expected_rule_set_id");
  // Moving to a new set waits until no row is in flight, and an uncertain row waits for
  // a manual receipt: a change now would leave dispatch closed behind it.
  if ((uncertain?.n ?? 0) > 0) throw new RuleChangeError("dispatch_uncertain");
  let next;
  try {
    next = await nextRuleSet(env.MAIL_CATALOG, current, change, principal, now);
  } catch (error) {
    if (error instanceof RuleChangeError) throw error;
    throw new RuleChangeError("configuration_unavailable");
  }
  const json = artifactJson(next);
  if (new TextEncoder().encode(json).byteLength > 256 * 1024)
    throw new RuleChangeError("configuration_too_large", "rule");
  let parsed;
  try {
    parsed = await parseDispatchArtifact(json);
  } catch {
    throw new RuleChangeError("configuration_invalid");
  }
  try {
    await db.batch(ruleSetStatements(db, next, current.id));
  } catch {
    // Another writer took the id first (or storage failed): calling list_routing_rules
    // shows which set is newest.
    throw new RuleChangeError("configuration_conflict", "expected_rule_set_id");
  }
  let dispatch: Awaited<ReturnType<typeof observeRoutingDispatch>> | "unknown";
  try {
    dispatch = await observeRoutingDispatch(env, runtime);
  } catch {
    // The set is stored; the next dispatch pass moves to it.
    dispatch = "unknown";
  }
  // Who changed which rule set and when; never the rules, their IDs or expressions.
  console.log(
    JSON.stringify({
      event: "routing_rule_set_change",
      operation: change.operation,
      principal_id: principal.id,
      rule_set_id: next.id,
      previous_rule_set_id: current.id,
      dispatch,
    }),
  );
  return {
    operation: change.operation,
    rule_id: next.ruleId,
    rule_set_id: next.id,
    previous_rule_set_id: current.id,
    rolled_back_to: next.rolledBackTo,
    configuration_sha256: parsed.configurationSha256,
    changed_by: principal.id,
    changed_at: new Date(now).toISOString(),
    rule_count: next.rules.length,
    dispatch,
  };
}
