import { NonRetryableError } from "cloudflare:workflows";
import * as v from "valibot";
import { archiveCandidate } from "../catalog/archive-key.ts";
import { MAIL_SOURCE_SQL } from "../shared/mail-record.ts";
import { closeScan, FULL_SCAN, openScan } from "../shared/scan-schedule.ts";

export const PIPELINE_VERSION = "mime-v1";
export type PipelineVersion = typeof PIPELINE_VERSION;

function isPipelineVersion(value: unknown): value is PipelineVersion {
  return value === PIPELINE_VERSION;
}
export const PROCESSING_LIMITS = {
  /** Jobs that one hourly repair looks at, and mails that it gives a job.
   * Measured 2027-01-02: no job of a week was left after a minute. After an outage, half a day
   * of mail (205 on the busiest day) is taken up within the hour. */
  repair: 100,
  /** A repair starts on no further job after this long: a slow platform must not use up the time
   * of the stages behind it.
   * Platform: a cron run is stopped after 15 minutes. All stages took 78 s on 2027-01-02. */
  repairMs: 2 * 60 * 1000,
  /** How long a job that somebody looked at is left alone.
   * From: the retries of a Workflow step that fails take as long (`retry` in `mail-steps.ts`). */
  checkMs: 5 * 60 * 1000,
  /** How long the claim of a caller that has not started a job yet holds it. Its own call has
   * ended by then, and a second start of the same instance does nothing.
   * From: below the minute after which the event of the receipt looks at it
   * (`archive-events.ts`), so that it can start the job. */
  startClaimMs: 50 * 1000,
  /** A start that is not known to have worked is tried again for this long. An older attempt
   * needs a person to look at it, not a new run.
   * From: below the three days that Workflows keeps an instance (`cloudflare.config.ts`):
   * after them a second start would run again. */
  dispatchWindowMs: 24 * 60 * 60 * 1000,
  /** Most sources one `dispatchProcessingJobs` call takes.
   * Platform: the most instances that one `createBatch` takes. */
  dispatchBatch: 100,
} as const;

/**
 * Where each processing instance is asked to run. The catalog's D1 primary (HKG) and the
 * archive bucket are in APAC, and one instance makes about sixty sequential calls to them:
 * from a US colo each D1 call took about 250 ms, from NRT about 65 ms (2026-12-11 traces).
 * The hint is best effort, like a bulk import's (`src/importers/import-workflow.ts`).
 */
export const PROCESSING_LOCATION_HINT = "apac" satisfies WorkflowInstanceLocationHint;

/** Whether a mail's original and an attempt name one processing instance. */
export function processingIdentity(rawKey: string, attempt: number) {
  const candidate = archiveCandidate(rawKey);
  return candidate &&
    rawKey === `${candidate.prefix}/raw.eml` &&
    Number.isSafeInteger(attempt) &&
    attempt >= 0
    ? candidate
    : null;
}

const processingParamsSchema = v.pipe(
  v.object({
    rawKey: v.string(),
    pipelineVersion: v.literal(PIPELINE_VERSION),
    attempt: v.number(),
  }),
  v.check(({ rawKey, attempt }) => processingIdentity(rawKey, attempt) !== null),
);
export type ProcessingParams = v.InferOutput<typeof processingParamsSchema>;

export interface ProcessingJob {
  raw_key: string;
  pipeline_version: PipelineVersion;
  attempt: number;
  instance_id: string;
  state: "pending" | "running" | "complete" | "failed";
  created_at: number;
  updated_at: number;
  next_check_at: number;
  dispatched_at: number | null;
  completed_at: number | null;
  failure_code: string | null;
  /** 1 for an operator re-extraction, which keeps the mail's routing (migration 0051). */
  keep_routing: number;
}

type WorkflowBinding = Pick<Workflow<ProcessingParams>, "createBatch" | "get">;
type FailureCode =
  | "dispatch_unavailable"
  | "dispatch_expired"
  | "status_unavailable"
  | "workflow_failed"
  | "incomplete_result";

