/**
 * Brings mail and SMS that R2 holds into the catalog and starts their processing, when their
 * own request did not get to it ([the audits](../../docs/archive-catalog.md#audits)). It never
 * sends or forwards mail.
 */
import { auditPage, recordForeignKeys } from "../catalog/archive-audit.ts";
import { indexArchiveSourceAgain } from "../catalog/reconcile.ts";
import { readCheckpoint } from "../catalog/catalog.ts";
import { logStageError, safeRawKeyContext } from "../shared/error-summary.ts";
import { queueMailTask } from "../shared/mail-tasks.ts";
import { finishSms } from "../sms/sms-ingest.ts";
import { requestProcessing } from "./processing-jobs.ts";
import { startSmsProcessing } from "./sms-processing.ts";

const PREFIXES = ["ingest/", "sms/"] as const;
const DAY_MS = 24 * 60 * 60_000;

export const ARCHIVE_AUDIT = {
  /** UTC days that the hourly audit covers, today included. */
  days: 3,
  /** Messages that one hourly audit brings in. The next one goes on. */
  recoveries: 100,
  /** A run of the full audit starts no further page after this long, or after bringing in this
   * many messages, each some ten calls: it goes on in a task of its own. */
  runMs: 60_000,
  runRecoveries: 50,
} as const;

/** Brings in one message, whatever of it is there already. Throws when it could not. */
export async function recoverSource(env: Env, rawKey: string): Promise<void> {
  if (rawKey.startsWith("sms/")) {
    const outcome = await finishSms(env, rawKey);
    // Somebody has to look at it: it is never turned into a row.
    if (outcome === "invalid") throw Object.assign(new Error(), { code: "sms_not_verified" });
    if (outcome === "stored") await startSmsProcessing(env, rawKey);
    return;
  }
  await indexArchiveSourceAgain(env.MAIL_ARCHIVE, env.MAIL_CATALOG, rawKey, { tries: 3 });
  await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, rawKey);
}

/** One message that fails holds no other. */
async function recoverAll(env: Env, rawKeys: readonly string[]) {
  let failed = 0;
  for (const rawKey of rawKeys)
    try {
      // oxlint-disable-next-line no-await-in-loop -- Rare, and each makes some ten calls.
      await recoverSource(env, rawKey);
    } catch (error) {
      failed += 1;
      logStageError("archive_recovery", "deferred", error, { ...safeRawKeyContext(rawKey) });
    }
  return { recovered: rawKeys.length - failed, failed };
}

const none = () => ({ listed: 0, recovered: 0, failed: 0, waiting: 0, gaps: 0 });

/** The hourly audit: the mail and SMS of the last days. */
export async function auditRecentArchive(env: Env, now = Date.now()) {
  const total = { ...none(), left: 0 };
  for (const prefix of PREFIXES)
    for (let back = 0; back < ARCHIVE_AUDIT.days; back++) {
      const day = `${prefix}${new Date(now - back * DAY_MS).toISOString().slice(0, 10)}/`;
      let after: string | null = null;
      do {
        // oxlint-disable-next-line no-await-in-loop -- Pages follow each other.
        const page = await auditPage(env, day, after, now);
        const room = ARCHIVE_AUDIT.recoveries - total.recovered - total.failed;
        // oxlint-disable-next-line no-await-in-loop -- As above.
        const done = await recoverAll(env, page.differing.slice(0, room));
        // oxlint-disable-next-line no-await-in-loop -- As above.
        await recordForeignKeys(env.MAIL_CATALOG, page.foreign);
        total.listed += page.listed;
        total.waiting += page.waiting;
        total.gaps += page.gaps;
        total.recovered += done.recovered;
        total.failed += done.failed;
        total.left += page.differing.length - done.recovered - done.failed;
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
    Date.now() - start < ARCHIVE_AUDIT.runMs &&
    total.recovered + total.failed < ARCHIVE_AUDIT.runRecoveries
  ) {
    const at = cursor;
    const index = PREFIXES.findIndex((prefix) => at.startsWith(prefix));
    // A place that an older Worker left: from the beginning.
    const prefix = PREFIXES[index] ?? PREFIXES[0];
    // oxlint-disable-next-line no-await-in-loop -- Pages follow each other.
    const page = await auditPage(env, prefix, index < 0 ? null : at, now);
    // oxlint-disable-next-line no-await-in-loop -- As above.
    const done = await recoverAll(env, page.differing);
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await recordForeignKeys(env.MAIL_CATALOG, page.foreign);
    total.listed += page.listed;
    total.waiting += page.waiting;
    total.gaps += page.gaps;
    total.recovered += done.recovered;
    total.failed += done.failed;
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
