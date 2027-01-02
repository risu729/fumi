// The sources a pass routes: those without a current job, and those whose job is due again.
import { PASS_LIMIT } from "./routing-dispatch-control.ts";
import { DISPATCH_SOURCE_SQL, FAILED_SOURCE_SQL, SMS_PREFIX } from "./routing-dispatch-source.ts";

/** What a selection compares jobs with. */
export interface Selection {
  db: D1DatabaseSession;
  /** The configuration revision in force. */
  revision: number;
  now: number;
}
/** A source to route. */
export interface SelectedRow {
  raw_key: string;
  raw_sha256: string;
  updated_at: number;
}
type DueRow = SelectedRow & { due_at: number };

/** No job row, one for other bytes or another extraction, or an undecided (`waiting` or
 * `held`) job of an older configuration. A job decided under an older revision (`ignored`,
 * `complete` or `dead`) keeps its outcome; a new revision does not route it again
 * (owner, 2026-12-12 04:02 UTC). */
const STALE_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=e.raw_sha256 OR j.extraction_updated_at!=e.updated_at OR (j.revision<? AND j.state IN ('waiting','held'))`;

/** A failed source's job records minus the failed job's `updated_at`; as for mail, only an
 * undecided job of an older configuration is routed again. */
const STALE_FAILED_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=s.raw_sha256 OR j.extraction_updated_at!=-p.updated_at OR (j.revision<? AND j.state IN ('waiting','held'))`;

/** An SMS without a current job: none, one for other bytes, or an undecided job of an older
 * configuration. */
const STALE_SMS_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=m.raw_sha256 OR (j.revision<? AND j.state IN ('waiting','held'))`;

/** Every pass looks for SMS of the last day without a current job; the hourly full pass
 * looks across all of them, as it does for mail. */
const SMS_RECENT_MS = 24 * 60 * 60 * 1000;

/** Failed sources without a current job and (with `due`) their due retries. Failed
 * jobs are few: the selection reads only `failed` rows of the processing_jobs state
 * index. */
const failedRows = async ({ db, revision, now }: Selection, due: boolean) =>
  (
    await db
      .prepare(`SELECT s.raw_key,s.raw_sha256,-p.updated_at AS updated_at,COALESCE(j.next_attempt_at,0) AS due_at FROM processing_jobs p
    CROSS JOIN archive_sources s ON s.raw_key=p.raw_key LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key
    WHERE ${FAILED_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
    AND (${STALE_FAILED_JOB_SQL}${due ? " OR (j.state IN ('waiting','held') AND j.next_attempt_at<=?)" : ""})
    ORDER BY COALESCE(j.next_attempt_at,0),s.raw_key LIMIT ?`)
      .bind(Date.now(), revision, ...(due ? [now] : []), PASS_LIMIT)
      .all<DueRow>()
  ).results;

/** SMS without a current job, or whose owners declined or failed at ingest and are due
 * for ordinary routing: those of the last day (the `received_at` index), or all of them.
 * SMS rows are few. The Workflow routes a new SMS at once (`namedSource`); this finds one
 * whose Workflow did not run. */
const smsRows = async ({ db, revision, now }: Selection, scope: "recent" | "all") =>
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
        revision,
        now,
        PASS_LIMIT,
      )
      .all<DueRow>()
  ).results;

/** Due retries of SMS jobs, read from the job side like mail's. */
const dueSmsRows = async ({ db, now }: Selection) =>
  (
    await db
      .prepare(`SELECT m.raw_key,m.raw_sha256,0 AS updated_at,j.next_attempt_at AS due_at FROM routing_dispatch_jobs j
    CROSS JOIN sms_messages m ON m.raw_key=j.raw_key
    WHERE j.state IN ('waiting','held') AND j.next_attempt_at<=? AND j.lease_until<=?
    ORDER BY j.next_attempt_at,m.raw_key LIMIT ?`)
      .bind(now, Date.now(), PASS_LIMIT)
      .all<DueRow>()
  ).results;

/** The SMS that a hook names: one without a current job, or whose job is undecided (`again`). */
const namedSms = async (db: D1DatabaseSession, again: string, binds: unknown[]) =>
  (
    await db
      .prepare(`SELECT m.raw_key,m.raw_sha256,0 AS updated_at FROM sms_messages m
    LEFT JOIN routing_dispatch_jobs j ON j.raw_key=m.raw_key
    WHERE m.raw_key=? AND COALESCE(j.lease_until,0)<=?
    AND (${STALE_SMS_JOB_SQL} OR ${again}) LIMIT ?`)
      .bind(...binds)
      .all<SelectedRow>()
  ).results;

/** The one source that a hook names, when it may be routed again. With `undecided`, as for a
 * scheduled pass, a decided source keeps its outcome and a held one waits until it is due. */
export async function namedSource(
  { db, revision, now }: Selection,
  rawKey: string,
  undecided: boolean,
): Promise<SelectedRow[]> {
  const sms = rawKey.startsWith(SMS_PREFIX);
  const again = undecided
    ? "j.state='waiting' OR (j.state='held' AND j.next_attempt_at<=?)"
    : `j.state IN ('waiting','held'${sms ? "" : ",'ignored'"})`;
  const binds = [rawKey, Date.now(), revision, ...(undecided ? [now] : []), PASS_LIMIT];
  if (sms) return namedSms(db, again, binds);
  // Read by key. A `? IS NULL OR e.raw_key=?`
  // filter cannot use the key and read every extraction for each hook call.
  const rows = (
    await db
      .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
    LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
    WHERE e.raw_key=? AND ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
    AND (${STALE_JOB_SQL} OR ${again})
    LIMIT ?`)
      .bind(...binds)
      .all<SelectedRow>()
  ).results;
  // The same hook runs after a MIME failure (ADR 0007).
  if (rows.length) return rows;
  return (
    await db
      .prepare(`SELECT s.raw_key,s.raw_sha256,-p.updated_at AS updated_at FROM processing_jobs p
    JOIN archive_sources s ON s.raw_key=p.raw_key LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key
    WHERE p.raw_key=? AND ${FAILED_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
    AND (${STALE_FAILED_JOB_SQL} OR ${again})
    LIMIT ?`)
      .bind(...binds)
      .all<SelectedRow>()
  ).results;
}

