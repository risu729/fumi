import { FULL_SCAN, closeScan, openScan, requestFullScan } from "../shared/scan-schedule.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import { PASS_LIMIT, observe, reconcileRoutingDispatch } from "./routing-dispatch-control.ts";
import { routeSource } from "./routing-dispatch-engine.ts";
import { INGRESS_LEASE, LEASE, recordJob } from "./routing-dispatch-job.ts";
import { MAX_ATTEMPTS, dueRetry, expireSignInRows } from "./routing-dispatch-outbox.ts";
import { DISPATCH_SOURCE_SQL, FAILED_SOURCE_SQL, source } from "./routing-dispatch-source.ts";
import {
  bindDestinationIdentity,
  sleep,
  snapshotRuntime,
  transportFor,
} from "./routing-dispatch-transport.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { RoutingTurn } from "./routing-dispatch-delivery.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "./routing-dispatch-transport.ts";

/** No job row, one for other bytes or another extraction, or an undecided (`waiting` or
 * `held`) job of an older configuration. A job decided under an older revision (`ignored`,
 * `complete` or `dead`) keeps its outcome; a new revision does not route it again
 * (owner, 2026-12-12 04:02 UTC). */
const STALE_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=e.raw_sha256 OR j.extraction_updated_at!=e.updated_at OR (j.revision<? AND j.state IN ('waiting','held'))`;

/** 1 for a source whose notification has a retry due: routing the source makes that
 * attempt. An owner's retry does not count, since a source may be past its owners. Takes
 * the current time; reads only the due `retry` rows, from their state index. */
const RETRY_DUE_SQL = `COALESCE(j.raw_key,'') IN (SELECT raw_key FROM routing_dispatch_outbox WHERE state='retry' AND next_attempt_at<=? AND lane='action')`;

/** A failed source's job records minus the failed job's `updated_at`; as for mail, only an
 * undecided job of an older configuration is routed again. */
const STALE_FAILED_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=s.raw_sha256 OR j.extraction_updated_at!=-p.updated_at OR (j.revision<? AND j.state IN ('waiting','held'))`;

/** An SMS without a current job: none, one for other bytes, or an undecided job of an older
 * configuration. */