export function processingInstanceId(
  rawKey: string,
  attempt = 0,
  pipelineVersion: PipelineVersion = PIPELINE_VERSION,
): string {
  const candidate = processingIdentity(rawKey, attempt);
  if (!candidate || !isPipelineVersion(pipelineVersion))
    throw new Error("Invalid processing identity");
  return `${pipelineVersion}-${candidate.day}-${candidate.ingestId}-${attempt}`;
}

export function parseProcessingParams(value: unknown): ProcessingParams | null {
  const params = v.safeParse(processingParamsSchema, value);
  return params.success ? params.output : null;
}

export async function readProcessingJob(
  db: D1DatabaseSession,
  rawKey: string,
  pipelineVersion: PipelineVersion = PIPELINE_VERSION,
): Promise<ProcessingJob | null> {
  return db
    .prepare("SELECT * FROM processing_jobs WHERE raw_key = ? AND pipeline_version = ?")
    .bind(rawKey, pipelineVersion)
    .first<ProcessingJob>();
}

/** The pending job for a source, as a statement a caller can put in its own batch. */
export function processingJobStatement(
  db: D1Database | D1DatabaseSession,
  rawKey: string,
  now: number,
  pipelineVersion: PipelineVersion = PIPELINE_VERSION,
): D1PreparedStatement {
  const instanceId = processingInstanceId(rawKey, 0, pipelineVersion);
  return db
    .prepare(`INSERT INTO processing_jobs (
    raw_key, pipeline_version, instance_id, state, created_at, updated_at, next_check_at
  ) VALUES (?, ?, ?, 'pending', ?, ?, 0)
  ON CONFLICT (raw_key, pipeline_version) DO NOTHING`)
    .bind(rawKey, pipelineVersion, instanceId, now, now);
}

async function ensureProcessingJob(
  db: D1DatabaseSession,
  rawKey: string,
  now: number,
  pipelineVersion: PipelineVersion,
) {
  await processingJobStatement(db, rawKey, now, pipelineVersion).run();
}

/**
 * Marks a mail's first attempt `running` before its Workflow exists, for the head start at
 * receipt (ADR 0029): the extraction writes only for a running attempt. It leaves
 * `dispatched_at` empty, so the Workflow is still created, and the Workflow's own begin
 * takes the job over as it is. Returns the attempt's instance ID, or null when the job was
 * already running or has ended.
 */
export async function startProcessingAtReceipt(
  db: D1Database,
  rawKey: string,
  now = Date.now(),
): Promise<string | null> {
  const instanceId = processingInstanceId(rawKey);
  const result = await db
    .withSession("first-primary")
    .prepare(`INSERT INTO processing_jobs (
    raw_key, pipeline_version, instance_id, state, created_at, updated_at, next_check_at
  ) VALUES (?, ?, ?, 'running', ?, ?, 0)
  ON CONFLICT (raw_key, pipeline_version) DO UPDATE SET
    state = 'running', updated_at = excluded.updated_at
  WHERE processing_jobs.state = 'pending' AND processing_jobs.instance_id = excluded.instance_id`)
    .bind(rawKey, PIPELINE_VERSION, instanceId, now, now)
    .run();
  return result.meta.changes > 0 ? instanceId : null;
}

/**
 * Starts the never-dispatched pending jobs of up to 100 sources with one `createBatch`,
 * for a caller that created their job rows in its own committed batch. It claims the
 * jobs as `dispatchJob` does (pushing `next_check_at` five minutes out), so the repair
 * loop checks each instance's status later instead of this call. An unacknowledged
 * instance is left pending with `dispatch_unavailable` for the repair loop to retry.
 * Returns how many jobs it claimed and how many instances were acknowledged.
 */
