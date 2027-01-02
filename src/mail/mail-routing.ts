// What the routing did with a mail or an SMS, as `mail:read` may see it: the columns and joins
// that read its record, and the outcome they say.
import { labelled, mailOutcome, type RoutingRecord } from "./mail-outcome.ts";
import type { MailRow } from "./mail-rows.ts";
import { TAYORI_WEBHOOK_PLUGIN } from "../routing/builtin-plugins.ts";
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

/** Null for facts that are no JSON: one such row must not hide a page of mail. */
const notificationFact = (path: string) =>
  `CASE WHEN json_valid(n.result_json) THEN json_extract(n.result_json,'$.${path}') END`;

/** The routing dispatch's record of a mail, as `mail:read` may see it (`mailOutcome`). */
export const ROUTING_COLUMNS = `j.state AS job_state,
       j.failure_code AS job_failure_code,j.rule_id AS job_rule_id,j.outcome AS job_outcome,j.spam AS job_spam,
       n.state AS notification_state,n.failure_code AS notification_failure_code,
       ${notificationFact("ruleId")} AS notification_rule_id,
       ${notificationFact("category")} AS notification_category,
       ${notificationFact("evidenceCode")} AS notification_evidence,
       (SELECT substr(o.lane,7) FROM routing_dispatch_outbox o WHERE o.raw_key=j.raw_key
         AND o.lane>='owner:' AND o.lane<'owner;' AND o.state='handled' ORDER BY o.lane LIMIT 1) AS owner`;

/** Joins the routing records of the original `s` (a mail's source or an SMS row). */
export const ROUTING_JOINS = `LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key AND j.source_sha256=s.raw_sha256
     LEFT JOIN plugin_deliveries n ON n.raw_key=j.raw_key AND n.plugin_id='${TAYORI_WEBHOOK_PLUGIN}'`;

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
        notification_state: row.notification_state,
        notification_failure_code: row.notification_failure_code,
        notification_rule_id: row.notification_rule_id,
        notification_category: row.notification_category,
        notification_evidence: row.notification_evidence,
        owner: row.owner,
      };
}