const STALE_SMS_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=m.raw_sha256 OR (j.revision<? AND j.state IN ('waiting','held'))`;

/** Every pass looks for SMS of the last day without a current job; the hourly full pass
 * looks across all of them, as it does for mail. */
const SMS_RECENT_MS = 24 * 60 * 60 * 1000;

/** Scheduler mount: absent/disabled private configuration never starts external IO. */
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
      /* Retried by the next scheduled pass. */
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
  await bindDestinationIdentity(config, transportFor(env, runtime));
  const db = env.MAIL_CATALOG.withSession("first-primary");
  // Sources that arrive while dispatch is paused, draining, stale or disabled get no job
  // row, from the Workflow hook or from Cron; the first scheduled run after it becomes
  // active again looks for them across the whole catalog. Without a configuration object
  // the stage touches D1 only to expire sign-in offers.
  const inactive = async <T>(result: T) => {
    await requestFullScan(db, "routing_dispatch");
    return result;
  };
  const state = await observe(db, config);
  if (!config.artifact.enabled) {
    await expire();
    return inactive({ status: "disabled", processed: 0 });
  }
  await reconcileRoutingDispatch(env, runtime, rawKey);
  const active = state === "draining" ? await observe(db, config) : state;
  if (active !== "active") return inactive({ status: active, processed: 0 });
  const now = runtime.now?.() ?? Date.now();
  let processed = 0;
  const budget = { remaining: PASS_LIMIT };
  const fingerprint = String(config.artifact.revision);
  const window = sweep ? await openScan(db, "routing_dispatch", fingerprint, now) : FULL_SCAN;
  type Row = { raw_key: string; raw_sha256: string; updated_at: number };
  type DueRow = Row & { due_at: number; retry_due: number };
  /** Failed sources without a current job and (with `due`) their due retries. Failed
   * jobs are few: the selection reads only `failed` rows of the processing_jobs state
   * index. */
  const failedRows = async (due: boolean) =>
    (
      await db
        .prepare(`SELECT s.raw_key,s.raw_sha256,-p.updated_at AS updated_at,COALESCE(j.next_attempt_at,0) AS due_at,${RETRY_DUE_SQL} AS retry_due FROM processing_jobs p
      CROSS JOIN archive_sources s ON s.raw_key=p.raw_key LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key
      WHERE ${FAILED_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_FAILED_JOB_SQL}${due ? " OR (j.state IN ('waiting','held') AND j.next_attempt_at<=?)" : ""})
      ORDER BY retry_due DESC,COALESCE(j.next_attempt_at,0),s.raw_key LIMIT ?`)
        .bind(now, Date.now(), config.artifact.revision, ...(due ? [now] : []), PASS_LIMIT)
        .all<DueRow>()
    ).results;
  /** SMS without a current job, or whose owners declined or failed at ingest and are due
   * for ordinary routing: those of the last day (the `received_at` index), or all of them.
   * SMS rows are few. No Workflow hook names an SMS, so only Cron routes them. */
  const smsRows = async (scope: "recent" | "all") =>
    (
      await db
        .prepare(`SELECT m.raw_key,m.raw_sha256,0 AS updated_at,COALESCE(j.next_attempt_at,0) AS due_at FROM sms_messages m
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=m.raw_key
      WHERE ${scope === "recent" ? "m.received_at>=?" : "1"}
      AND COALESCE(j.lease_until,0)<=? AND (${STALE_SMS_JOB_SQL}
      OR (j.state='waiting' AND j.failure_code IN ('owner_declined','owner_failed') AND j.next_attempt_at<=?))
      ORDER BY COALESCE(j.next_attempt_at,0),m.raw_key LIMIT ?`)
        .bind(
          ...(scope === "recent" ? [new Date(now - SMS_RECENT_MS).toISOString()] : []),
          Date.now(),
          config.artifact.revision,
          now,
          PASS_LIMIT,
        )
        .all<Row & { due_at: number }>()
    ).results;
  /** Due retries of SMS jobs, read from the job side like mail's. */
  const dueSmsRows = async () =>
    (
      await db
        .prepare(`SELECT m.raw_key,m.raw_sha256,0 AS updated_at,j.next_attempt_at AS due_at,${RETRY_DUE_SQL} AS retry_due FROM routing_dispatch_jobs j
      CROSS JOIN sms_messages m ON m.raw_key=j.raw_key
      WHERE j.state IN ('waiting','held') AND j.next_attempt_at<=? AND j.lease_until<=?
      ORDER BY retry_due DESC,j.next_attempt_at,m.raw_key LIMIT ?`)
        .bind(now, now, Date.now(), PASS_LIMIT)
        .all<DueRow>()
    ).results;
  let rows: Row[];
  let uncovered = 0;
  if (rawKey !== undefined) {
    // The Workflow hook names one source: read it by key. A `? IS NULL OR e.raw_key=?`
    // filter cannot use the key and read every extraction for each hook call.
    rows = (
      await db
        .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
      WHERE e.raw_key=? AND ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_JOB_SQL} OR j.state IN ('waiting','held','ignored'))
      LIMIT ?`)
        .bind(rawKey, Date.now(), config.artifact.revision, PASS_LIMIT)
        .all<Row>()
    ).results;
    // The same hook runs after a MIME failure (ADR 0007).
    if (!rows.length)
      rows = (
        await db
          .prepare(`SELECT s.raw_key,s.raw_sha256,-p.updated_at AS updated_at FROM processing_jobs p
      JOIN archive_sources s ON s.raw_key=p.raw_key LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key
      WHERE p.raw_key=? AND ${FAILED_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_FAILED_JOB_SQL} OR j.state IN ('waiting','held','ignored'))
      LIMIT ?`)
          .bind(rawKey, Date.now(), config.artifact.revision, PASS_LIMIT)
          .all<Row>()
      ).results;
  } else if (!sweep) {
    rows = (
      await db
        .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
      WHERE ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_JOB_SQL} OR (j.state IN ('waiting','held') AND j.next_attempt_at<=?))
      ORDER BY COALESCE(j.next_attempt_at,0),e.raw_key LIMIT ?`)
        .bind(Date.now(), config.artifact.revision, now, PASS_LIMIT)
        .all<Row>()
    ).results;
    if (rows.length < PASS_LIMIT)
      rows.push(...(await failedRows(true)).slice(0, PASS_LIMIT - rows.length));
    for (const more of [() => smsRows("all"), dueSmsRows]) {
      if (rows.length >= PASS_LIMIT) break;
      const chosen = new Set(rows.map((row) => row.raw_key));
      // oxlint-disable-next-line no-await-in-loop -- Only while slots are left.
      for (const row of await more())
        if (rows.length < PASS_LIMIT && !chosen.has(row.raw_key)) rows.push(row);
    }
  } else {
    // The MIME Workflow dispatches each new source itself. A full pass (scan-schedule.ts)
    // looks for sources without a current job; due retries come from the indexed query
    // below, so they cannot keep a full pass from ever coming back below its limit.
    // Failed sources are few and are found through the processing_jobs state index on
    // every pass, so a long full pass cannot keep a failure waiting for its notification.
    // SMS have no Workflow hook: each pass finds the last day's new SMS, so one waits
    // for at most one scheduled run, and a full pass finds any older one without a
    // current job. They share the pass's slots with failures, ahead of mail.
    const sms = await smsRows(window.full ? "all" : "recent");
    const failed = [...(await failedRows(false)), ...sms];
    const full = window.full
      ? (
          await db
            .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at,${RETRY_DUE_SQL} AS retry_due FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
      WHERE ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=? AND (${STALE_JOB_SQL})
      ORDER BY retry_due DESC,COALESCE(j.next_attempt_at,0),e.raw_key LIMIT ?`)
            .bind(now, Date.now(), config.artifact.revision, PASS_LIMIT)
            .all<Row>()
        ).results
      : [];
    const picked = new Set([...failed, ...full].map((row) => row.raw_key));
    const due = (
      await db
        .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at,j.next_attempt_at AS due_at,${RETRY_DUE_SQL} AS retry_due FROM routing_dispatch_jobs j CROSS JOIN mail_extractions e ON e.raw_key=j.raw_key
      CROSS JOIN archive_sources s ON s.raw_key=e.raw_key
      WHERE j.state IN ('waiting','held') AND j.next_attempt_at<=? AND j.lease_until<=? AND ${DISPATCH_SOURCE_SQL}
      ${window.full ? `AND NOT (${STALE_JOB_SQL})` : ""}
      ORDER BY retry_due DESC,j.next_attempt_at,e.raw_key LIMIT ?`)
        // A full pass already reads the stale jobs (an older revision's held jobs are both
        // stale and due): leaving them out here keeps them from filling the retries.
        .bind(now, now, Date.now(), ...(window.full ? [config.artifact.revision] : []), PASS_LIMIT)
        .all<DueRow>()
    ).results;
    // Due failures and due SMS share the retries with due extractions: first a mail whose
    // notification has a retry due, then the oldest.
    const retries = [...due, ...(await failedRows(true)), ...(await dueSmsRows())]
      .filter((row) => !picked.has(row.raw_key))
      .sort(
        (a, b) =>
          b.retry_due - a.retry_due || a.due_at - b.due_at || (a.raw_key < b.raw_key ? -1 : 1),
      );
    // On a full pass one slot stays with the first due retry, so a backlog of sources
    // without a current job (after an outage, or a new revision that re-routes many held
    // jobs) cannot hold a live mail's retry for hours, and held retries take at most the
    // slots the full pass leaves plus that one. Between full passes failures and new SMS
    // still come first.
    const cap = window.full && retries.length ? PASS_LIMIT - 1 : PASS_LIMIT;
    // A full-pass source left out for a failure or a retry keeps the scan open for the
    // next pass. So does a full pass whose SMS filled the limit: older SMS may be behind
    // them.
    uncovered =
      failed.length + full.length > cap || (window.full && sms.length >= PASS_LIMIT)
        ? PASS_LIMIT
        : full.length;
    rows = [...failed, ...full].slice(0, cap);
    const chosen = new Set(rows.map((row) => row.raw_key));
    for (const row of retries) {
      if (rows.length >= PASS_LIMIT) break;
      if (chosen.has(row.raw_key)) continue;
      chosen.add(row.raw_key);
      rows.push(row);
    }
  }
  for (const row of rows) {
    // oxlint-disable-next-line no-await-in-loop -- Per-source leases and a three-source batch bound scheduled work.
    const item = await source(db, row.raw_key);
    if (!item) {
      // oxlint-disable-next-line no-await-in-loop -- Persist fixed failures so malformed metadata cannot starve later sources.
      await db
        .prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,failure_code,outcome,next_attempt_at,updated_at)
          VALUES(?,?,?,?,'held','invalid_source','unknown',?,?) ON CONFLICT(raw_key) DO UPDATE SET
          source_sha256=excluded.source_sha256,extraction_updated_at=excluded.extraction_updated_at,
          revision=excluded.revision,state='held',failure_code='invalid_source',rule_id=NULL,outcome='unknown',
          spam=NULL,next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at
          WHERE routing_dispatch_jobs.lease_until<=?`)
        .bind(
          row.raw_key,
          row.raw_sha256,
          row.updated_at,
          config.artifact.revision,
          now + 60_000,
          now,
          Date.now(),
        )
        .run();
      continue;
    }
    const token = crypto.randomUUID();
    // The job row and the compare-and-set lease in one round trip, before any
    // asynchronous classification or adapter work.
    // oxlint-disable-next-line no-await-in-loop -- Per-source leases allow urgent owners to avoid unrelated classifier work.
    const [, lease] = await db.batch([
      db
        .prepare(`INSERT OR IGNORE INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,updated_at)
        VALUES(?,?,?,?,'waiting',?)`)
        .bind(item.rawKey, item.rawSha256, item.extractionUpdatedAt, config.artifact.revision, now),
      db
        .prepare(
          `UPDATE routing_dispatch_jobs SET lease_token=?,lease_until=? WHERE raw_key=? AND lease_until<=?`,
        )
        .bind(token, Date.now() + LEASE, item.rawKey, Date.now()),
    ]);
    if ((lease?.meta.changes ?? 0) === 0) continue;
    processed++;
    const turn: RoutingTurn = { env, db, config, token, runtime, budget };
    try {
      // oxlint-disable-next-line no-await-in-loop -- Complete each lane's durable decision before advancing.
      await routeSource(turn, item);
    } catch {
      // oxlint-disable-next-line no-await-in-loop -- Poison metadata cannot starve later sources.
      await recordJob(turn, item, now, { state: "held", reason: "processing_unavailable" });
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- Release only the exact acquired source lease.
      await db
        .prepare(
          "UPDATE routing_dispatch_jobs SET lease_token=NULL,lease_until=0 WHERE raw_key=? AND lease_token=?",
        )
        .bind(item.rawKey, token)
        .run();
    }
  }
  // Each selected source now has a job row; a full pass that found fewer than PASS_LIMIT
  // left no source without a current job.
  if (sweep && window.full && uncovered < PASS_LIMIT)
    await closeScan(db, "routing_dispatch", fingerprint, window, now);
  return { status: "complete", processed };
}

/** The longest a hook waits in place for one retry to come due: an owner's quick
 * retries, not a webhook's minutes. */
const RETRY_WAIT_LIMIT = 4000;

/** Immediate MIME-completion hook. An offer that got a guaranteed no-effect answer is
 * retried in place while it comes due within four seconds (an owner's 1, 2 and 4 second
 * retries), independently of the five-minute repair
 * cadence; status reconciliation still precedes uncertain work. While another pass, such
 * as the offer at ingress, holds the source's lease, it waits up to four
 * seconds and looks again. */
export async function dispatchRoutingSource(
  env: RoutingDispatchEnvironment,
  rawKey: string,
  runtime: RoutingDispatchRuntime = {},
) {
  let result = await repairRoutingDispatch(env, runtime, rawKey);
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
    result = await repairRoutingDispatch(env, runtime, rawKey);
  }
  return result;
}
