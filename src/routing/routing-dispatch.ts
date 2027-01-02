import { FULL_SCAN, closeScan, openScan, requestFullScan } from "../shared/scan-schedule.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import { PASS_LIMIT, observe, reconcileRoutingDispatch } from "./routing-dispatch-control.ts";
import { routeSource } from "./routing-dispatch-engine.ts";
import {
  INGRESS_LEASE,
  LEASE,
  leaseStatements,
  recordJob,
  releaseStatement,
} from "./routing-dispatch-job.ts";
import { MAX_ATTEMPTS, dueRetry, expireSignInRows } from "./routing-dispatch-outbox.ts";
import { dueSources, namedSource, sweepSources } from "./routing-dispatch-selection.ts";
import { source } from "./routing-dispatch-source.ts";
import { sleep, snapshotRuntime } from "./routing-dispatch-transport.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { RoutingTurn } from "./routing-dispatch-delivery.ts";
import type { SelectedRow, Selection } from "./routing-dispatch-selection.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "./routing-dispatch-transport.ts";

/** Holds the job of a source that cannot be read, such as one with malformed metadata. */
async function holdInvalidSource(
  { db, revision, now }: Selection,
  row: SelectedRow,
): Promise<void> {
  await db
    .prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,failure_code,outcome,next_attempt_at,updated_at)
      VALUES(?,?,?,?,'held','invalid_source','unknown',?,?) ON CONFLICT(raw_key) DO UPDATE SET
      source_sha256=excluded.source_sha256,extraction_updated_at=excluded.extraction_updated_at,
      revision=excluded.revision,state='held',failure_code='invalid_source',rule_id=NULL,outcome='unknown',
      spam=NULL,next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at
      WHERE routing_dispatch_jobs.lease_until<=?`)
    .bind(row.raw_key, row.raw_sha256, row.updated_at, revision, now + 60_000, now, Date.now())
    .run();
}

/** Scheduler mount: absent/disabled private configuration never starts external IO. A
 * `scheduled` pass never routes a decided source again: across all sources it reads at the scan
 * cadence, and with `rawKey` it is the look at one message. A sweep that did as much as it may
 * answers in `left` whether it decided any of its messages. */
export async function repairRoutingDispatch(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime = {},
  rawKey?: string,
  scheduled = false,
) {
  runtime = snapshotRuntime(env, runtime);
  const sweep = scheduled && rawKey === undefined;
  // Codes and links leave D1 after 15 minutes even while dispatch is off or its
  // configuration is refused (ADR 0014 decision 9).
  // Best effort, on every call while dispatch is off (one UPDATE on the state index): a
  // failure here is not a dispatch failure, and the next pass tries again.
  const expire = async () => {
    try {
      await expireSignInRows(
        env.MAIL_CATALOG.withSession("first-primary"),
        runtime.now?.() ?? Date.now(),
      );
    } catch {
      /* Retried by the next sweep. */
    }
  };
  let config: DispatchConfiguration | null;
  try {
    config = await loadDispatchConfiguration(env);
  } catch {
    await expire();
    return { status: "invalid_config", processed: 0 };
  }
  if (!config) {
    await expire();
    return { status: "disabled", processed: 0 };
  }
  const db = env.MAIL_CATALOG.withSession("first-primary");
  // Sources that arrive while dispatch is paused, stale or disabled get no job
  // row, from the Workflow hook or from Cron; the first scheduled run after it becomes
  // active again looks for them across the whole catalog. Without a configuration object
  // the stage touches D1 only to expire sign-in offers.
  const inactive = async <T>(result: T) => {
    await requestFullScan(db, "routing_dispatch");
    return result;
  };
  const state = await observe(db, config);
  if (!config.stored.enabled) {
    await expire();
    return inactive({ status: "disabled", processed: 0 });
  }
  await reconcileRoutingDispatch(env, runtime, rawKey);
  if (state !== "active") return inactive({ status: state, processed: 0 });
  const now = runtime.now?.() ?? Date.now();
  let processed = 0;
  const budget = { remaining: PASS_LIMIT };
  const fingerprint = String(config.stored.id);
  const window = sweep ? await openScan(db, "routing_dispatch", fingerprint, now) : FULL_SCAN;
  const selection: Selection = { db, revision: config.stored.id, now };
  const { rows, uncovered } = sweep
    ? await sweepSources(selection, window.full)
    : {
        rows: await (rawKey === undefined
          ? dueSources(selection)
          : namedSource(selection, rawKey, scheduled)),
        uncovered: 0,
      };
  for (const row of rows) {
    // oxlint-disable-next-line no-await-in-loop -- Per-source leases and a three-source batch bound scheduled work.
    const item = await source(db, row.raw_key);
    if (!item) {
      // oxlint-disable-next-line no-await-in-loop -- Persist fixed failures so malformed metadata cannot starve later sources.
      await holdInvalidSource(selection, row);
      continue;
    }
    const turn: RoutingTurn = { env, db, config, token: crypto.randomUUID(), runtime, budget };
    // The job row and the compare-and-set lease in one round trip, before any
    // asynchronous classification or adapter work.
    // oxlint-disable-next-line no-await-in-loop -- Per-source leases allow urgent owners to avoid unrelated classifier work.
    const [, lease] = await db.batch(leaseStatements(turn, item, now, LEASE));
    if ((lease?.meta.changes ?? 0) === 0) continue;
    processed++;
    try {
      // oxlint-disable-next-line no-await-in-loop -- Complete each lane's durable decision before advancing.
      await routeSource(turn, item);
    } catch {
      // oxlint-disable-next-line no-await-in-loop -- Poison metadata cannot starve later sources.
      await recordJob(turn, item, now, { state: "held", reason: "processing_unavailable" });
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- Before the next source.
      await releaseStatement(turn, item).run();
    }
  }
  // Each selected source now has a job row; a full pass that found fewer than PASS_LIMIT
  // left no source without a current job.
  if (sweep && window.full && uncovered < PASS_LIMIT)
    await closeScan(db, "routing_dispatch", fingerprint, window, now);
  if (!sweep || rows.length < PASS_LIMIT) return { status: "complete", processed };
  const left = (await anyDecided(db, rows)) ? ("more" as const) : ("undecided" as const);
  return { status: "complete", processed, left };
}

/** Whether the sweep got on with one of these messages. Those that stay undecided come first
 * again when they are due. */
const anyDecided = (db: D1DatabaseSession, rows: readonly { raw_key: string }[]) =>
  db
    .prepare(`SELECT 1 FROM routing_dispatch_jobs
      WHERE raw_key IN (SELECT value FROM json_each(?)) AND state NOT IN ('waiting','held') LIMIT 1`)
    .bind(JSON.stringify(rows.map((row) => row.raw_key)))
    .first();

/** The longest a hook waits in place for one retry to come due: an owner's quick
 * retries, not a webhook's minutes. */
const RETRY_WAIT_LIMIT = 4000;

/** Immediate MIME-completion hook. An offer that got a guaranteed no-effect answer is
 * retried in place while it comes due within four seconds (an owner's 1, 2 and 4 second
 * retries), independently of the looks at the message; status reconciliation still precedes
 * uncertain work. While another pass, such as the offer at ingress, holds the source's
 * lease, it waits up to four seconds and looks again. */
export async function dispatchRoutingSource(
  env: RoutingDispatchEnvironment,
  rawKey: string,
  runtime: RoutingDispatchRuntime = {},
  /** As in `repairRoutingDispatch`: a decided source keeps its outcome. */
  scheduled = false,
) {
  let result = await repairRoutingDispatch(env, runtime, rawKey, scheduled);
  for (let retries = 0; retries < MAX_ATTEMPTS - 1; retries++) {
    if (result.status !== "complete") break;
    const db = env.MAIL_CATALOG.withSession("first-primary");
    let wait: number | null;
    if (result.processed === 0) {
      // This pass routed nothing. Only a source held by a short lease, such as the
      // offer at ingress, is worth waiting for; a Cron classification's lease
      // is not, and neither is a retry row no current pass picks up.
      // oxlint-disable-next-line no-await-in-loop -- Only when this pass routed nothing.
      const lease = await db
        .prepare("SELECT lease_until FROM routing_dispatch_jobs WHERE raw_key=? AND lease_until>?")
        .bind(rawKey, Date.now())
        .first<{ lease_until: number }>();
      const left = lease ? lease.lease_until - Date.now() : null;
      wait = left !== null && left <= INGRESS_LEASE ? Math.min(left, RETRY_WAIT_LIMIT) : null;
    } else {
      // oxlint-disable-next-line no-await-in-loop -- At most four brief waits after guaranteed no-effect answers.
      const due = await dueRetry(db, rawKey);
      wait = due === null ? null : due - (runtime.now?.() ?? Date.now());
    }
    if (wait === null || wait > RETRY_WAIT_LIMIT) break;
    // oxlint-disable-next-line no-await-in-loop -- Each wait is at most four seconds, with no detached work.
    await (runtime.sleep ?? sleep)(Math.max(0, wait));
    // oxlint-disable-next-line no-await-in-loop -- Retry the same durable operation/body, never blind replay of uncertainty.
    result = await repairRoutingDispatch(env, runtime, rawKey, scheduled);
  }
  return result;
}
