// What the routing did with a mail or an SMS, as `mail:read` may see it: the columns and joins
// that read its record, and the outcome they say.
import { labelled, mailOutcome, type RoutingRecord } from "./mail-outcome.ts";
import type { MailRow } from "./mail-rows.ts";
import {
  type DispatchConfigurationSource,
  readRuleLabels,
} from "../routing/routing-dispatch-config.ts";

/**
 * The active rules' labels, read at most once for all the mail of one request, and only
 * when a mail needs them. Never rejects (`readRuleLabels`).
 */
export function ruleLabelReader(env: DispatchConfigurationSource) {
  let labels: Promise<Map<string, string>> | undefined;
  return () => (labels ??= readRuleLabels(env));
}

export type RuleLabels = ReturnType<typeof ruleLabelReader>;

/**
 * What the routing did with a live mail, as the web client's list says it: no match
 * expression, so `mail:read` sees it. Null for imported mail and while no job exists,
 * or when the record says nothing (`mailOutcome`). Never rejects.
 */
export async function routingOutcome(row: RoutingRow, labels: RuleLabels) {
  return row.source_kind === "email_routing" ? recordedOutcome(row, labels) : null;
}

/** The same for any row that `ROUTING_JOINS` joined: a live mail's or an SMS's. */
export async function recordedOutcome(
  row: Parameters<typeof routingRecord>[0],
  labels: RuleLabels,
) {
  const record = routingRecord(row);
  const outcome = record ? mailOutcome(record) : null;
  // The labels are read only for an outcome a rule decided.
  return outcome?.rule ? labelled(outcome, await labels()) : outcome;
}

/** The routing dispatch's record of a mail, as `mail:read` may see it (`mailOutcome`). */
export const ROUTING_COLUMNS = `j.state AS job_state,
       j.failure_code AS job_failure_code,j.rule_id AS job_rule_id,j.outcome AS job_outcome,j.spam AS job_spam,
       a.state AS action_state,
       a.rule_id AS action_rule_id,
       json_extract(a.payload_json,'$.classification.category') AS action_category,
       json_extract(a.payload_json,'$.classification.evidenceCode') AS action_evidence,
       (SELECT substr(o.lane,7) FROM routing_dispatch_outbox o WHERE o.raw_key=j.raw_key
         AND o.lane>='owner:' AND o.lane<'owner;' AND o.state='handled' ORDER BY o.lane LIMIT 1) AS owner`;

/**
 * The routing result of the live original `alias` as `mailOutcome` (src/mail/mail-outcome.ts)
 * reads it from `ROUTING_COLUMNS`, so `outcome:` and the list's outcome line agree: a
 * delivered notification, then an owner that handled it, then the job's outcome
 * (`jobOutcome`: the stored column, else its state and code), then its state. NULL with
 * no job for these bytes, or a finished job with neither lane. Bound values: none.
 */
export const outcomeResultSql = (alias: string) => `(SELECT CASE
    WHEN a.state IN ('accepted','handled') THEN 'notified'
    WHEN EXISTS(SELECT 1 FROM routing_dispatch_outbox o WHERE o.raw_key=j.raw_key
      AND o.lane>='owner:' AND o.lane<'owner;' AND o.state='handled') THEN 'owner'
    ELSE CASE CASE WHEN j.outcome IN ('notify','leave','ignore','unknown') THEN j.outcome
        WHEN j.state='ignored' THEN CASE WHEN j.failure_code='static_rule' THEN 'ignore' ELSE 'leave' END
        WHEN j.state='held' THEN 'unknown' END
      WHEN 'leave' THEN 'left' WHEN 'ignore' THEN 'ignored' WHEN 'unknown' THEN 'unknown'
      ELSE CASE WHEN j.state IN ('waiting','held') THEN 'pending'
        WHEN j.state='dead' THEN 'failed' END END END
  FROM routing_dispatch_jobs j
  LEFT JOIN routing_dispatch_outbox a ON a.raw_key=j.raw_key AND a.lane='action'
  WHERE j.raw_key=${alias}.raw_key AND j.source_sha256=${alias}.raw_sha256)`;

/** Joins the routing records of the original `s` (a mail's source or an SMS row). */
export const ROUTING_JOINS = `LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key AND j.source_sha256=s.raw_sha256
     LEFT JOIN routing_dispatch_outbox a ON a.raw_key=j.raw_key AND a.lane='action'`;

export type RoutingRow = MailRow & { job_state: string | null } & Omit<RoutingRecord, "state">;

/** The routing dispatch's record of a mail or an SMS, or null while it has no job. */
export function routingRecord(
  row: { job_state: string | null } & Omit<RoutingRecord, "state">,
): RoutingRecord | null {
  return row.job_state === null
    ? null
    : {
        state: row.job_state,
        job_failure_code: row.job_failure_code,
        job_rule_id: row.job_rule_id,
        job_outcome: row.job_outcome,
        job_spam: row.job_spam,
        action_state: row.action_state,
        action_rule_id: row.action_rule_id,
        action_category: row.action_category,
        action_evidence: row.action_evidence,
        owner: row.owner,
      };
}
