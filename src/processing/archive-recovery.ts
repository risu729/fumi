/**
 * Brings mail and SMS that R2 holds into the catalog and starts their processing, when their
 * own request did not get to it ([the audits](../../docs/archive-catalog.md#audits)). It never
 * sends or forwards mail.
 */
import { auditPage, recordForeignKeys } from "../catalog/archive-audit.ts";
import { ARCHIVE_LIMITS } from "../catalog/limits.ts";
import { indexArchiveSourceAgain } from "../catalog/reconcile.ts";
import { readCheckpoint } from "../catalog/catalog.ts";
import { logStageError, safeRawKeyContext } from "../shared/error-summary.ts";
import { queueMailTask } from "../shared/mail-tasks.ts";
import { finishSms } from "../sms/sms-ingest.ts";
import { requestProcessing } from "./processing-jobs.ts";
import { startSmsProcessing } from "./sms-processing.ts";

const PREFIXES = ["ingest/", "sms/"] as const;
const DAY_MS = 24 * 60 * 60_000;

export const ARCHIVE_AUDIT_LIMITS = {
  /** UTC days that the hourly audit covers, today included.
   * Choice: the Queue of R2's events finds a gap within a minute or two; this finds one while
   * that Queue is broken. Older mail needs the full audit. */
  days: 3,
  /** Messages that one hourly audit brings in. The next one goes on.
   * From: each makes some ten calls of about 0.1 s, so about two of the cron's 15 minutes. */
  recoveries: 100,
  /** A run of the full audit starts no further page after this long, or after bringing in
   * `runRecoveries` messages: it goes on in a task of its own.
   * Platform: a consumer is stopped after 15 minutes, which it shares with its batch. */
  runMs: 60_000,
  /** From: about a minute at some ten calls for each. */
  runRecoveries: 50,
  /** Objects in one of its pages, so about half as many messages: a page is never cut short.
   * From: twice `runRecoveries` messages, should all of them be missing. */
  runPage: 200,
} as const;

/**
 * Brings in one message, whatever of it is there already. `settled` is one to leave as it is,
 * now and later: an SMS that came twice or is malformed, a mail that the catalog has under
 * another key, or one with an object that cannot be read. `deferred` is in the catalog and its
 * processing could not be started yet. Throws when it could not be brought in.
 */
export async function recoverSource(
  env: Env,
  rawKey: string,
): Promise<"recovered" | "deferred" | "settled"> {
  if (rawKey.startsWith("sms/")) {
    const outcome = await finishSms(env, rawKey);
    // Somebody has to look at it: it is never turned into a row.
    if (outcome === "invalid") throw Object.assign(new Error(), { code: "sms_not_verified" });
    if (outcome !== "stored") return "settled";
    return (await startSmsProcessing(env, rawKey)) ? "recovered" : "deferred";
  }
  const { indexed, rawState, receiptState } = await indexArchiveSourceAgain(
    env.MAIL_ARCHIVE,
    env.MAIL_CATALOG,
    rawKey,
    { tries: ARCHIVE_LIMITS.commitTries },
  );
  if (!indexed) return "settled";
  const started = await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, rawKey);
  if (rawState === "invalid" || receiptState === "invalid") return "settled";
  return started === "deferred" ? "deferred" : "recovered";
}

/** Brings in messages until `most` of them took work. One that fails holds no other. */
async function recoverAll(env: Env, rawKeys: readonly string[], most: number) {
  const done = { recovered: 0, failed: 0, settled: 0 };
  for (const rawKey of rawKeys) {
    if (done.recovered + done.failed >= most) break;
    try {
      // oxlint-disable-next-line no-await-in-loop -- Rare, and each makes some ten calls.
      const outcome = await recoverSource(env, rawKey);
      // The repair of the processing jobs or the sweep of messages starts a deferred one.
      done[outcome === "settled" ? "settled" : "recovered"] += 1;
    } catch (error) {
      done.failed += 1;
      logStageError("archive_recovery", "deferred", error, { ...safeRawKeyContext(rawKey) });
    }
  }
  return done;
}

