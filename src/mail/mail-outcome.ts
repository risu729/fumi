// What the routing did with a mail or an SMS, as the web client's list and the MCP
// read_email and read_sms tools say it (docs/web-client.md, "Outcome"): one summary of the
// dispatch's record, safe for `mail:read` and `sms:read` because it holds no match
// expression.
import { jobOutcome, NOTE_IGNORE_PREFIX } from "../routing/routing-outcome.ts";
import type { MailOutcome } from "../shared/mail-facts.ts";

/**
 * What the routing dispatch recorded for an original: its job, its notification's lane
 * and the owner plugin that took it.
 */
export interface RoutingRecord {
  /** The job: `waiting`, `complete`, `ignored`, `held` or `dead`, and why. */
  state: string;
  job_failure_code: string | null;
  /** The static rule that ended the routing without a notification, when one did. */
  job_rule_id: string | null;
  /** ADR 0017's outcome of the job; null on jobs written before it (`jobOutcome`). */
  job_outcome: string | null;
  /** The spam flag of the decision (ADR 0021 decision 4): 1, 0, or null. */
  job_spam: number | null;
  /** The notification's lane, the rule that sent it and its payload's classification. */
  action_state: string | null;
  action_rule_id: string | null;
  action_category: string | null;
  action_evidence: string | null;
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
  // The lanes say what left fumi, whatever the job says meanwhile: a job is restated
  // only on the next routing pass after a receipt settles a lane.
  if (row.action_state === "accepted" || row.action_state === "handled") {
    const decided = decidedBy(row.action_evidence, row.action_rule_id);
    const category = symbol(row.action_category);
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
  const outcome = jobOutcome(row.state, row.job_failure_code, row.job_outcome);
  if (outcome === "leave" || outcome === "ignore" || outcome === "unknown")
    return {
      ...none,
      result: outcome === "leave" ? "left" : outcome === "ignore" ? "ignored" : "unknown",
      ...decidedBy(row.job_failure_code, row.job_rule_id),
    };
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
      // `complete` with neither lane, or a state this code does not know.
      return null;
  }
}

/** The outcome with its rule's readable name, as the active rules label it now. */
export function labelled(outcome: MailOutcome | null, labels: Map<string, string>) {
  return outcome?.rule ? { ...outcome, label: labels.get(outcome.rule) ?? null } : outcome;
}