/** The sources an unscheduled pass routes: those without a current job, and
 * those that are due. */
export async function dueSources(selection: Selection): Promise<SelectedRow[]> {
  const { db, revision, now } = selection;
  const rows = (
    await db
      .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
    LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
    WHERE ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
    AND (${STALE_JOB_SQL} OR (j.state IN ('waiting','held') AND j.next_attempt_at<=?))
    ORDER BY COALESCE(j.next_attempt_at,0),e.raw_key LIMIT ?`)
      .bind(Date.now(), revision, now, PASS_LIMIT)
      .all<SelectedRow>()
  ).results;
  if (rows.length < PASS_LIMIT)
    rows.push(...(await failedRows(selection, true)).slice(0, PASS_LIMIT - rows.length));
  for (const more of [() => smsRows(selection, "all"), () => dueSmsRows(selection)]) {
    if (rows.length >= PASS_LIMIT) break;
    const chosen = new Set(rows.map((row) => row.raw_key));
    // oxlint-disable-next-line no-await-in-loop -- Only while slots are left.
    for (const row of await more())
      if (rows.length < PASS_LIMIT && !chosen.has(row.raw_key)) rows.push(row);
  }
  return rows;
}

/** The sources a scheduled pass routes. `uncovered` is below the limit when a `full` pass left
 * no source without a current job. */
export async function sweepSources(
  selection: Selection,
  full: boolean,
): Promise<{ rows: SelectedRow[]; uncovered: number }> {
  const { db, revision, now } = selection;
  // The MIME Workflow dispatches each new source itself. A full pass (scan-schedule.ts)
  // looks for sources without a current job; due retries come from the indexed query
  // below, so they cannot keep a full pass from ever coming back below its limit.
  // Failed sources are few and are found through the processing_jobs state index on
  // every pass, so a long full pass cannot keep a failure waiting for its notification.
  // Each pass also finds the last day's SMS whose Workflow did not run, so one waits for
  // at most one scheduled run, and a full pass finds any older one without a current job.
  // They share the pass's slots with failures, ahead of mail.
  const sms = await smsRows(selection, full ? "all" : "recent");
  const failed = [...(await failedRows(selection, false)), ...sms];
  const stale = full
    ? (
        await db
          .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
    LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
    WHERE ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=? AND (${STALE_JOB_SQL})
    ORDER BY COALESCE(j.next_attempt_at,0),e.raw_key LIMIT ?`)
          .bind(Date.now(), revision, PASS_LIMIT)
          .all<SelectedRow>()
      ).results
    : [];
  const picked = new Set([...failed, ...stale].map((row) => row.raw_key));
  const due = (
    await db
      .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at,j.next_attempt_at AS due_at FROM routing_dispatch_jobs j CROSS JOIN mail_extractions e ON e.raw_key=j.raw_key
    CROSS JOIN archive_sources s ON s.raw_key=e.raw_key
    WHERE j.state IN ('waiting','held') AND j.next_attempt_at<=? AND j.lease_until<=? AND ${DISPATCH_SOURCE_SQL}
    ${full ? `AND NOT (${STALE_JOB_SQL})` : ""}
    ORDER BY j.next_attempt_at,e.raw_key LIMIT ?`)
      // A full pass already reads the stale jobs (an older revision's held jobs are both
      // stale and due): leaving them out here keeps them from filling the retries.
      .bind(now, Date.now(), ...(full ? [revision] : []), PASS_LIMIT)
      .all<DueRow>()
  ).results;
  // Due failures and due SMS share the retries with due extractions, the oldest first.
  const retries = [...due, ...(await failedRows(selection, true)), ...(await dueSmsRows(selection))]
    .filter((row) => !picked.has(row.raw_key))
    .sort((a, b) => a.due_at - b.due_at || (a.raw_key < b.raw_key ? -1 : 1));
  // On a full pass one slot stays with the first due retry, so a backlog of sources
  // without a current job (after an outage, or a new revision that re-routes many held
  // jobs) cannot hold a live mail's retry for hours, and held retries take at most the
  // slots the full pass leaves plus that one. Between full passes failures and new SMS
  // still come first.
  const cap = full && retries.length ? PASS_LIMIT - 1 : PASS_LIMIT;
  // A full-pass source left out for a failure or a retry keeps the scan open for the
  // next pass. So does a full pass whose SMS filled the limit: older SMS may be behind
  // them.
  const uncovered =
    failed.length + stale.length > cap || (full && sms.length >= PASS_LIMIT)
      ? PASS_LIMIT
      : stale.length;
  const rows = [...failed, ...stale].slice(0, cap);
  const chosen = new Set(rows.map((row) => row.raw_key));
  for (const row of retries) {
    if (rows.length >= PASS_LIMIT) break;
    if (chosen.has(row.raw_key)) continue;
    chosen.add(row.raw_key);
    rows.push(row);
  }
  return { rows, uncovered };
}
