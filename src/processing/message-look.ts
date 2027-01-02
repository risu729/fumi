/**
 * Looks at a live message again when something of it is due: an undecided routing job, an
 * owner's offer to repeat or to ask about, a plugin's delivery to repeat, or a code or link
 * that has to leave D1
 * ([mail tasks](../../docs/mail-tasks.md)). The processing Workflow queues the first look as
 * its last step, and each look the next one, until nothing of the message is due any more.
 */
import type { WorkflowStep } from "cloudflare:workers";
import { notifyMailLive } from "../mail/mail-live.ts";
import { DELIVERY_LIMITS, expireSignInDeliveries } from "../plugins/deliveries.ts";
import { repairPluginDeliveries } from "../plugins/post-routing.ts";
import { BUILTIN_PLUGINS } from "../plugins/registry.ts";
import { routingRuntime } from "../plugins/routing-runtime.ts";
import { MAX_RECONCILIATIONS } from "../routing/routing-dispatch-control.ts";
import {
  expireSignInRows,
  MAX_ATTEMPTS,
  SIGN_IN_KEEP_MS,
  SIGN_IN_ROW_SQL,
} from "../routing/routing-dispatch-outbox.ts";
import { dispatchRoutingSource } from "../routing/routing-dispatch.ts";
import type { RoutingDispatchRuntime } from "../routing/routing-dispatch-transport.ts";
import { MAIL_TASK_LIMITS, queueMailTask, type MailTaskEnvironment } from "../shared/mail-tasks.ts";
import { logDeferred, previewRetry, redacted } from "./mail-steps.ts";

const MINUTE = 60_000;

export const MESSAGE_LOOK_LIMITS = {
  /** The least time between two looks; it grows to a tenth of the time since the first.
   * From: half of the shortest wait of a delivery (`PLUGIN_RETRY_LIMITS`). */
  gapMs: MINUTE / 2,
  /** The same for a message that routing holds: what it waits for, such as the classifier or a
   * change of the rules, is seldom back at once. It does not grow, because the classifier's
   * tries, 15 minutes apart, and the notification after the last one wait for a look.
   * From: a third of those 15 minutes. */
  heldGapMs: 5 * MINUTE,
  /** Routing is left to the hourly sweep this long after the first look.
   * From: that sweep comes as often from then on. */
  routingMs: 60 * MINUTE,
  /** So is everything else. From: a delivery is given up then (`DELIVERY_LIMITS.keepMs`). */
  endMs: DELIVERY_LIMITS.keepMs,
} as const;

/** The plugins that try a delivery once. */
const ONCE = JSON.stringify(
  BUILTIN_PLUGINS.filter(({ retry }) => retry === "none").map(({ id }) => id),
);

// Every read is by the primary key or a unique index that starts with raw_key.
const DUE_SQL = `SELECT
  (SELECT MIN(max(o.next_attempt_at,o.lease_until,o.attempt_expires_at))
    FROM routing_dispatch_outbox o WHERE o.raw_key=?1 AND (o.state='sending'
      OR (o.state='uncertain' AND o.reconciliation_attempts<${MAX_RECONCILIATIONS}))) AS asked,
  (SELECT MIN(o.next_attempt_at) FROM routing_dispatch_outbox o
    WHERE o.raw_key=?1 AND o.state='retry' AND o.attempts<${MAX_ATTEMPTS}
    AND EXISTS(SELECT 1 FROM routing_dispatch_jobs j
      WHERE j.raw_key=?1 AND j.state IN ('waiting','held'))) AS offer,
  (SELECT MIN(d.next_attempt_at) FROM plugin_deliveries d WHERE d.raw_key=?1 AND d.state='pending'
    AND d.plugin_id NOT IN (SELECT value FROM json_each(?2))) AS delivery,
  (SELECT max(j.next_attempt_at,j.lease_until) FROM routing_dispatch_jobs j
    WHERE j.raw_key=?1 AND j.state='waiting') AS waiting,
  (SELECT max(j.next_attempt_at,j.lease_until) FROM routing_dispatch_jobs j
    WHERE j.raw_key=?1 AND j.state='held') AS held,
  (SELECT MIN(due) FROM (
    SELECT max(created_at+${SIGN_IN_KEEP_MS},iif(state='sending',lease_until,0)) AS due
    FROM routing_dispatch_outbox WHERE raw_key=?1 AND ${SIGN_IN_ROW_SQL}
      AND (state IN ('ready','retry','revoked') OR (state IN ('uncertain','sending')
        AND coalesce(json_type(payload_json,'$.input.signIn'),
          json_type(payload_json,'$.input.text')) IS NOT NULL))
    UNION ALL
    SELECT max(created_at+${SIGN_IN_KEEP_MS},
      iif(attempts>0 AND failure_code IS NULL,updated_at+${DELIVERY_LIMITS.tryMs},0))
    FROM plugin_deliveries WHERE raw_key=?1 AND state='pending' AND ${SIGN_IN_ROW_SQL})) AS sign_in`;
type Due = Record<"asked" | "offer" | "delivery" | "waiting" | "held" | "sign_in", number | null>;

/** What a dispatch of the message answered. */
type RoutingStatus = Awaited<ReturnType<typeof dispatchRoutingSource>>["status"];

/** Milliseconds until something of the message is due; null when nothing is, or when it is left
 * to the hourly sweep. */