export async function dispatchProcessingJobs(
  db: D1Database,
  workflow: WorkflowBinding,
  rawKeys: readonly string[],
  now = Date.now(),
): Promise<{ claimed: number; acknowledged: number }> {
  if (rawKeys.length === 0) return { claimed: 0, acknowledged: 0 };
  if (rawKeys.length > PROCESSING_LIMITS.dispatchBatch) throw new Error("Too many processing jobs");
  const session = db.withSession("first-primary");
  const claimed = await session
    .prepare(`UPDATE processing_jobs SET next_check_at = ?
    WHERE pipeline_version = ? AND state = 'pending' AND dispatched_at IS NULL
      AND next_check_at <= ? AND created_at > ?
      AND raw_key IN (SELECT value FROM json_each(?))
    RETURNING raw_key, instance_id, attempt`)
    .bind(
      now + PROCESSING_LIMITS.checkMs,
      PIPELINE_VERSION,
      now,
      now - PROCESSING_LIMITS.dispatchWindowMs,
      JSON.stringify(rawKeys),
    )
    .all<{ raw_key: string; instance_id: string; attempt: number }>();
  const jobs = claimed.results;
  if (jobs.length === 0) return { claimed: 0, acknowledged: 0 };
  const instances: WorkflowInstanceCreateOptions<ProcessingParams>[] = jobs.map((job) => ({
    id: job.instance_id,
    params: { rawKey: job.raw_key, pipelineVersion: PIPELINE_VERSION, attempt: job.attempt },
  }));
  const acknowledged = new Set<string>();
  try {
    const batch = await createInstances(workflow, instances);
    for (const instance of batch.created) acknowledged.add(instance.id);
    for (const error of batch.errors) {
      const id = instances[error.index]?.id;
      // An instance that already exists was created by an earlier dispatch.
      if (error.code === 10405 && id !== undefined && (error.id === undefined || error.id === id))
        acknowledged.add(id);
    }
  } catch {
    // Nothing is acknowledged; every job below is left for the repair loop.
  }
  const statements = jobs.map((job) =>
    acknowledged.has(job.instance_id)
      ? session
          .prepare(`UPDATE processing_jobs SET dispatched_at = COALESCE(dispatched_at, ?)
          WHERE raw_key = ? AND pipeline_version = ? AND instance_id = ?`)
          .bind(now, job.raw_key, PIPELINE_VERSION, job.instance_id)
      : session
          .prepare(`UPDATE processing_jobs SET failure_code = 'dispatch_unavailable', updated_at = ?
          WHERE raw_key = ? AND pipeline_version = ? AND instance_id = ?
            AND state IN ('pending', 'running')`)
          .bind(now, job.raw_key, PIPELINE_VERSION, job.instance_id),
  );
  await session.batch(statements);
  return { claimed: jobs.length, acknowledged: acknowledged.size };
}

/**
 * Starts up to 100 due jobs that were never dispatched, whatever created them, with one
 * `createBatch`. A bulk importer calls it so that jobs a failed earlier attempt left
 * behind do not wait for the hourly repair.
 */
export async function dispatchDueProcessingJobs(
  db: D1Database,
  workflow: WorkflowBinding,
  now = Date.now(),
): Promise<{ claimed: number; acknowledged: number }> {
  const due = await db
    // Without it SQLite prefers processing_jobs_due, which also holds every started job
    // still waiting for a Workflow slot.
    .prepare(`SELECT raw_key FROM processing_jobs INDEXED BY processing_jobs_undispatched
    WHERE state = 'pending' AND next_check_at <= ? AND dispatched_at IS NULL
      AND pipeline_version = ? AND created_at > ?
    ORDER BY next_check_at, raw_key LIMIT ?`)
    .bind(
      now,
      PIPELINE_VERSION,
      now - PROCESSING_LIMITS.dispatchWindowMs,
      PROCESSING_LIMITS.dispatchBatch,
    )
    .all<{ raw_key: string }>();
  return dispatchProcessingJobs(
    db,
    workflow,
    due.results.map((job) => job.raw_key),
    now,
  );
}

/**
 * `createBatch` with the location hint on every instance. A call that throws, and any
 * instance refused for another reason than an existing ID (10405), is created once more
 * without the hint, so a refused hint can never hold processing back: the instance then
 * runs wherever Workflows places it. A retry of an instance the first call did create
 * answers 10405, which every caller already counts as acknowledged. If the retry throws,
 * the first answer stands (or the first error is rethrown) for the caller's own handling.
 */
