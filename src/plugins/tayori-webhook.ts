/**
 * The built-in plugin `tayori-webhook`: the notification of a mail or an SMS that routing
 * decided `notify`, a call to tayori, the relay that wakes the owner's bot
 * ([ADR 0003](../../docs/adr/0003-signed-notification-webhooks.md),
 * [ADR 0032](../../docs/adr/0032-give-side-effects-one-plugin-registry.md),
 * [routing dispatch: notifications](../../docs/routing-dispatch.md#notifications)).
 *
 * Routing adds the delivery in the transaction that records its decision
 * (src/routing/routing-notification.ts) and has the first try made at once; the scheduled
 * pass makes the others. No answer changes what routing decided. Only what a retry finds
 * out about the message itself goes back to routing: an owner or a copy settled it
 * meanwhile, or the cutoff moved past it.
 */
import { TAYORI_WEBHOOK_PLUGIN } from "../routing/builtin-plugins.ts";
import { dispatchDigest } from "../routing/plugin-offer.ts";
import { copyRoutedSql, copySettledSql } from "../routing/routing-copies.ts";
import type { DispatchConfiguration } from "../routing/routing-dispatch-config.ts";
import { OWNER_SETTLE_MS, routingOperationId } from "../routing/routing-dispatch-outbox.ts";
import { LIVE_SOURCE_SQL } from "../routing/routing-dispatch-source.ts";
import { boundedCallback, transportFor } from "../routing/routing-dispatch-transport.ts";
import { beforeNotifyCutoff, type NotificationSink } from "../routing/routing-notification.ts";
import {
  COPY_HANDLED_EVIDENCE,
  COPY_NOTIFIED_EVIDENCE,
  EXTRACTION_FAILED_EVIDENCE,
} from "../routing/routing-outcome.ts";
import { safeErrorSummary } from "../shared/error-summary.ts";
import type { NotificationReceiver } from "../routing/plugin-offer.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "../routing/routing-dispatch-transport.ts";
import {
  claimDelivery,
  DELIVERY_COLUMNS,
  insertDelivery,
  logDelivery,
  recordAnswer,
  type PluginDelivery,
} from "./deliveries.ts";
import { PLUGIN_TRY_LIMITS, type RoutingPlugin } from "./plugin.ts";

const WEBHOOK_LIMITS = {
  /** How long tayori may take to answer.
   * Choice: the same as for an owner (`OWNER_TIMEOUT_MS`). A try that is cut off is repeated,
   * and tayori drops one it already has. */
  timeoutMs: 5_000,
  /** Notifications one sweep of messages tries again.
   * From: `POST_ROUTING_LIMITS.batch`, so that a full run of either kind has another soon. */
  retryBatch: 5,
} as const;

type Runtime = Pick<RoutingDispatchRuntime, "transport" | "now">;
type Session = D1DatabaseSession;

interface WebhookContext {
  receiver: NotificationReceiver;
  delivery: PluginDelivery;
}

export const tayoriWebhookPlugin: RoutingPlugin<WebhookContext> = {
  id: TAYORI_WEBHOOK_PLUGIN,
  mode: "observer",
  stage: "post-routing",
  source: "builtin",
  retry: "short",
  wants: ({ notify }) => notify,
  /** Anything but `true`, a timeout included, is a retry: the operation ID and the body are
   * the same for each, so tayori drops one it already has. */
  async deliver({ receiver, delivery }) {
    try {
      const forwarded = await boundedCallback(
        receiver.notify(delivery.operation_id, delivery.payload_json!),
        WEBHOOK_LIMITS.timeoutMs,
      );
      return { result: forwarded === true ? "handled" : "retryable_error" };
    } catch (error) {
      return { result: "retryable_error", diagnostic: safeErrorSummary(error) };
    }
  },
};

const clock = (runtime: Runtime) => runtime.now?.() ?? Date.now();

