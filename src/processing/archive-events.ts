/**
 * Consumes the Queue `fumi-archive-events`: R2 tells of every receipt that is stored under
 * `ingest/` or `sms/` ([archive events](../../docs/archive-catalog.md#archive-events)). Its
 * request nearly always does the rest itself, so most events cost one row read for each message.
 * What a stopped request left is brought in a minute later.
 */
import * as v from "valibot";
import { recordForeignKeys } from "../catalog/archive-audit.ts";
import { archivedObject } from "../catalog/archive-key.ts";
import { logStageError, safeRawKeyContext } from "../shared/error-summary.ts";
import { recoverSource } from "./archive-recovery.ts";
import { retryDelay } from "./mail-tasks.ts";
import { PIPELINE_VERSION } from "./processing-jobs.ts";
import { startSmsProcessing } from "./sms-processing.ts";

/** What fumi reads of a message from R2. */
const eventSchema = v.object({ object: v.object({ key: v.pipe(v.string(), v.maxLength(1024)) }) });

const ARCHIVE_EVENT_LIMITS = {
  /** A message whose work is not done when its event comes is looked at again after this long:
   * its request may still be at it.
   * Measured 2027-01-02: the slowest of 548 mails took 21 s to process. */
  secondLookSeconds: 60,
} as const;

interface Known {
  raw_key: string;
  /** Both of its objects are in the catalog as they should be. */
  held: number;
  /** Its processing was handed over. Imported mail is started by its importer. */
  started: number;
}

/** What the catalog has of these messages: one query for a batch. */
async function readKnown(db: D1Database, rawKeys: readonly string[]): Promise<Map<string, Known>> {
  const { results } = await db
    .withSession("first-primary")
    .prepare(`SELECT s.raw_key,s.raw_state='present' AND s.receipt_state='valid' AS held,
      CASE s.source_kind
        WHEN 'email_routing' THEN EXISTS(SELECT 1 FROM processing_jobs j
          WHERE j.raw_key=s.raw_key AND j.pipeline_version=?
            AND (j.dispatched_at IS NOT NULL OR j.state IN ('complete','failed')))
        WHEN 'sms' THEN EXISTS(SELECT 1 FROM routing_dispatch_jobs r WHERE r.raw_key=s.raw_key)
        ELSE 1 END AS started
      FROM archive_sources s WHERE s.raw_key IN (SELECT value FROM json_each(?))`)
    .bind(PIPELINE_VERSION, JSON.stringify(rawKeys))
    .all<Known>();
  return new Map(results.map((row) => [row.raw_key, row]));
}

/** Does what the request left. False when it is to be tried again. */
async function finish(
  env: Env,
  { key, rawKey }: { key: string; rawKey: string },
  known: Known | undefined,
): Promise<boolean> {
  let outcome: Awaited<ReturnType<typeof recoverSource>>;
  if (known?.held && rawKey.startsWith("sms/"))
    // Only its start: storing the SMS again would write its receipt, which is a new event.
    outcome = (await startSmsProcessing(env, rawKey)) ? "recovered" : "deferred";
  // A receipt that was deleted since is no mail to record.
  else if (!(await env.MAIL_ARCHIVE.head(key))) outcome = "settled";
  else outcome = await recoverSource(env, rawKey);
  const line = { event: "archive_event", status: outcome, ...safeRawKeyContext(rawKey) };
  if (outcome !== "deferred") {
    console.log(JSON.stringify(line));
    return true;
  }
  // The row of its job has the cause (`failure_code`).
  console.error(JSON.stringify({ ...line, reason: "processing_not_started" }));
  return false;
}

/** Each message is acknowledged or tried again alone: one that fails holds no other. */
export async function handleArchiveEvents(batch: MessageBatch, env: Env): Promise<void> {
  const events = batch.messages.map((message) => {
    const event = v.safeParse(eventSchema, message.body);
    const key = event.success ? event.output.object.key : null;
    return { message, key, rawKey: key === null ? null : (archivedObject(key)?.rawKey ?? null) };
  });
  let known: Map<string, Known>;
  try {
    known = await readKnown(
      env.MAIL_CATALOG,
      events.flatMap(({ rawKey }) => rawKey ?? []),
    );
  } catch (error) {
    logStageError("archive_event", "deferred", error);
    for (const { message } of events) message.retry({ delaySeconds: retryDelay(message) });
    return;
  }
  for (const { message, key, rawKey } of events) {
    const row = rawKey === null ? undefined : known.get(rawKey);
    try {
      if (key === null) throw new Error("Unknown archive event");
      // oxlint-disable-next-line no-await-in-loop -- Rare.
      if (rawKey === null) await recordForeignKeys(env.MAIL_CATALOG, [key]);
      else if (!row?.held || !row.started) {
        if (message.attempts <= 1) {
          message.retry({ delaySeconds: ARCHIVE_EVENT_LIMITS.secondLookSeconds });
          continue;
        }
        // oxlint-disable-next-line no-await-in-loop -- Rare, and each makes some ten calls.
        if (!(await finish(env, { key, rawKey }, row))) {
          message.retry({ delaySeconds: retryDelay(message) });
          continue;
        }
      }
      message.ack();
    } catch (error) {
      logStageError("archive_event", "deferred", error, { ...safeRawKeyContext(rawKey ?? "") });
      message.retry({ delaySeconds: retryDelay(message) });
    }
  }
}