export async function createInstances<Params>(
  workflow: Pick<Workflow<Params>, "createBatch">,
  instances: WorkflowInstanceCreateOptions<Params>[],
): Promise<WorkflowBatchCreateResult> {
  const retryWithoutHint = (error: unknown) => {
    // The error's kind only: messages can name instance IDs and so raw keys.
    const name = error instanceof Error ? error.name : "refused";
    console.error(
      JSON.stringify({ event: "processing_create", status: "retry_without_hint", error: name }),
    );
  };
  let first: WorkflowBatchCreateResult;
  try {
    first = await workflow.createBatch({
      instances: instances.map((instance) => ({
        ...instance,
        locationHint: PROCESSING_LOCATION_HINT,
      })),
    });
  } catch (error) {
    retryWithoutHint(error);
    return workflow.createBatch({ instances }).catch(() => {
      throw error;
    });
  }
  const refused = first.errors.filter((error) => error.code !== 10405);
  const retry = refused.flatMap((error) => {
    const instance = instances[error.index];
    return instance ? [{ index: error.index, instance }] : [];
  });
  if (retry.length === 0) return first;
  retryWithoutHint(null);
  let second: WorkflowBatchCreateResult;
  try {
    second = await workflow.createBatch({ instances: retry.map(({ instance }) => instance) });
  } catch {
    return first;
  }
  const retried = new Set(retry.map(({ index }) => index));
  return {
    created: [...first.created, ...second.created],
    errors: [
      ...first.errors.filter((error) => !retried.has(error.index)),
      // Indexes of the second call point into `retry`; give back the caller's own.
      ...second.errors.flatMap((error) => {
        const original = retry[error.index];
        return original ? [{ ...error, index: original.index }] : [];
      }),
    ],
  };
}

async function recordProblem(
  db: D1DatabaseSession,
  job: ProcessingJob,
  code: FailureCode,
  terminal: boolean,
  now: number,
) {
  const result = await db
    .prepare(`UPDATE processing_jobs SET failure_code = ?, updated_at = ?,
    state = CASE WHEN ? THEN 'failed' ELSE state END
    WHERE raw_key = ? AND pipeline_version = ? AND instance_id = ?
      AND state IN ('pending', 'running')`)
    .bind(code, now, terminal ? 1 : 0, job.raw_key, job.pipeline_version, job.instance_id)
    .run();
  return result.meta.changes > 0;
}

