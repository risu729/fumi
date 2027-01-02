/**
 * Finds live messages that have something due but no look of their own (message-look.ts): one
 * whose look was lost or that is too old for looks, and all that a new rule set or a pause
 * leaves ([mail tasks](../../docs/mail-tasks.md#the-sweep-of-messages)).
 */
import { notifyMailLive } from "../mail/mail-live.ts";
import { POST_ROUTING_LIMITS, repairPluginDeliveries } from "../plugins/post-routing.ts";
import { routingRuntime } from "../plugins/routing-runtime.ts";
import { repairRoutingDispatch } from "../routing/routing-dispatch.ts";
import type { RoutingDispatchRuntime } from "../routing/routing-dispatch-transport.ts";
import { queueMailTask, MAIL_TASK_LIMITS } from "../shared/mail-tasks.ts";
import { MESSAGE_LOOK_LIMITS, queueNextLook } from "./message-look.ts";

const MESSAGE_SWEEP_LIMITS = {
  /** Between two runs while messages are left.
   * Measured 2027-01-02: a run that found nothing took 6 s. This leaves the database to others. */
  gapMs: 15_000,
  /** The same after a run that read an older rule set than the one in force.
   * Choice: the next run reads the rules again, and a change of them is seldom alone. */
  staleGapMs: 60_000,
  /** The same when every message of a run stays undecided, for example because the classifier
   * fails. They are due again after half a minute, so runs at once would mostly repeat them.
   * From: `MESSAGE_LOOK_LIMITS.heldGapMs`, which the looks at such a message keep. */
  heldGapMs: MESSAGE_LOOK_LIMITS.heldGapMs,
} as const;

/** The messages that were offered to a plugin since a time and have no answer yet. Few rows are
 * open at a time. The index is named, or SQLite walks every delivery to merge the two. */
const OFFERED_SQL = `SELECT raw_key FROM routing_dispatch_outbox
    WHERE state IN ('ready','sending','retry','uncertain','revoked') AND created_at>=?1
  UNION SELECT raw_key FROM plugin_deliveries INDEXED BY plugin_deliveries_due
    WHERE state='pending' AND created_at>=?1`;

/** One run. It does a few messages, and a task goes on with others until `until`. */
export async function sweepMessages(
  env: Env,
  until = Date.now() + MAIL_TASK_LIMITS.sweepMs,
  runtime: RoutingDispatchRuntime = routingRuntime(env),
) {
  const clock = () => runtime.now?.() ?? Date.now();
  const started = clock();
  const routing = await repairRoutingDispatch(env, runtime, undefined, true);
  // After routing, which may have added a delivery or settled the owner that held one.
  const plugins = await repairPluginDeliveries(env, runtime);
  if (routing.processed) await notifyMailLive(env);
  // What this run offered has no look yet: its retry, and the code or link that leaves D1 after
  // 15 minutes (ADR 0014 decision 9), do not wait for the next hourly sweep.
  const offered = await env.MAIL_CATALOG.withSession("first-primary")
    .prepare(OFFERED_SQL)
    .bind(started)
    .all<{ raw_key: string }>();
  await Promise.all(
    offered.results.map(({ raw_key }) => queueNextLook(env, raw_key, routing.status, clock())),
  );
  const waits: number[] = [];
  if (routing.status === "stale") waits.push(MESSAGE_SWEEP_LIMITS.staleGapMs);
  if (routing.left)
    waits.push(
      routing.left === "more" ? MESSAGE_SWEEP_LIMITS.gapMs : MESSAGE_SWEEP_LIMITS.heldGapMs,
    );
  if (Math.max(plugins.retried, plugins.given) >= POST_ROUTING_LIMITS.batch)
    waits.push(MESSAGE_SWEEP_LIMITS.gapMs);
  const gap = Math.min(...waits);
  // The Queue, or the next hourly sweep, repeats a run that could not read its configuration.
  const failed = routing.status === "invalid_config" || plugins.status === "invalid_config";
  if (!failed && Date.now() + gap < until)
    await queueMailTask(env, { task: "sweep_messages", until }, gap);
  const { status, ...counts } = plugins;
  return { routing: routing.status, processed: routing.processed, plugins: status, ...counts };
}