/** How routing notifies (src/plugins/routing-runtime.ts). */
export const tayoriNotifications: NotificationSink = {
  async insert(db, item, facts, ruleSetId, condition, now) {
    // `action` is the name the notification had in routing; the operation ID still comes from it.
    const operationId = await routingOperationId(item.rawKey, "action");
    const { category, urgent, evidenceCode } = facts;
    const payload = JSON.stringify({
      schemaVersion: 1,
      kind: "notification",
      operationId,
      messageId: item.messageId,
      source: {
        eventId: await dispatchDigest(JSON.stringify(["fumi-event-v1", item.rawKey])),
        rawSha256: item.rawSha256,
        receivedAt: item.receivedAt,
      },
      // The wire keeps the name `notify` had before ADR 0017.
      classification: { outcome: "review", category, urgent, evidenceCode },
      input: {},
    });
    return insertDelivery(db, tayoriWebhookPlugin, {
      operationId,
      rawKey: item.rawKey,
      rawSha256: item.rawSha256,
      ruleSetId,
      payload,
      facts: { ...facts },
      condition,
      now,
    });
  },

  async send(env, config, rawKey, runtime) {
    try {
      const db = env.MAIL_CATALOG.withSession("first-primary");
      const delivery = await db
        .prepare(`SELECT ${DELIVERY_COLUMNS} FROM plugin_deliveries
          WHERE raw_key=? AND plugin_id=? AND state='pending' AND next_attempt_at<=?`)
        .bind(rawKey, TAYORI_WEBHOOK_PLUGIN, clock(runtime))
        .first<PluginDelivery>();
      if (delivery) await tryNotification(env, db, config, delivery, runtime);
    } catch (error) {
      // The delivery is there: a look or the next sweep tries it.
      logDelivery(rawKey, TAYORI_WEBHOOK_PLUGIN, "deferred", 0, undefined, safeErrorSummary(error));
    }
  },
};

/** The notifications that are due, or that of one message, each tried once. The number of tries
 * made. */
export async function retryNotifications(
  env: RoutingDispatchEnvironment,
  db: Session,
  config: DispatchConfiguration,
  runtime: Runtime,
  rawKey?: string,
): Promise<number> {
  const due = await db
    .prepare(`SELECT ${DELIVERY_COLUMNS} FROM plugin_deliveries
      WHERE plugin_id=? AND state='pending' AND next_attempt_at<=? AND attempts<?
      ${rawKey === undefined ? "" : "AND raw_key=?"} ORDER BY next_attempt_at LIMIT ?`)
    // One whose Worker stopped in its last try has none left: `expireDeliveries` ends it.
    .bind(
      TAYORI_WEBHOOK_PLUGIN,
      clock(runtime),
      PLUGIN_TRY_LIMITS.short,
      ...(rawKey === undefined ? [] : [rawKey]),
      WEBHOOK_LIMITS.retryBatch,
    )
    .all<PluginDelivery>();
  const tried = await Promise.all(
    due.results.map((delivery) => tryNotification(env, db, config, delivery, runtime)),
  );
  return tried.filter(Boolean).length;
}

/** The mail or SMS the delivery was made from is still there. */
const SOURCE_SQL = `(EXISTS(SELECT 1 FROM archive_sources s WHERE s.raw_key=plugin_deliveries.raw_key
      AND ${LIVE_SOURCE_SQL} AND s.raw_sha256=plugin_deliveries.raw_sha256)
    OR EXISTS(SELECT 1 FROM sms_messages m WHERE m.raw_key=plugin_deliveries.raw_key
      AND m.raw_sha256=plugin_deliveries.raw_sha256))`;
const OWNER_HANDLED_SQL = `EXISTS(SELECT 1 FROM routing_dispatch_outbox o
    WHERE o.raw_key=plugin_deliveries.raw_key AND o.state='handled')`;
/** A failure notification (ADR 0007) says nothing about the message, so its copies do not
 * matter. */
const COPIES_COUNT_SQL = `json_extract(plugin_deliveries.result_json,'$.evidenceCode')!='${EXTRACTION_FAILED_EVIDENCE}'`;

