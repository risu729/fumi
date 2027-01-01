import type { MailPrincipal } from "../shared/principal.ts";
import { type RoutingRule, ROUTING_LIMITS, suppressesPushOnlyRules } from "./routing.ts";
import {
  artifactJson,
  readRuleSet,
  ruleSetStatements,
  type StoredRule,
  type StoredRuleSet,
} from "./routing-config-store.ts";
import * as v from "valibot";
import { instant, parseDispatchArtifact } from "./routing-dispatch-config.ts";
import { observeRoutingDispatch } from "./routing-dispatch-control.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "./routing-dispatch-transport.ts";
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
    ...(rule.outcome !== undefined ? { outcome: rule.outcome } : {}),
    ...(rule.category !== undefined ? { category: rule.category } : {}),
    ...(rule.urgent !== undefined ? { urgent: rule.urgent } : {}),
    ...(rule.label !== undefined ? { label: rule.label } : {}),
    ...(rule.push ? { push: true } : {}),
    ...(rule.spam ? { spam: true } : {}),
    ...(rule.expiresAt !== undefined ? { expiresAt: Date.parse(rule.expiresAt) } : {}),
    addedAt,
    changedAt,
  };
}
const publicRule = (rule: StoredRule): RoutingRule => {
  const { addedAt: _added, changedAt: _changed, expiresAt, ...fields } = rule;
  return normalized({
    ...fields,
    ...(expiresAt !== undefined ? { expiresAt: new Date(expiresAt).toISOString() } : {}),
  });
};

/** A new expiry must be a real instant later than now: one that has passed would never
 * apply (fumi#500). */
function checkExpiry(rule: RoutingRule, now: number) {
  if (rule.expiresAt === undefined) return;
  if (!v.is(instant, rule.expiresAt))
    throw new RuleChangeError("invalid_arguments", "rule.expires_at");
  if (Date.parse(rule.expiresAt) <= now)
    throw new RuleChangeError("rule_expiry_past", "rule.expires_at");
}

/** The next rule set: `current` with the change applied, as id `current.id + 1`, with
 * rules in the order `readRuleSet` returns them (priority, then ID), so its hash is the
 * hash of the stored rows. IDs are ASCII, where JavaScript and SQLite order alike. */
