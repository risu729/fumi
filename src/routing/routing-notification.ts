// The notification of a source, as routing decides it: one delivery of the built-in plugin that
// notifies (ADR 0032). Routing adds the delivery together with the decision `notify`, and the
// plugin sends it, tries it again and ends it (src/plugins/tayori-webhook.ts).
import { TAYORI_WEBHOOK_PLUGIN } from "./builtin-plugins.ts";
import { copyRoutedSql } from "./routing-copies.ts";
import { receivedTime, turnFence } from "./routing-dispatch-delivery.ts";
import { jobStatements } from "./routing-dispatch-job.ts";
import { OWNER_SETTLE_MS } from "./routing-dispatch-outbox.ts";
import { hasCopies } from "./routing-dispatch-source.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { RoutingTurn } from "./routing-dispatch-delivery.ts";
import type { JobDecision } from "./routing-dispatch-job.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "./routing-dispatch-transport.ts";

/** Why a source is notified. Kept with its delivery (`result_json`), so that a retry never
 * depends on what the rules or the classifier would say by then. */
export interface NotificationFacts {
  category: string | null;
  urgent: boolean;
  evidenceCode: string;
  /** The static rule that decided it. */
  ruleId: string | null;
}

/** A condition of a statement, with its values. */
export interface SqlCondition {
  sql: string;
  binds: readonly unknown[];
}

/** What carries notifications. Routing cannot import the plugins, so its caller passes it
 * (src/plugins/routing-runtime.ts). */
export interface NotificationSink {
  /** The statement that adds the source's delivery while `condition` holds and it has none. */
  insert(
    db: D1DatabaseSession,
    item: RoutingDispatchSource,
    facts: NotificationFacts,
    ruleSetId: number,
    condition: SqlCondition,
    now: number,
  ): Promise<D1PreparedStatement>;
  /** Makes the first try of the delivery that was added. Never rejects: the schedule makes
   * the others. */
  send(
    env: RoutingDispatchEnvironment,
    config: DispatchConfiguration,
    rawKey: string,
    runtime: RoutingDispatchRuntime,
  ): Promise<void>;
}

/** A delivery that left fumi at least once and was not withdrawn since. */
export const SENT_SQL = "attempts>0 AND state!='not_applicable'";

/** The source's notification that left fumi: it is the one that the source gets, with the
 * decision it was made with. */
export const sentNotification = (db: D1DatabaseSession, rawKey: string) =>
  db
    .prepare(
      `SELECT result_json FROM plugin_deliveries WHERE raw_key=? AND plugin_id=? AND ${SENT_SQL}`,
    )
    .bind(rawKey, TAYORI_WEBHOOK_PLUGIN);

/** Whether a source received at `receivedAt` is before the configured cutoff. An unknown
 * receipt time cannot be shown to be after it. */
export function beforeNotifyCutoff(
  config: DispatchConfiguration,
  receivedAt: string | null,
): boolean {
  const cutoff = config.stored.notifyReceivedAfter;
  return cutoff !== null && !(receivedAt !== null && Date.parse(receivedAt) >= Date.parse(cutoff));
}

/** A delivery of the job's source that has the state `sql` names. */
const jobDelivery = (sql: string): SqlCondition => ({
  sql: `EXISTS(SELECT 1 FROM plugin_deliveries d WHERE d.raw_key=routing_dispatch_jobs.raw_key
    AND d.plugin_id=? AND (${sql}))`,
  binds: [TAYORI_WEBHOOK_PLUGIN],
});

/**
 * Writes the decision of the source that the turn holds, and with `notify` its delivery, in
 * one transaction. A delivery that never left fumi belongs to an earlier decision and goes
 * with it, and a new one replaces one that was withdrawn. True when the source now has a new
 * delivery to send.
 *
 * The delivery is added only while the turn still holds the source as it read it, no owner
 * is known to have handled it (a late answer can be reconciled while the classifier runs)
 * and no copy of the message was or may be notified. Otherwise the job waits, and the next
 * pass decides again. So does a decision against a notification that left fumi meanwhile.
 */
export async function recordDecision(
  turn: RoutingTurn,
  item: RoutingDispatchSource,
  now: number,
  decision: JobDecision,
  /** What `sentNotification` found before the decision. */
  sent: boolean,
): Promise<boolean> {
  const { db, config, token, runtime } = turn;
  const { notification } = decision;
  const discard = db
    .prepare(`DELETE FROM plugin_deliveries WHERE raw_key=? AND plugin_id=?
      AND (attempts=0${notification ? " OR state='not_applicable'" : ""})
      AND EXISTS(SELECT 1 FROM routing_dispatch_jobs j
        WHERE j.raw_key=plugin_deliveries.raw_key AND j.lease_token=?)`)
    .bind(item.rawKey, TAYORI_WEBHOOK_PLUGIN, token);
  if (!notification) {
    const unsent = jobDelivery(SENT_SQL);
    const condition = sent ? undefined : { ...unsent, sql: `NOT ${unsent.sql}` };
    await db.batch([discard, ...jobStatements(turn, item, now, decision, condition)]);
    return false;
  }
  if (!runtime.notification) throw new Error("No notification sink");
  const fence = turnFence(turn, item);
  const copies = hasCopies(item)
    ? copyRoutedSql("?", now < receivedTime(item) + OWNER_SETTLE_MS, now)
    : null;
  const insert = await runtime.notification.insert(
    db,
    item,
    notification,
    config.stored.id,
    {
      sql: `${fence.sql} AND (SELECT max(id) FROM routing_rule_sets)=?
        AND NOT EXISTS(SELECT 1 FROM routing_dispatch_outbox o
          WHERE o.raw_key=? AND o.lane!='action' AND o.state='handled')
        ${copies ? `AND NOT ${copies.sql}` : ""}`,
      binds: [
        ...fence.binds(),
        config.stored.id,
        item.rawKey,
        ...(copies ? [item.rawKey, ...copies.binds] : []),
      ],
    },
    now,
  );
  const added = jobDelivery("attempts=0 AND state='pending'");
  const [, , written] = await db.batch([
    discard,
    insert,
    ...jobStatements(turn, item, now, decision, added),
    ...jobStatements(
      turn,
      item,
      now,
      { ...decision, state: "waiting", reason: "notification_pending" },
      { ...added, sql: `NOT ${added.sql}` },
    ),
  ]);
  return (written?.meta.changes ?? 0) > 0;
}
