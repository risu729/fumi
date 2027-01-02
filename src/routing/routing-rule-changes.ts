import { isValidRoutingRuleMatch, type RoutingRule } from "./routing.ts";

/**
 * The rule checks and error codes shared by the live rule set writer
 * (`routing-rule-sets.ts`) and the policy writer (`routing-policy-changes.ts`). Errors
 * are fixed codes with a key path. Rule text is never logged.
 */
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
  | "rule_outcome_required"
  | "rule_expiry_past"
  | "rule_set_not_found"
  | "policy_not_found"
  | "configuration_unchanged";

/** A fixed code, the key path of the input it concerns and, where the input holds several
 * rules, the ID of the one it is about: never another value. */
export class RuleChangeError extends Error {
  readonly code: RuleChangeCode;
  readonly path: string | null;
  readonly ruleId: string | null;
  constructor(code: RuleChangeCode, path: string | null = null, ruleId: string | null = null) {
    super(code);
    this.code = code;
    this.path = path;
    this.ruleId = ruleId;
  }
}

export function normalized(rule: RoutingRule): RoutingRule {
  return {
    id: rule.id,
    priority: rule.priority,
    match: rule.match,
    ...(rule.outcome !== undefined ? { outcome: rule.outcome } : {}),
    ...(rule.category !== undefined ? { category: rule.category } : {}),
    ...(rule.urgent !== undefined ? { urgent: rule.urgent } : {}),
    ...(rule.label !== undefined ? { label: rule.label } : {}),
    // false is no push: left out, so it is stored as NULL and changes no hash.
    ...(rule.push ? { push: true } : {}),
    // Likewise false is no spam flag.
    ...(rule.spam ? { spam: true } : {}),
    ...(rule.expiresAt !== undefined ? { expiresAt: rule.expiresAt } : {}),
  };
}

/** Its error paths are keys of the rule. */
export async function checkRule(rule: RoutingRule) {
  // A rule without an outcome is push-only (ADR 0017 item 15): it needs `push`.
  if (rule.outcome === undefined && rule.push !== true)
    throw new RuleChangeError("rule_outcome_required", "outcome");
  if (rule.outcome !== "notify") {
    if (rule.category !== undefined)
      throw new RuleChangeError("rule_category_not_allowed", "category");
    if (rule.urgent !== undefined) throw new RuleChangeError("rule_category_not_allowed", "urgent");
  }
  // Only an ignore rule marks spam (ADR 0021 decision 2).
  if (rule.spam === true && rule.outcome !== "ignore")
    throw new RuleChangeError("rule_category_not_allowed", "spam");
  if (!(await isValidRoutingRuleMatch(rule.match)))
    throw new RuleChangeError("rule_match_invalid", "match");
}
