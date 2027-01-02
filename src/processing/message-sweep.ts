/**
 * Finds live messages that have something due but no look of their own (message-look.ts): one
 * whose look was lost or that is too old for looks, and all that a new rule set or a pause
 * leaves ([mail tasks](../../docs/mail-tasks.md#the-sweep-of-messages)).
 */
import { notifyMailLive } from "../mail/mail-live.ts";
import { POST_ROUTING, repairPluginDeliveries } from "../plugins/post-routing.ts";
import { routingRuntime } from "../plugins/routing-runtime.ts";
import { repairRoutingDispatch } from "../routing/routing-dispatch.ts";
import type { RoutingDispatchRuntime } from "../routing/routing-dispatch-transport.ts";
import { queueMailTask, SWEEP_MS } from "../shared/mail-tasks.ts";
import { queueNextLook } from "./message-look.ts";

/** Between two runs while messages are left. */
const GAP_MS = 15_000;
/** The same after a run that read an older rule set than the one in force. */
const STALE_GAP_MS = 60_000;
/** The same when every message of a run stays undecided, for example because the classifier
 * fails. They are due again after half a minute, so runs at once would mostly repeat them. */
const HELD_GAP_MS = 5 * 60_000;

/** The messages that were offered to a plugin since a time and have no answer yet. Few rows are
 * open at a time. The index is named, or SQLite walks every delivery to merge the two. */
const OFFERED_SQL = `SELECT raw_key FROM routing_dispatch_outbox
    WHERE state IN ('ready','sending','retry','uncertain','revoked') AND created_at>=?1
  UNION SELECT raw_key FROM plugin_deliveries INDEXED BY plugin_deliveries_due
    WHERE state='pending' AND created_at>=?1`;

/** One run. It does a few messages, and a task goes on with others until `until`. */
export async function sweepMessages(
  env: Env,
  until = Date.now() + SWEEP_MS,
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
  if (routing.status === "stale") waits.push(STALE_GAP_MS);
  if (routing.left) waits.push(routing.left === "more" ? GAP_MS : HELD_GAP_MS);
  if (Math.max(plugins.retried, plugins.given) >= POST_ROUTING.batch) waits.push(GAP_MS);
  const gap = Math.min(...waits);
  // The Queue, or the next hourly sweep, repeats a run that could not read its configuration.
  const failed = routing.status === "invalid_config" || plugins.status === "invalid_config";
  if (!failed && Date.now() + gap < until)
    await queueMailTask(env, { task: "sweep_messages", until }, gap);
  const { status, ...counts } = plugins;
  return { routing: routing.status, processed: routing.processed, plugins: status, ...counts };
}
