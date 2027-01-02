import type { MailPrincipal } from "../shared/principal.ts";
import { type RoutingRule, ROUTING_LIMITS, suppressesPushOnlyRules } from "./routing.ts";
import {
  readRuleSet,
  ruleSetStatements,
  type StoredRule,
  type StoredRuleSet,
} from "./routing-config-store.ts";
import * as v from "valibot";
import {
  compileRuleSet,
  digestInput,
  instant,
  RuleSetTooLargeError,
} from "./routing-dispatch-config.ts";
import { observeRoutingDispatch } from "./routing-dispatch-control.ts";
import type { RoutingDispatchEnvironment } from "./routing-dispatch-transport.ts";
import { checkRule, normalized, RuleChangeError } from "./routing-rule-changes.ts";
import { queueMessageSweep } from "../shared/mail-tasks.ts";

/**
 * Changes to the live routing rule set over MCP (ADR 0020 decision 2). Each change reads
 * the newest rule set, builds the whole next one with the change applied, checks it with
 * the dispatch loader, and inserts it as id `expected + 1` in one D1 batch; another
 * writer that came first makes the batch fail and nothing is written. Dispatch then
 * moves to the new set by the same observation step a dispatch pass runs, at once. Rules
 * and expressions are never logged.
 */
interface RulesChange {
  operation: "rules";
  expectedRuleSetId: number;
  add?: RoutingRule[] | undefined;
  /** Each whole, in place of the rule with its ID. */
  update?: RoutingRule[] | undefined;
  /** IDs. */
  remove?: string[] | undefined;
}
export type RuleSetChange =
  | RulesChange
  | { operation: "rollback"; expectedRuleSetId: number; toRuleSetId: number }
  | {
      operation: "settings";
      expectedRuleSetId: number;
      enabled?: boolean | undefined;
      fallback?: StoredRuleSet["fallback"] | undefined;
      notifyReceivedAfter?: string | null | undefined;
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
  if (!v.is(instant, rule.expiresAt)) throw new RuleChangeError("invalid_arguments", "expires_at");
  if (Date.parse(rule.expiresAt) <= now)
    throw new RuleChangeError("rule_expiry_past", "expires_at");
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

/** Runs the check of one rule of a call; its error names the rule and its place in the input. */
async function checking<T>(place: string, ruleId: string, check: () => T | Promise<T>) {
  try {
    return await check();
  } catch (error) {
    if (!(error instanceof RuleChangeError)) throw error;
    throw new RuleChangeError(
      error.code,
      error.path === null ? place : `${place}.${error.path}`,
      ruleId,
    );
  }
}

/** The rules with every change of the call applied, or the error of the first that fails. */
async function changedRules(current: StoredRule[], change: RulesChange, now: number) {
  const { add = [], update = [], remove = [] } = change;
  const named = [
    ...remove.map((id, index) => ({ id, place: `remove.${index}`, operation: "retire" as const })),
    ...update.map(({ id }, index) => ({
      id,
      place: `update.${index}`,
      operation: "update" as const,
    })),
    ...add.map(({ id }, index) => ({ id, place: `add.${index}`, operation: "propose" as const })),
  ];
  if (!named.length) throw new RuleChangeError("invalid_arguments");
  const seen = new Set<string>();
  for (const { id, place } of named) {
    // Two changes of one rule would depend on their order.
    if (seen.has(id)) throw new RuleChangeError("invalid_arguments", place, id);
    seen.add(id);
  }
  const rules = new Map(current.map((rule) => [rule.id, rule]));
  for (const { id, place, operation } of named)
    if (operation === "propose" ? rules.has(id) : !rules.has(id))
      throw new RuleChangeError(
        operation === "propose" ? "rule_id_exists" : "rule_not_found",
        place,
        id,
      );
  for (const id of remove) rules.delete(id);
  for (const [index, input] of update.entries()) {
    const before = rules.get(input.id)!;
    // oxlint-disable-next-line no-await-in-loop -- The error is that of the first rule that fails.
    const rule = await checking(`update.${index}`, input.id, async () => {
      const next = normalized(input);
      await checkRule(next);
      if (JSON.stringify(next) === JSON.stringify(publicRule(before)))
        throw new RuleChangeError("rule_unchanged");
      // An expiry the rule already has may stay as it is, passed or not: the rule's other
      // fields can still be changed (for example its label before it is removed).
      if (next.expiresAt !== publicRule(before).expiresAt) checkExpiry(next, now);
      return next;
    });
    rules.set(rule.id, stored(rule, before.addedAt, now));
  }
  for (const [index, input] of add.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- See the updates above.
    const rule = await checking(`add.${index}`, input.id, async () => {
      if (rules.size >= ROUTING_LIMITS.rules) throw new RuleChangeError("rule_limit_exceeded");
      const next = normalized(input);
      await checkRule(next);
      checkExpiry(next, now);
      return next;
    });
    rules.set(rule.id, stored(rule, now, now));
  }
  const [only, ...others] = named;
  return {
    rules: [...rules.values()],
    ...(others.length
      ? { operation: "change" as const, ruleId: null }
      : { operation: only!.operation, ruleId: only!.id }),
  };
}

async function buildRuleSet(
  database: D1Database,
  current: StoredRuleSet,
  change: RuleSetChange,
  principal: MailPrincipal,
  now: number,
): Promise<StoredRuleSet> {
  const next = {
    ...current,
    id: current.id + 1,
    createdAt: now,
    createdBy: principal.id,
    ruleId: null,
    rolledBackTo: null,
  };
  switch (change.operation) {
    case "rules":
      return { ...next, ...(await changedRules(current.rules, change, now)) };
    case "rollback": {
      let target;
      try {
        target = await readRuleSet(database, change.toRuleSetId);
      } catch {
        throw new RuleChangeError("configuration_unavailable");
      }
      if (!target) throw new RuleChangeError("rule_set_not_found", "to_rule_set_id");
      // Rules and fallback come back; owners, cutoff and generation stay.
      if (
        JSON.stringify([target.rules.map(publicRule), target.fallback]) ===
        JSON.stringify([current.rules.map(publicRule), current.fallback])
      )
        throw new RuleChangeError("configuration_unchanged", "to_rule_set_id");
      // A rule the rollback changes or brings back counts as changed (and added) now.
      const liveRules = new Map(current.rules.map((rule) => [rule.id, rule]));
      return {
        ...next,
        operation: "rollback",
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
      if (
        change.notifyReceivedAfter !== undefined &&
        !v.is(v.nullable(instant), change.notifyReceivedAfter)
      )
        throw new RuleChangeError("invalid_arguments", "notify_received_after");
      const settings = {
        enabled: change.enabled ?? current.enabled,
        fallback: change.fallback ?? current.fallback,
        // null turns notifications off.
        notifyReceivedAfter:
          change.notifyReceivedAfter === undefined
            ? current.notifyReceivedAfter
            : change.notifyReceivedAfter,
      };
      if (
        settings.enabled === current.enabled &&
        settings.fallback === current.fallback &&
        settings.notifyReceivedAfter === current.notifyReceivedAfter
      )
        throw new RuleChangeError("configuration_unchanged");
      return { ...next, operation: "settings", ...settings };
    }
  }
}

/** After a failed insert: returns when this call's own set is stored (the batch
 * committed and then threw), otherwise throws the matching code. A set counts as this
 * call's only when its whole content matches, so a concurrent change by the same
 * principal in the same millisecond is still reported as a conflict. */
async function failedInsert(database: D1Database, current: StoredRuleSet, next: StoredRuleSet) {
  let written, newest;
  try {
    written = await readRuleSet(database, next.id);
    newest = await database
      .withSession("first-primary")
      .prepare("SELECT max(id) AS id FROM routing_rule_sets")
      .first<{ id: number | null }>();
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
    digestInput(written).configuration === digestInput(next).configuration
  )
    return;
  if (written || newest?.id !== current.id)
    throw new RuleChangeError("configuration_conflict", "expected_rule_set_id");
  throw new RuleChangeError("configuration_unavailable");
}

/** The IDs of the rules a call changed, and those of them that hold back push-only rules. */
function changeSummary({ add = [], update = [], remove = [] }: RulesChange) {
  return {
    added: add.map((rule) => rule.id),
    updated: update.map((rule) => rule.id),
    removed: remove,
    suppresses_push_only_rules: [...add, ...update]
      .filter(suppressesPushOnlyRules)
      .map((rule) => rule.id),
  };
}

export async function changeRuleSet(
  env: RoutingDispatchEnvironment,
  principal: MailPrincipal,
  change: RuleSetChange,
  now = Date.now(),
) {
  let current;
  try {
    current = await readRuleSet(env.MAIL_CATALOG);
  } catch {
    throw new RuleChangeError("configuration_unavailable");
  }
  // No rule set is stored: nothing is dispatched and there is nothing to change.
  if (!current) throw new RuleChangeError("configuration_absent");
  if (current.id !== change.expectedRuleSetId)
    throw new RuleChangeError("configuration_conflict", "expected_rule_set_id");
  let next;
  try {
    next = await nextRuleSet(env.MAIL_CATALOG, current, change, principal, now);
  } catch (error) {
    if (error instanceof RuleChangeError) throw error;
    throw new RuleChangeError("configuration_unavailable");
  }
  let compiled;
  try {
    compiled = await compileRuleSet(next);
  } catch (error) {
    if (error instanceof RuleSetTooLargeError) throw new RuleChangeError("configuration_too_large");
    throw new RuleChangeError("configuration_invalid");
  }
  try {
    await env.MAIL_CATALOG.batch(ruleSetStatements(env.MAIL_CATALOG, next, current));
  } catch {
    await failedInsert(env.MAIL_CATALOG, current, next);
  }
  let dispatch: Awaited<ReturnType<typeof observeRoutingDispatch>> | "unknown";
  try {
    dispatch = await observeRoutingDispatch(env);
  } catch {
    // The set is stored; the sweep moves to it.
    dispatch = "unknown";
  }
  await queueMessageSweep(env);
  // Who changed which rule set and when; never the rules, their IDs or expressions.
  console.log(
    JSON.stringify({
      event: "routing_rule_set_change",
      operation: next.operation,
      principal_id: principal.id,
      rule_set_id: next.id,
      previous_rule_set_id: current.id,
      dispatch,
    }),
  );
  return {
    operation: next.operation,
    rule_id: next.ruleId,
    ...(change.operation === "rules" ? changeSummary(change) : {}),
    rule_set_id: next.id,
    previous_rule_set_id: current.id,
    rolled_back_to: next.rolledBackTo,
    // The router's hash, as list_routing_rules shows it.
    configuration_sha256: compiled.router.configurationSha256,
    changed_by: principal.id,
    changed_at: new Date(now).toISOString(),
    rule_count: next.rules.length,
    dispatch,
  };
}
