// The rows of `routing_dispatch_jobs`, one per source, and the mail state a decision
// writes with them.
import { endPassedOver } from "./routing-dispatch-outbox.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type { NotificationFacts, SqlCondition } from "./routing-notification.ts";
import type { RoutingOutcome } from "./routing-outcome.ts";

/** The job lease of one source in a pass, which may wait for the classifier. */
export const LEASE = 180_000;

/** The job lease of one owner offer at ingress: above the claim's 30-second outbox lease
 * and the five-second adapter bound, below Cron's. */
export const INGRESS_LEASE = 45_000;

/** What a pass decided about a source. */
export interface JobDecision {
  state: "waiting" | "held" | "ignored" | "complete";
  /** Why, as the job's `failure_code`. */
  reason: string | null;
  /** The static rule that decided this outcome, when the outcome is the job's own
   * (ignored or held). A notification's rule is kept with its delivery. */
  ruleId?: string | null;
  /** The routing outcome (ADR 0017 item 7): by default `unknown` for a held job (no
   * decision yet) and none for any other, such as a job an owner ended. */
  outcome?: RoutingOutcome | null | undefined;
  /** The actor that closes the mail with this decision (ADR 0017 item 7): `rule:<id>` for
   * an ignore rule, `owner:<pluginId>` for an owner that handled it, `model` for a
   * classifier ignore a sender note allowed; null (the default) leaves its state alone. */
  closeAs?: string | null;
  /** The state's note: the sender note that allowed the classifier's ignore. */
  closeNote?: string | null;
  /** The spam flag (ADR 0021 decision 4): true or false for a decision, null while there
   * is none (undecided). By default a decision, an outcome or an owner that handled the mail, is not spam. */
  spam?: boolean | null | undefined;
  /** With `complete` and `notify`: the notification to add with the decision
   * (src/routing/routing-notification.ts). */
  notification?: NotificationFacts | undefined;
}

/** What holds a source's job row. */
interface JobLease {
  db: D1DatabaseSession;
  config: DispatchConfiguration;
  /** The row's lease. */
  token: string;
}

/** Takes the lease of a source's job row, which it adds when there is none, with no other
 * lease on it: the second statement changes one row when it did. */
export const leaseStatements = (
  { db, config, token }: JobLease,
  item: RoutingDispatchSource,
  now: number,
  duration: number,
) => [
  db
    .prepare(`INSERT OR IGNORE INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,updated_at)
      VALUES(?,?,?,?,'waiting',?)`)
    .bind(item.rawKey, item.rawSha256, item.extractionUpdatedAt, config.stored.id, now),
  db
    .prepare(
      `UPDATE routing_dispatch_jobs SET lease_token=?,lease_until=? WHERE raw_key=? AND lease_until<=?`,
    )
    .bind(token, Date.now() + duration, item.rawKey, Date.now()),
];
/** Releases only this exact lease. */
export const releaseStatement = ({ db, token }: JobLease, item: RoutingDispatchSource) =>
  db
    .prepare(
      "UPDATE routing_dispatch_jobs SET lease_token=NULL,lease_until=0 WHERE raw_key=? AND lease_token=?",
    )
    .bind(item.rawKey, token);

export async function recordJob(
  lease: JobLease,
  item: RoutingDispatchSource,
  now: number,
  decision: JobDecision,
): Promise<void> {
  // One batch, so the mail is closed only with the decision this lease wrote.
  await lease.db.batch(jobStatements(lease, item, now, decision));
}

/** The statements `recordJob` writes, for a caller with more to write in the same batch. */
export function jobStatements(
  { db, config, token }: JobLease,
  item: RoutingDispatchSource,
  now: number,
  decision: JobDecision,
  /** What must hold besides the lease. */
  condition?: SqlCondition,
) {
  const { state, reason, ruleId = null, closeAs = null, closeNote = null } = decision;
  const { outcome = state === "held" ? "unknown" : null } = decision;
  const decided =
    (outcome !== null && outcome !== "unknown") || closeAs?.startsWith("owner:") === true;
  const { spam = decided ? false : null } = decision;
  const update = db
    .prepare(`UPDATE routing_dispatch_jobs SET source_sha256=?,extraction_updated_at=?,revision=?,state=?,
    failure_code=?,rule_id=?,outcome=?,spam=?,next_attempt_at=?,updated_at=?
    WHERE raw_key=? AND lease_token=?${condition ? ` AND ${condition.sql}` : ""}`)
    .bind(
      item.rawSha256,
      item.extractionUpdatedAt,
      config.stored.id,
      state,
      reason,
      ruleId,
      outcome,
      spam === null ? null : spam ? 1 : 0,
      now + 30_000,
      now,
      item.rawKey,
      token,
      ...(condition?.binds ?? []),
    );
  if (closeAs === null) return [update];
  const closed = [update, ...closeStatements(db, item, closeAs, closeNote, now)];
  return state === "complete" ? [...closed, endPassedOver(db, item.rawKey, now)] : closed;
}

/** The principal stored with a state routing writes (`mail_states.principal`). */
export const ROUTING_STATE_PRINCIPAL = "fumi:routing";

/**
 * Writes `done` for a mail routing just decided, as the statements after the job update
 * that must have changed one row (changes()=1). `done` is written only while the mail is
 * `new` and nobody ever decided it (no history, so a decision taken back to `new` stays
 * so), and received at or after the state start time, so it never overrides an agent or
 * the owner, and nothing is written before the start time is set
 * (ADR 0017 items 7 and 18). The change history row follows only when the state did.
 */
function closeStatements(
  db: D1DatabaseSession,
  item: RoutingDispatchSource,
  actor: string,
  note: string | null,
  now: number,
) {
  return [
    db
      .prepare(`INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
      SELECT ?1,?2,'done',?3,?4,?5,?6,?7 WHERE changes()=1 AND ?3 IS NOT NULL
        AND ?3>=(SELECT start_at FROM mail_state_start WHERE id=1)
        -- Never after someone took a decision back to new (migration 0055).
        AND NOT EXISTS(SELECT 1 FROM mail_state_changes WHERE raw_key=?1)
      ON CONFLICT(raw_key) DO NOTHING`)
      .bind(
        item.rawKey,
        item.basis === "sms" ? "sms" : "mail",
        item.receivedAt,
        now,
        actor,
        ROUTING_STATE_PRINCIPAL,
        note,
      ),
    db
      .prepare(`INSERT INTO mail_state_changes(raw_key,changed_at,from_state,to_state,actor,principal,note)
      SELECT ?,?,NULL,'done',?,?,? WHERE changes()=1`)
      .bind(item.rawKey, now, actor, ROUTING_STATE_PRINCIPAL, note),
  ];
}