async function nextRuleSet(
  database: D1Database,
  current: StoredRuleSet,
  change: RuleSetChange,
  principal: MailPrincipal,
  now: number,
): Promise<StoredRuleSet> {
  const next = await buildRuleSet(database, current, change, principal, now);
  return {
    ...next,
    rules: [...next.rules].sort(
      (a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    ),
  };
}

async function buildRuleSet(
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
      checkExpiry(rule, now);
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
      // An expiry the rule already has may stay as it is, passed or not: the rule's other
      // fields can still be changed (for example its label before it is retired).
      if (rule.expiresAt !== publicRule(before).expiresAt) checkExpiry(rule, now);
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
      // A rule the rollback changes or brings back counts as changed (and added) now.
      const liveRules = new Map(current.rules.map((rule) => [rule.id, rule]));
      return {
        ...next,
        rolledBackTo: target.id,
        fallback: target.fallback,
        rules: target.rules.map((rule) => {
          const live = liveRules.get(rule.id);
          if (!live) return { ...rule, addedAt: now, changedAt: now };
          if (JSON.stringify(publicRule(live)) === JSON.stringify(publicRule(rule)))
            return { ...live };
          return { ...rule, addedAt: live.addedAt, changedAt: now };
        }),
      };
    }
    case "settings": {
      if (change.notifyReceivedAfter !== undefined && !v.is(instant, change.notifyReceivedAfter))
        throw new RuleChangeError("invalid_arguments", "notify_received_after");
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

/** After a failed insert: returns when this call's own set is stored (the batch
 * committed and then threw), otherwise throws the matching code. A set counts as this
 * call's only when its whole content matches, so a concurrent change by the same
 * principal in the same millisecond is still reported as a conflict. */
async function failedInsert(
  database: D1Database,
  current: StoredRuleSet,
  next: StoredRuleSet,
  disableOnly: boolean,
) {
  let written, newest, uncertain;
  try {
    written = await readRuleSet(database, next.id);
    const db = database.withSession("first-primary");
    newest = await db
      .prepare("SELECT max(id) AS id FROM routing_rule_sets")
      .first<{ id: number | null }>();
    uncertain = await db
      .prepare("SELECT count(*) AS n FROM routing_dispatch_outbox WHERE state='uncertain'")
      .first<{ n: number }>();
  } catch {
    throw new RuleChangeError("configuration_unavailable");
  }
  if (
    written &&
    written.createdBy === next.createdBy &&
    written.createdAt === next.createdAt &&
    written.operation === next.operation &&
    written.ruleId === next.ruleId &&
    written.rolledBackTo === next.rolledBackTo &&
    artifactJson(written) === artifactJson(next)
  )
    return;
  if (written || newest?.id !== current.id)
    throw new RuleChangeError("configuration_conflict", "expected_rule_set_id");
  if (!disableOnly && (uncertain?.n ?? 0) > 0) throw new RuleChangeError("dispatch_uncertain");
  throw new RuleChangeError("configuration_unavailable");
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
  // No rule set is stored: nothing is dispatched and there is nothing to change.
  if (!current) throw new RuleChangeError("configuration_absent");
  if (current.id !== change.expectedRuleSetId)
    throw new RuleChangeError("configuration_conflict", "expected_rule_set_id");
  // Refused since an uncertain row, which waits for a manual receipt, kept dispatch closed
  // behind a new set. It no longer does (docs/routing-dispatch.md#changing-rules-over-mcp).
  // Turning dispatch off stays possible.
  const disableOnly =
    change.operation === "settings" &&
    change.enabled === false &&
    change.fallback === undefined &&
    change.notifyReceivedAfter === undefined;
  if ((uncertain?.n ?? 0) > 0 && !disableOnly) throw new RuleChangeError("dispatch_uncertain");
  let next;
  try {
    next = await nextRuleSet(env.MAIL_CATALOG, current, change, principal, now);
  } catch (error) {
    if (error instanceof RuleChangeError) throw error;
    throw new RuleChangeError("configuration_unavailable");
  }
  const json = artifactJson(next);
  // Both byte bounds of the loader: the whole artifact, and the routing configuration
  // inside it (`ROUTING_LIMITS.configBytes`), so a set of long rules gets the size error
  // rather than configuration_invalid.
  const encoder = new TextEncoder();
  const { configJson } = (JSON.parse(json) as { routing: { configJson: string } }).routing;
  if (
    encoder.encode(json).byteLength > 256 * 1024 ||
    encoder.encode(configJson).byteLength > ROUTING_LIMITS.configBytes
  )
    throw new RuleChangeError("configuration_too_large", "rule");
  let parsed;
  try {
    parsed = await parseDispatchArtifact(json);
  } catch {
    throw new RuleChangeError("configuration_invalid");
  }
  // The same condition holds at the insert: a row that turned uncertain since the check
  // fails the batch.
  const fence = disableOnly
    ? undefined
    : {
        sql: "NOT EXISTS(SELECT 1 FROM routing_dispatch_outbox WHERE state='uncertain')",
        binds: [],
      };
  try {
    await db.batch(ruleSetStatements(db, next, current.id, fence));
  } catch {
    await failedInsert(env.MAIL_CATALOG, current, next, disableOnly);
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
    ...("rule" in change
      ? { suppresses_push_only_rules: suppressesPushOnlyRules(change.rule) }
      : {}),
    rule_set_id: next.id,
    previous_rule_set_id: current.id,
    rolled_back_to: next.rolledBackTo,
    // The router's hash, as list_routing_rules shows it.
    configuration_sha256: parsed.router.configurationSha256,
    changed_by: principal.id,
    changed_at: new Date(now).toISOString(),
    rule_count: next.rules.length,
    dispatch,
  };
}