/** One try of a notification that is due; false when none was made. */
async function tryNotification(
  env: RoutingDispatchEnvironment,
  db: Session,
  config: DispatchConfiguration,
  delivery: PluginDelivery,
  runtime: Runtime,
): Promise<boolean> {
  const receiver = transportFor(env, runtime).notifications;
  if (config.stored.notifyReceivedAfter === null || !receiver) return false;
  const now = clock(runtime);
  const { receivedAt } = (
    JSON.parse(delivery.payload_json!) as { source: { receivedAt: string | null } }
  ).source;
  // As in `recordDecision`, one that never left waits for a copy between two tries, which the
  // receiver may have got. One that was tried does not: two of them would wait for each other.
  const settling =
    delivery.attempts === 0 &&
    receivedAt !== null &&
    now < Date.parse(receivedAt) + OWNER_SETTLE_MS;
  const copies = copyRoutedSql("plugin_deliveries.raw_key", settling, now);
  // Nothing leaves while dispatch is paused or off, or once the decision is no longer the one
  // in force: a delivery that never left waits for its job (`recordDecision`).
  const claimed =
    !beforeNotifyCutoff(config, receivedAt) &&
    (await claimDelivery(db, tayoriWebhookPlugin, delivery, now, {
      sql: `(SELECT max(id) FROM routing_rule_sets)=?
        AND EXISTS(SELECT 1 FROM routing_dispatch_control c
          WHERE c.id=1 AND c.accepting=1 AND c.paused=0)
        AND (attempts>0 OR EXISTS(SELECT 1 FROM routing_dispatch_jobs j
          WHERE j.raw_key=plugin_deliveries.raw_key AND j.state='complete' AND j.outcome='notify'))
        AND ${SOURCE_SQL} AND NOT ${OWNER_HANDLED_SQL}
        AND NOT (${COPIES_COUNT_SQL} AND ${copies.sql})`,
      binds: [config.stored.id, ...copies.binds],
    }));
  if (!claimed) {
    await withdraw(db, config, delivery, receivedAt, now);
    return false;
  }
  const { result, diagnostic } = await tayoriWebhookPlugin.deliver({ receiver, delivery });
  const ended = clock(runtime);
  const attempts = delivery.attempts + 1;
  logDelivery(
    delivery.raw_key,
    TAYORI_WEBHOOK_PLUGIN,
    result,
    attempts,
    receivedAt === null ? undefined : ended - Date.parse(receivedAt),
    diagnostic,
  );
  const recorded = await recordAnswer(db, tayoriWebhookPlugin, delivery, { result }, ended);
  if (recorded === "exhausted")
    logDelivery(delivery.raw_key, TAYORI_WEBHOOK_PLUGIN, "retry_exhausted", attempts);
  return true;
}

/**
 * Ends a notification that must not be sent any more, and has routing decide its source again:
 * an owner that handled it closes the mail, and one that never left becomes a decision without
 * a notification. A refused claim without such a reason waits for its next try.
 */
async function withdraw(
  db: Session,
  config: DispatchConfiguration,
  delivery: PluginDelivery,
  receivedAt: string | null,
  now: number,
): Promise<void> {
  const found = await db
    .prepare(`SELECT ${SOURCE_SQL} AS present,${OWNER_HANDLED_SQL} AS owner,
      ${COPIES_COUNT_SQL} AND ${copySettledSql("plugin_deliveries.raw_key", "owner")} AS copy_handled,
      ${COPIES_COUNT_SQL} AND ${copySettledSql("plugin_deliveries.raw_key", "notification")} AS copy_notified
      FROM plugin_deliveries WHERE operation_id=? AND state='pending' AND attempts=?`)
    .bind(delivery.operation_id, delivery.attempts)
    .first<Record<"present" | "owner" | "copy_handled" | "copy_notified", number>>();
  if (!found) return;
  const reason = !found.present
    ? "source_changed"
    : found.owner
      ? "owner_handled"
      : beforeNotifyCutoff(config, receivedAt)
        ? "received_before_cutoff"
        : found.copy_handled
          ? COPY_HANDLED_EVIDENCE
          : found.copy_notified
            ? COPY_NOTIFIED_EVIDENCE
            : null;
  if (reason === null) return;
  await db.batch([
    db
      .prepare(`UPDATE plugin_deliveries SET state='not_applicable',failure_code=?,
        payload_json=NULL,updated_at=? WHERE operation_id=? AND state='pending' AND attempts=?`)
      .bind(reason, now, delivery.operation_id, delivery.attempts),
    // A source that is gone has nothing left to decide.
    ...(found.present
      ? [
          db
            .prepare(`UPDATE routing_dispatch_jobs SET state='waiting',failure_code=?,
              next_attempt_at=?,updated_at=?
              WHERE changes()>0 AND raw_key=? AND state='complete' AND outcome='notify'`)
            .bind(reason, now, now, delivery.raw_key),
        ]
      : []),
  ]);
  logDelivery(delivery.raw_key, TAYORI_WEBHOOK_PLUGIN, "not_applicable", delivery.attempts);
}
