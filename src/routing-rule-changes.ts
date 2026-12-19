import { isValidRoutingRuleMatch, outcomeName, type RoutingRule } from "./routing.ts";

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

export function checkRule(rule: RoutingRule) {
  // A rule without an outcome is push-only (ADR 0017 item 15): it needs `push`.
  if (rule.outcome === undefined && rule.push !== true)
    throw new RuleChangeError("rule_outcome_required", "rule.outcome");
  if (rule.outcome === undefined || outcomeName(rule.outcome) !== "notify") {
    if (rule.category !== undefined)
      throw new RuleChangeError("rule_category_not_allowed", "rule.category");
    if (rule.urgent !== undefined)
      throw new RuleChangeError("rule_category_not_allowed", "rule.urgent");
  }
  // Only an ignore rule marks spam (ADR 0021 decision 2).
  if (rule.spam === true && (rule.outcome === undefined || outcomeName(rule.outcome) !== "ignore"))
    throw new RuleChangeError("rule_category_not_allowed", "rule.spam");
  if (!isValidRoutingRuleMatch(rule.match, rule.outcome === undefined))
    throw new RuleChangeError("rule_match_invalid", "rule.match");
}
