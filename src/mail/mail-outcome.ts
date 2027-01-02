// What the routing did with a mail or an SMS, as the web client's list and the MCP
// read_email and read_sms tools say it (docs/web-client.md, "Outcome"): one summary of the
// dispatch's record, safe for `mail:read` because it holds no match
// expression.
import { NOTE_IGNORE_PREFIX } from "../routing/routing-outcome.ts";
import type { MailOutcome } from "../shared/mail-facts.ts";

/**
 * What the routing dispatch recorded for an original: its job, its notification's delivery
 * and the owner plugin that took it.
 */
export interface RoutingRecord {
  /** The job: `waiting`, `complete`, `ignored` or `held`, and why. One whose notification was
   * given up before migration 0086 is `dead`. */
  state: string;
  job_failure_code: string | null;
  /** The static rule that ended the routing without a notification, when one did. */
  job_rule_id: string | null;
  /** ADR 0017's outcome of the job; null on a job without a decision of its own. */
  job_outcome: string | null;
  /** The spam flag of the decision (ADR 0021 decision 4): 1, 0, or null. */
  job_spam: number | null;
  /** The notification's delivery (`plugin_deliveries`), the rule that asked for it and its
   * classification. */
  notification_state: string | null;
  notification_failure_code: string | null;
  notification_rule_id: string | null;
  notification_category: string | null;
  notification_evidence: string | null;
  /** The owner plugin whose lane is `handled`. */
  owner: string | null;
}

// Codes and IDs are fumi's own symbols, but the category and the evidence code pass
// through the classifier's answer: anything that is not such a symbol reads as missing.
const symbol = (value: string | null) =>
  value !== null && /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : null;
/** Who decided, from the evidence code the dispatch wrote. */
function decidedBy(
  code: string | null,
  ruleId: string | null,
): Pick<MailOutcome, "by" | "rule" | "reason"> {
  if (code === "static_rule") return { by: "rule", rule: symbol(ruleId), reason: null };
  if (code?.startsWith(NOTE_IGNORE_PREFIX))
    return { by: "model", rule: null, reason: symbol(code.slice(NOTE_IGNORE_PREFIX.length)) };
  if (code?.startsWith("model_"))
    return { by: "model", rule: null, reason: symbol(code.slice("model_".length)) };
  return { by: null, rule: null, reason: symbol(code) };
}
/** What the dispatch recorded, and what the list says about it. */
export function mailOutcome(row: RoutingRecord): MailOutcome | null {
  const none = {
    by: null,
    rule: null,
    label: null,
    category: null,
    owner: null,
    reason: null,
    spam: row.job_spam === 1,
  } as const;
  // The notification and the lanes say what left fumi, whatever the job says meanwhile: a job
  // is restated only on the next routing pass after a receipt settles a lane.
  if (row.notification_state === "handled") {
    const decided = decidedBy(row.notification_evidence, row.notification_rule_id);
    const category = symbol(row.notification_category);
    return {
      ...none,
      result: "notified",
      ...decided,
      // A failure notification's category repeats its evidence code.
      category: category === decided.reason ? null : category,
    };
  }
  const owner = symbol(row.owner);
  if (owner) return { ...none, result: "owner", owner };
  const outcome = row.job_outcome;
  if (outcome === "leave" || outcome === "ignore" || outcome === "unknown")
    return {
      ...none,
      result: outcome === "leave" ? "left" : outcome === "ignore" ? "ignored" : "unknown",
      ...decidedBy(row.job_failure_code, row.job_rule_id),
    };
  switch (row.notification_state) {
    case "pending":
      return { ...none, result: "pending", reason: "notification_pending" };
    case "dead":
      return { ...none, result: "failed", reason: null };
    case "not_applicable":
      // It had left fumi without being accepted when something else settled the message.
      return { ...none, result: "left", reason: symbol(row.notification_failure_code) };
  }
  switch (row.state) {
    case "waiting":
    // `held` with `notify`: a later pass found the notification still on its way.
    case "held":
      return { ...none, result: "pending", reason: symbol(row.job_failure_code) };
    case "dead":
      // A notification refused for good still carries the code of its last wait.
      return {
        ...none,
        result: "failed",
        reason:
          row.job_failure_code === "notification_pending" ? null : symbol(row.job_failure_code),
      };
    default:
      // `complete` with neither, or a state this code does not know.
      return null;
  }
}

/** The outcome with its rule's readable name, as the active rules label it now. */
export function labelled(outcome: MailOutcome | null, labels: Map<string, string>) {
  return outcome?.rule ? { ...outcome, label: labels.get(outcome.rule) ?? null } : outcome;
}