async function dispatchJob(
  db: D1DatabaseSession,
  workflow: WorkflowBinding,
  rawKey: string,
  now: number,
  pipelineVersion: PipelineVersion,
): Promise<"terminal" | "failed" | "deferred" | "checked"> {
  const job = await readProcessingJob(db, rawKey, pipelineVersion);
  if (!job) throw new Error("Processing job is missing");
  if (job.state === "complete" || job.state === "failed") return "terminal";
  // Move failures to the back of the repair queue before making remote calls.
  const claim = await db
    .prepare(`UPDATE processing_jobs SET next_check_at = ?
    WHERE raw_key = ? AND pipeline_version = ? AND instance_id = ?
      AND state IN ('pending', 'running')
      AND (next_check_at <= ? OR (dispatched_at IS NULL AND next_check_at <= ?))`)
    .bind(
      now + PROCESSING_LIMITS.checkMs,
      rawKey,
      pipelineVersion,
      job.instance_id,
      now,
      now + PROCESSING_LIMITS.checkMs - PROCESSING_LIMITS.startClaimMs,
    )
    .run();
  if (!claim.meta.changes) return "deferred";

  if (job.dispatched_at === null) {
    if (now - job.created_at >= PROCESSING_LIMITS.dispatchWindowMs) {
      // A `running` job without a dispatch is one the head start marked (ADR 0029).
      const expired = await db
        .prepare(`UPDATE processing_jobs SET state = 'failed',
        failure_code = 'dispatch_expired', updated_at = ?
        WHERE raw_key = ? AND pipeline_version = ? AND instance_id = ?
          AND state IN ('pending', 'running') AND dispatched_at IS NULL`)
        .bind(now, rawKey, pipelineVersion, job.instance_id)
        .run();
      return expired.meta.changes ? "failed" : "deferred";
    }
    try {
      const batch = await createInstances(workflow, [
        { id: job.instance_id, params: { rawKey, pipelineVersion, attempt: job.attempt } },
      ]);
      const created = batch.created.some((instance) => instance.id === job.instance_id);
      const alreadyExists = batch.errors.some(
        (error) =>
          error.index === 0 &&
          (error.id === undefined || error.id === job.instance_id) &&
          error.code === 10405,
      );
      if (!created && !alreadyExists) throw new Error("Workflow creation was not acknowledged");
      // The instance can finish before this write. Never reset its state.
      await db
        .prepare(`UPDATE processing_jobs SET dispatched_at = COALESCE(dispatched_at, ?)
        WHERE raw_key = ? AND pipeline_version = ? AND instance_id = ?`)
        .bind(now, rawKey, pipelineVersion, job.instance_id)
        .run();
    } catch {
      await recordProblem(db, job, "dispatch_unavailable", false, now);
      return "deferred";
    }
  }

  try {
    const instance = await workflow.get(job.instance_id);
    const status = await instance.status();
    if (status.status === "errored" || status.status === "terminated") {
      if (await recordProblem(db, job, "workflow_failed", true, now)) return "failed";
    } else if (status.status === "complete") {
      // The Workflow must commit its own completion; platform status is not proof
      // of a successful catalog write, especially after a code/version mismatch.
      if (await recordProblem(db, job, "incomplete_result", true, now)) return "failed";
    } else if (status.status === "unknown") {
      await recordProblem(db, job, "status_unavailable", false, now);
    } else {
      await db
        .prepare(`UPDATE processing_jobs SET failure_code = NULL, updated_at = ?
        WHERE raw_key = ? AND pipeline_version = ? AND instance_id = ?
          AND state IN ('pending', 'running')`)
        .bind(now, rawKey, pipelineVersion, job.instance_id)
        .run();
    }
    return "checked";
  } catch {
    // This includes missing/expired instances, authorization and network errors.
    // Do not infer absence, completion, or permission to recreate from an error.
    await recordProblem(db, job, "status_unavailable", false, now);
    return "deferred";
  }
}

export async function requestProcessing(
  db: D1Database,
  workflow: WorkflowBinding,
  rawKey: string,
  now = Date.now(),
  pipelineVersion: PipelineVersion = PIPELINE_VERSION,
) {
  const session = db.withSession("first-primary");
  await ensureProcessingJob(session, rawKey, now, pipelineVersion);
  return dispatchJob(session, workflow, rawKey, now, pipelineVersion);
}

/**
 * Sources can be in the catalog without a job, when its creation failed. A
 * scheduled run looks for them among new sources only, and across the whole catalog at
 * the cadence in scan-schedule.ts; an operator repair always looks everywhere.
 */