const none = () => ({ listed: 0, recovered: 0, failed: 0, settled: 0, waiting: 0, gaps: 0 });

/** The hourly audit: the mail and SMS of the last days. */
export async function auditRecentArchive(env: Env, now = Date.now()) {
  const total = { ...none(), left: 0 };
  for (const prefix of PREFIXES)
    for (let back = 0; back < ARCHIVE_AUDIT_LIMITS.days; back++) {
      const day = `${prefix}${new Date(now - back * DAY_MS).toISOString().slice(0, 10)}/`;
      let after: string | null = null;
      do {
        // oxlint-disable-next-line no-await-in-loop -- Pages follow each other.
        const page = await auditPage(env, day, after, now);
        const room = ARCHIVE_AUDIT_LIMITS.recoveries - total.recovered - total.failed;
        // oxlint-disable-next-line no-await-in-loop -- As above.
        const done = await recoverAll(env, page.differing, room);
        // oxlint-disable-next-line no-await-in-loop -- As above.
        await recordForeignKeys(env.MAIL_CATALOG, page.foreign);
        total.listed += page.listed;
        total.waiting += page.waiting;
        total.gaps += page.gaps;
        total.recovered += done.recovered;
        total.failed += done.failed;
        total.settled += done.settled;
        total.left += page.differing.length - done.recovered - done.failed - done.settled;
        after = page.next;
      } while (after !== null);
    }
  return total;
}

/** Starts an audit of the whole archive, from the beginning also when one runs. False when its
 * task was not queued. */
export async function startArchiveAudit(env: Env): Promise<boolean> {
  await env.MAIL_CATALOG.prepare("UPDATE archive_scan SET cursor=? WHERE id=1")
    .bind(PREFIXES[0])
    .run();
  return queueMailTask(env, { task: "audit_archive" });
}

/**
 * The task `audit_archive`: goes on with the full audit from its place in `archive_scan`, and
 * queues the next run. Of two runs at the same place, the one that comes second ends there.
 */
export async function auditWholeArchive(env: Env, now = Date.now()): Promise<void> {
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const start = Date.now();
  const total = none();
  let { cursor } = await readCheckpoint(db);
  let status: "running" | "complete" | "overtaken" = "running";
  while (
    cursor !== null &&
    status === "running" &&
    Date.now() - start < ARCHIVE_AUDIT_LIMITS.runMs &&
    total.recovered + total.failed < ARCHIVE_AUDIT_LIMITS.runRecoveries
  ) {
    const at = cursor;
    const index = PREFIXES.findIndex((prefix) => at.startsWith(prefix));
    // A place that an older Worker left: from the beginning.
    const prefix = PREFIXES[index] ?? PREFIXES[0];
    // oxlint-disable-next-line no-await-in-loop -- Pages follow each other.
    const page = await auditPage(
      env,
      prefix,
      index < 0 ? null : at,
      now,
      ARCHIVE_AUDIT_LIMITS.runPage,
    );
    // oxlint-disable-next-line no-await-in-loop -- As above.
    const done = await recoverAll(env, page.differing, Infinity);
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await recordForeignKeys(env.MAIL_CATALOG, page.foreign);
    total.listed += page.listed;
    total.waiting += page.waiting;
    total.gaps += page.gaps;
    total.recovered += done.recovered;
    total.failed += done.failed;
    total.settled += done.settled;
    cursor = page.next ?? PREFIXES[PREFIXES.indexOf(prefix) + 1] ?? null;
    // oxlint-disable-next-line no-await-in-loop -- As above.
    const moved = await db
      .prepare("UPDATE archive_scan SET cursor=?,pass=pass+? WHERE id=1 AND cursor=?")
      .bind(cursor, cursor === null ? 1 : 0, at)
      .run();
    if (!moved.meta.changes) status = "overtaken";
    else if (cursor === null) status = "complete";
  }
  // A task that came again after the end.
  if (cursor === null && status === "running") return;
  console.log(JSON.stringify({ event: "archive_full_audit", status, ...total }));
  if (status === "running" && !(await queueMailTask(env, { task: "audit_archive" })))
    throw new Error("The full audit was not queued");
}