export async function nextLook(
  db: D1Database,
  rawKey: string,
  /** When the first look was queued. */
  since: number,
  now: number,
  /** What the dispatch before it answered. */
  status: RoutingStatus = "complete",
): Promise<number | null> {
  const age = now - since;
  const due = await db
    .withSession("first-primary")
    .prepare(DUE_SQL)
    .bind(rawKey, ONCE)
    .first<Due>();
  if (!due) return null;
  const gap = Math.max(MESSAGE_LOOK_LIMITS.gapMs, age / 10);
  const waits: number[] = [];
  const add = (at: number | null, least: number) => {
    if (at !== null) waits.push(Math.max(at - now, least));
  };
  // Codes and links leave D1 on time, whatever dispatch does (ADR 0014 decision 9).
  add(due.sign_in, MESSAGE_LOOK_LIMITS.gapMs);
  // A rule set that is turned on again brings a full scan (docs/routing-dispatch.md).
  const ended = age >= MESSAGE_LOOK_LIMITS.endMs || status === "disabled";
  // While dispatch is paused, only offers that left are asked about.
  const active = !ended && status !== "paused";
  if (active) add(due.delivery, gap);
  if (!ended && age < MESSAGE_LOOK_LIMITS.routingMs) {
    add(due.asked, gap);
    if (active) {
      add(due.offer, gap);
      // A job that waits for an owner has nothing to do before that owner's row is due.
      if (due.asked === null && due.offer === null) add(due.waiting, gap);
      add(due.held, Math.max(MESSAGE_LOOK_LIMITS.heldGapMs, gap));
    }
  }
  // This Worker read an older rule set, so it gave the message no job.
  if (status === "stale" && age < MESSAGE_LOOK_LIMITS.routingMs)
    add(now, Math.max(MAIL_TASK_LIMITS.againMs, gap));
  return waits.length ? Math.min(...waits) : null;
}

/** Queues a look for when something of the message is due, if anything is. Never fails the work
 * it follows: the hourly sweep finds the message. */
export async function queueNextLook(
  env: Pick<Env, "MAIL_CATALOG"> & MailTaskEnvironment,
  rawKey: string,
  /** What its routing answered. With `disabled`, only for a code or link that has to leave D1. */
  status: RoutingStatus,
  now = Date.now(),
): Promise<void> {
  try {
    const wait = await nextLook(env.MAIL_CATALOG, rawKey, now, now, status);
    if (wait !== null)
      await queueMailTask(env, { task: "look_at_message", rawKey, since: now }, wait);
  } catch (error) {
    logDeferred("message_look", rawKey, error);
  }
}

/** One look. Answers in how many milliseconds the next one is to be made, or null. */
export async function lookAtMessage(
  env: Env,
  rawKey: string,
  since: number,
  runtime: RoutingDispatchRuntime = routingRuntime(env),
): Promise<number | null> {
  // First, as what follows fails when the routing configuration cannot be read.
  const session = env.MAIL_CATALOG.withSession("first-primary");
  const start = runtime.now?.() ?? Date.now();
  await Promise.all([expireSignInRows(session, start), expireSignInDeliveries(session, start)]);
  const { status, processed } = await dispatchRoutingSource(env, rawKey, runtime, true);
  // After routing, which may have added a delivery or settled the owner that held one.
  const { status: plugins, expired, retried } = await repairPluginDeliveries(env, runtime, rawKey);
  console.log(
    JSON.stringify({
      event: "message_look",
      routing: status,
      processed,
      plugins,
      expired,
      retried,
    }),
  );
  if (processed) await notifyMailLive(env);
  // Nothing was read or done, so the message of the Queue is tried again.
  if (status === "invalid_config" || plugins === "invalid_config")
    throw new Error("The routing configuration could not be read");
  const now = runtime.now?.() ?? Date.now();
  const next = await nextLook(env.MAIL_CATALOG, rawKey, since, now, status);
  // No row waits for an observer that could not be given the message.
  const age = now - since;
  if (plugins !== "deferred" || age >= MESSAGE_LOOK_LIMITS.endMs) return next;
  return Math.min(next ?? Infinity, Math.max(MAIL_TASK_LIMITS.againMs, age));
}

/** The last step of a new message: queues its first look when something of it is due later, or
 * when a step failed. Never fails the Workflow: the hourly sweep finds the message. */
export async function lookStep(
  env: Pick<Env, "MAIL_CATALOG"> & MailTaskEnvironment,
  step: WorkflowStep,
  rawKey: string,
  /** What its routing answered; null when that, or giving it to the observers, failed. */
  routed: RoutingStatus | null,
): Promise<void> {
  try {
    await step.do("queue-look-v1", previewRetry, () =>
      redacted("queue-look-v1", rawKey, async () => {
        const now = Date.now();
        const wait =
          routed === null || routed === "invalid_config"
            ? MAIL_TASK_LIMITS.againMs
            : await nextLook(env.MAIL_CATALOG, rawKey, now, now, routed);
        if (wait === null) return { queued: false };
        const task = { task: "look_at_message", rawKey, since: now } as const;
        if (!(await queueMailTask(env, task, wait))) throw new Error("The look was not queued");
        return { queued: true };
      }),
    );
  } catch (error) {
    logDeferred("message_look", rawKey, error);
  }
}