export async function repairProcessing(
  db: D1Database,
  workflow: WorkflowBinding,
  now = Date.now(),
  scheduled = false,
  /** Told of each mail whose processing this pass gave up: its own Workflow does not route it. */
  onFailed: (rawKey: string) => Promise<unknown> = async () => undefined,
) {
  const session = db.withSession("first-primary");
  const window = scheduled
    ? await openScan(session, "processing_ledger", PIPELINE_VERSION, now)
    : FULL_SCAN;
  const missing = await session
    .prepare(`SELECT s.raw_key FROM archive_sources s
    LEFT JOIN processing_jobs j ON j.raw_key = s.raw_key AND j.pipeline_version = ?
    WHERE j.raw_key IS NULL AND ${MAIL_SOURCE_SQL} AND s.rowid > ? AND s.rowid <= ? ORDER BY s.rowid LIMIT ?`)
    .bind(PIPELINE_VERSION, window.after, window.through, PROCESSING_LIMITS.repair)
    .all<{ raw_key: string }>();
  for (const source of missing.results) {
    // oxlint-disable-next-line no-await-in-loop -- Bound ledger creation per scheduled run.
    await ensureProcessingJob(session, source.raw_key, now, PIPELINE_VERSION);
  }
  // Every source in the window now has a job: none was missing past the limit.
  if (scheduled && missing.results.length < PROCESSING_LIMITS.repair)
    await closeScan(session, "processing_ledger", PIPELINE_VERSION, window, now);
  const pending = await session
    .prepare(`SELECT raw_key, pipeline_version FROM processing_jobs
    WHERE pipeline_version = ? AND state IN ('pending', 'running') AND next_check_at <= ?
    ORDER BY next_check_at, raw_key LIMIT ?`)
    .bind(PIPELINE_VERSION, now, PROCESSING_LIMITS.repair)
    .all<{ raw_key: string; pipeline_version: PipelineVersion }>();
  let checked = 0;
  let deferred = 0;
  const until = Date.now() + PROCESSING_LIMITS.repairMs;
  for (const job of pending.results) {
    if (Date.now() >= until) break;
    // oxlint-disable-next-line no-await-in-loop -- Avoid burst creation and bound repair fanout.
    const outcome = await dispatchJob(session, workflow, job.raw_key, now, job.pipeline_version);
    if (outcome === "deferred") deferred++;
    else checked++;
    // oxlint-disable-next-line no-await-in-loop -- As above.
    if (outcome === "failed") await onFailed(job.raw_key);
  }
  return { discovered: missing.results.length, checked, deferred };
}

/** Internal operator primitive; callers must authorize retries before invoking it. */
export async function retryFailedProcessing(
  db: D1Database,
  workflow: WorkflowBinding,
  rawKey: string,
  expectedAttempt: number,
  now = Date.now(),
  pipelineVersion: PipelineVersion = PIPELINE_VERSION,
): Promise<boolean> {
  const session = db.withSession("first-primary");
  const job = await readProcessingJob(session, rawKey, pipelineVersion);
  if (!job || job.state !== "failed" || job.attempt !== expectedAttempt) return false;
  // Unknown or expired status requires investigation; never guess that an old
  // attempt stopped. Concurrent callers are fenced by the attempt below.
  const status = await (await workflow.get(job.instance_id)).status();
  if (status.status !== "errored" && status.status !== "terminated") return false;
  const instanceId = processingInstanceId(rawKey, job.attempt + 1, pipelineVersion);
  const updated = await session
    .prepare(`UPDATE processing_jobs SET attempt = attempt + 1,
    instance_id = ?, state = 'pending', created_at = ?, updated_at = ?, next_check_at = 0,
    dispatched_at = NULL, completed_at = NULL, failure_code = NULL
    WHERE raw_key = ? AND pipeline_version = ? AND attempt = ? AND state = 'failed'`)
    .bind(instanceId, now, now, rawKey, pipelineVersion, expectedAttempt)
    .run();
  if (!updated.meta.changes) return false;
  await dispatchJob(session, workflow, rawKey, now, pipelineVersion);
  return true;
}

/** Routing that a re-extraction leaves as it is: none, or a job that decided (`complete`,
 * `ignored`, `dead`) and is not leased, with no offer under way. A notification does not
 * depend on the extraction. An undecided job (`waiting`, `held`) is routed again at its next
 * attempt, with the extraction it then finds, and a dispatch under way holds the extraction
 * it read. */
const ROUTING_AT_REST_SQL = `NOT EXISTS (SELECT 1 FROM routing_dispatch_jobs r
    WHERE r.raw_key = ? AND (r.state NOT IN ('complete', 'ignored', 'dead') OR r.lease_until > ?))
  AND NOT EXISTS (SELECT 1 FROM routing_dispatch_outbox o
    WHERE o.raw_key = ? AND o.state IN ('ready', 'sending', 'retry', 'uncertain'))`;

/**
 * Internal operator primitive (docs/processing-workflows.md#operator-re-extraction);
 * callers must authorize it. Extracts a complete `mime-v1` mail again under a new attempt
 * marked `keep_routing`: its Workflow rebuilds the extraction and what is read from it,
 * moves the routing job onto the new extraction in the same write, and runs no routing,
 * offer, push, sign-in link, remote image or BIMI step. Only a mail whose current
 * extraction is complete and whose routing has decided and is at rest is accepted.
 */
export async function reextractProcessing(
  db: D1Database,
  workflow: WorkflowBinding,
  rawKey: string,
  expectedAttempt: number,
  now = Date.now(),
): Promise<boolean> {
  const session = db.withSession("first-primary");
  const job = await readProcessingJob(session, rawKey, PIPELINE_VERSION);
  if (!job || job.state !== "complete" || job.attempt !== expectedAttempt) return false;
  const instanceId = processingInstanceId(rawKey, job.attempt + 1, PIPELINE_VERSION);
  const updated = await session
    .prepare(`UPDATE processing_jobs SET attempt = attempt + 1, keep_routing = 1,
    instance_id = ?, state = 'pending', created_at = ?, updated_at = ?, next_check_at = 0,
    dispatched_at = NULL, completed_at = NULL, failure_code = NULL
    WHERE raw_key = ? AND pipeline_version = ? AND attempt = ? AND state = 'complete'
      AND EXISTS (SELECT 1 FROM mail_extractions e JOIN archive_sources s ON s.raw_key = e.raw_key
        WHERE e.raw_key = ? AND e.extractor_version = 'mime-v1' AND e.status = 'complete'
          AND e.raw_sha256 = s.raw_sha256 AND s.raw_state = 'present')
      AND ${ROUTING_AT_REST_SQL}`)
    .bind(
      instanceId,
      now,
      now,
      rawKey,
      PIPELINE_VERSION,
      expectedAttempt,
      rawKey,
      rawKey,
      now,
      rawKey,
    )
    .run();
  if (!updated.meta.changes) return false;
  await dispatchJob(session, workflow, rawKey, now, PIPELINE_VERSION);
  return true;
}

export async function beginProcessing(db: D1DatabaseSession, params: ProcessingParams) {
  const instanceId = processingInstanceId(params.rawKey, params.attempt, params.pipelineVersion);
  const result = await db
    .prepare(`UPDATE processing_jobs SET state = 'running',
    dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?, failure_code = NULL
    WHERE raw_key = ? AND pipeline_version = ? AND instance_id = ?
      AND state IN ('pending', 'running')`)
    .bind(Date.now(), Date.now(), params.rawKey, params.pipelineVersion, instanceId)
    .run();
  return result.meta.changes > 0;
}

export async function completeProcessing(db: D1DatabaseSession, params: ProcessingParams) {
  const instanceId = processingInstanceId(params.rawKey, params.attempt, params.pipelineVersion);
  const now = Date.now();
  const result = await db
    .prepare(`UPDATE processing_jobs SET state = 'complete',
    completed_at = ?, updated_at = ?, failure_code = NULL
    WHERE raw_key = ? AND pipeline_version = ? AND instance_id = ?
      AND state IN ('pending', 'running')`)
    .bind(now, now, params.rawKey, params.pipelineVersion, instanceId)
    .run();
  if (result.meta.changes) return;
  const existing = await readProcessingJob(db, params.rawKey, params.pipelineVersion);
  if (existing?.instance_id !== instanceId || existing.state !== "complete") {
    // An attempt never regains the ledger: a newer attempt has a new identity and
    // a terminal state stays terminal. A retry of this write is fenced the same way.
    throw new NonRetryableError("Processing completion was fenced");
  }
}

/** Records this attempt's failure. True when the job now ends `failed` under this
 * attempt, so a superseded or completed attempt never acts on a failure. */
export async function failProcessing(
  db: D1DatabaseSession,
  params: ProcessingParams,
): Promise<boolean> {
  const instanceId = processingInstanceId(params.rawKey, params.attempt, params.pipelineVersion);
  const job = await readProcessingJob(db, params.rawKey, params.pipelineVersion);
  if (job?.instance_id !== instanceId) return false;
  if (job.state === "failed") return true;
  return recordProblem(db, job, "workflow_failed", true, Date.now());
}
