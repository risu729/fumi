// The run of a bulk import: its configuration, its ledger row, the lease that keeps one
// runner at a time, and the checkpoint. The Takeout and PST imports share all of it and
// differ in how they read their export (docs/bulk-imports.md).

import * as v from "valibot";
import {
  dispatchDueProcessingJobs,
  dispatchProcessingJobs,
  processingJobStatement,
  type ProcessingParams,
} from "../processing/processing-jobs.ts";
import { safeErrorSummary } from "../shared/error-summary.ts";
import { type ArchiveEnvironment, ImportError } from "./archive-original.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      /** Optional operator secret; absent means no Takeout run is configured. */
      GMAIL_TAKEOUT_CONFIG?: string;
      /** Optional operator secret; absent means no PST run is configured. */
      PST_IMPORT_CONFIG?: string;
    }
  }
}

export interface ImportEnvironment extends ArchiveEnvironment {
  TAKEOUT_ARCHIVE: R2Bucket;
  MAIL_PROCESSING: Pick<Workflow<ProcessingParams>, "createBatch" | "get">;
}

export interface ImportConfig {
  runId: string;
  accountNamespace: string;
}

/** Parts that the configurations of every import have. */
export const configParts = {
  /**
   * What an item that is already stored, but differs, does. The stored original is kept
   * either way.
   */
  onConflict: v.optional(v.picklist(["stop", "record"]), "stop"),
  /** Raising it resumes a stopped run without changing its policy. */
  attempt: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0)), 0),
  /** Positions of items an operator reviewed and chose not to import; each is `skipped`. */
  skip: (first: number) =>
    v.optional(
      v.pipe(
        v.array(v.pipe(v.number(), v.safeInteger(), v.minValue(first))),
        v.maxLength(1000),
        v.check((positions) => new Set(positions).size === positions.length),
      ),
      [],
    ),
};

/** What an item's import came to, as its row in the run's item table says. */
export type Outcome = "imported" | "verified" | "conflict" | "skipped";

export type ChunkResult =
  | { status: "advanced" | "complete" | "busy"; processed: number; position: number }
  | { status: "stopped"; processed: number; code: string; position: number };

/** What the shared code needs to know of one kind of import. */
export interface Importer<Config extends ImportConfig> {
  /** In the error codes (`takeout_lease_lost`) and instance IDs (`takeout-<run>-<time>`). */
  name: "takeout" | "pst";
  /** The log event, and the start of the more specific ones. */
  event: "gmail_takeout" | "pst_import";
  /** The secret that configures a run, and the Workflow that runs it. */
  secret: "GMAIL_TAKEOUT_CONFIG" | "PST_IMPORT_CONFIG";
  workflow: "GMAIL_TAKEOUT" | "PST_IMPORT";
  table: "gmail_takeout_runs" | "pst_import_runs";
  sizeColumn: "total_bytes" | "manifest_size";
  /** How an operator names an item: its stream offset, or its manifest line. */
  positionColumn: "next_offset" | "next_line";
  stopColumn: "stop_offset" | "stop_line";
  schema: v.GenericSchema<unknown, Config>;
  /** What a stopped run must keep when its configuration changes. */
  source: (config: Config) => unknown;
  /** The bytes that `next_offset` counts to. */
  size: (config: Config) => number;
  /** Fixed codes a chunk may fail with, besides the shared ones (`failureCode`). */
  failureCodes: readonly string[];
  runChunk: (env: ImportEnvironment, config: Config) => Promise<ChunkResult>;
}

/** The parts that do not depend on the configuration. */
type ImporterNames = Pick<
  Importer<ImportConfig>,
  "name" | "event" | "table" | "positionColumn" | "stopColumn" | "failureCodes"
>;

/** The fixed code a failure is reported with; an unknown one becomes `<name>_import_failed`. */
export function failureCode(importer: ImporterNames, code = "") {
  const failed = `${importer.name}_import_failed`;
  return code === `${importer.name}_lease_lost` || importer.failureCodes.includes(code)
    ? code
    : failed;
}

/** Parses the server-owned run configuration. Never take it from HTTP or mail. */
export function importConfig<Config extends ImportConfig>(
  importer: Importer<Config>,
  env: { [name in Importer<Config>["secret"]]?: string },
): Config | null {
  const text = env[importer.secret];
  if (!text) return null;
  const invalid = () => new ImportError(`invalid_${importer.name}_configuration`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid();
  }
  const parsed = v.safeParse(importer.schema, value);
  if (!parsed.success) throw invalid();
  return parsed.output;
}

export interface RunRow {
  config_json: string;
  status: "running" | "complete" | "stopped";
  next_offset: number;
  workflow_instance: string | null;
  stop_code: string | null;
}

const readRun = (db: D1Database, { table }: ImporterNames, runId: string) =>
  db.prepare(`SELECT * FROM ${table} WHERE run_id=?`).bind(runId).first<RunRow>();

/** The value of a position column; every run has one, and every stopped run a stop. */
const positionIn = (row: RunRow, column: string) =>
  (row as unknown as Record<string, number>)[column]!;

/**
 * Creates the run, or resumes a stopped run whose account and source are unchanged and
 * whose configuration changed in any other field (a policy, or `attempt`). A run that
 * needs neither costs one read.
 */
export async function startRun<Config extends ImportConfig>(
  db: D1Database,
  importer: Importer<Config>,
  config: Config,
): Promise<RunRow> {
  const { table } = importer;
  // The schema's output has its keys in the schema's order, so equal configurations are
  // equal texts.
  const json = JSON.stringify(config);
  const conflict = () => new ImportError(`${importer.name}_config_conflict`);
  let row = await readRun(db, importer, config.runId);
  if (!row) {
    await db
      .prepare(
        `INSERT INTO ${table}(run_id,account_namespace,config_json,${importer.sizeColumn})
        VALUES (?,?,?,?) ON CONFLICT(run_id) DO NOTHING`,
      )
      .bind(config.runId, config.accountNamespace, json, importer.size(config))
      .run();
    row = await readRun(db, importer, config.runId);
    if (!row) throw new ImportError(`${importer.name}_run_missing`);
  }
  if (row.config_json === json) return row;
  const previous = v.safeParse(importer.schema, JSON.parse(row.config_json));
  const source = (of: Config) => JSON.stringify([of.accountNamespace, importer.source(of)]);
  if (row.status !== "stopped" || !previous.success || source(previous.output) !== source(config))
    throw conflict();
  await db
    .prepare(
      `UPDATE ${table} SET config_json=?,status='running',stop_code=NULL,${importer.stopColumn}=NULL
      WHERE run_id=? AND config_json=? AND status='stopped'`,
    )
    .bind(json, config.runId, row.config_json)
    .run();
  row = await readRun(db, importer, config.runId);
  if (row?.config_json !== json) throw conflict();
  return row;
}

/**
 * Stops a running run after its Workflow step failed every retry, so a failure that
 * repeats for the same item ends in a recorded code instead of an endless restart. Only
 * the run's current instance may stop it. The lease is ignored, because a step that timed
 * out never released it; its writes are fenced on the run still running.
 */
export async function stopFailedRun<Config extends ImportConfig>(
  db: D1Database,
  importer: Importer<Config>,
  runId: string,
  instanceId: string,
  code: string,
) {
  await db
    .prepare(
      `UPDATE ${importer.table} SET status='stopped',stop_code=?,
        ${importer.stopColumn}=${importer.positionColumn},lease_token=NULL,lease_until=0
      WHERE run_id=? AND status='running' AND workflow_instance=?`,
    )
    .bind(failureCode(importer, code), runId, instanceId)
    .run();
}

const IMPORT_RUN_LIMITS = {
  /** How long a chunk holds its run. It is renewed with each item.
   * Choice: one item takes seconds, so the holder of an older lease has stopped. */
  leaseMs: 10 * 60 * 1000,
  /** Imported items whose processing jobs are started together with one `createBatch`.
   * From: the instances that run at once (`MailProcessing` in `cloudflare.config.ts`). */
  dispatch: 25,
} as const;

/** A run whose lease this chunk holds. */
export class ImportRun<Row extends RunRow = RunRow> {
  /** Items whose outcome this chunk recorded. */
  processed = 0;
  /** The checkpoint: the next item's byte offset and its position for an operator. */
  offset: number;
  position: number;
  /** Originals recorded as imported whose processing jobs are not started yet. */
  #undispatched: string[] = [];

  /** The run as it was when this chunk took the lease. */
  readonly row: Row;
  readonly #env: ImportEnvironment;
  readonly #importer: ImporterNames;
  readonly #runId: string;
  readonly #size: number;
  readonly #lease: string;

  constructor(
    env: ImportEnvironment,
    importer: ImporterNames,
    run: { runId: string; size: number; lease: string; row: Row },
  ) {
    const { runId, size, lease, row } = run;
    this.#env = env;
    this.#importer = importer;
    this.#runId = runId;
    this.#size = size;
    this.#lease = lease;
    this.row = row;
    this.offset = row.next_offset;
    this.position = positionIn(row, importer.positionColumn);
  }

  /** A condition on the run's row: this chunk holds its lease, and it is at this item. */
  held() {
    return {
      sql: "run_id=? AND lease_token=? AND lease_until>? AND next_offset=? AND status='running'",
      args: [this.#runId, this.#lease, Date.now(), this.offset],
    };
  }

  /** The `lease_until` of a write that keeps the lease. */
  leaseUntil() {
    return Date.now() + IMPORT_RUN_LIMITS.leaseMs;
  }

  /**
   * Commits an item's outcome and the checkpoint past it in one batch. `advance` moves
   * the checkpoint and is conditional on `held()`. `queued` is a stored original to
   * process: its job commits here and is started afterwards.
   */
  async commit(
    outcome: D1PreparedStatement[],
    advance: D1PreparedStatement,
    next: { offset: number; position: number },
    queued?: string,
  ) {
    const db = this.#env.MAIL_CATALOG;
    const job = queued ? [processingJobStatement(db, queued, Date.now())] : [];
    const results = await db.batch([...outcome, ...job, advance]);
    if (!results.at(-1)?.meta.changes) throw new ImportError(`${this.#importer.name}_lease_lost`);
    this.offset = next.offset;
    this.position = next.position;
    this.processed++;
    if (!queued) return;
    this.#undispatched.push(queued);
    if (this.#undispatched.length >= IMPORT_RUN_LIMITS.dispatch) await this.dispatch();
  }

  async stop(code: string, position = this.position): Promise<ChunkResult> {
    const { table, stopColumn } = this.#importer;
    await this.#env.MAIL_CATALOG.prepare(
      `UPDATE ${table} SET status='stopped',stop_code=?,${stopColumn}=?,lease_token=NULL,lease_until=0
      WHERE run_id=? AND lease_token=? AND status='running'`,
    )
      .bind(code, position, this.#runId, this.#lease)
      .run();
    return { status: "stopped", processed: this.processed, code, position };
  }

  /** Ends the chunk: the run is complete once its checkpoint is at the end. */
  async finish(): Promise<ChunkResult> {
    const { processed, position } = this;
    if (this.offset < this.#size) return { status: "advanced", processed, position };
    await this.#env.MAIL_CATALOG.prepare(
      `UPDATE ${this.#importer.table} SET status='complete',lease_token=NULL,lease_until=0
      WHERE run_id=? AND lease_token=? AND next_offset=?`,
    )
      .bind(this.#runId, this.#lease, this.#size)
      .run();
    return { status: "complete", processed, position };
  }

  /** Starts the jobs of the items recorded since the last time. */
  async dispatch() {
    const rawKeys = this.#undispatched.splice(0);
    await this.#report(() =>
      dispatchProcessingJobs(this.#env.MAIL_CATALOG, this.#env.MAIL_PROCESSING, rawKeys),
    );
  }

  /** Starts jobs that an earlier step committed and never started. */
  async dispatchDue() {
    await this.#report(() =>
      dispatchDueProcessingJobs(this.#env.MAIL_CATALOG, this.#env.MAIL_PROCESSING),
    );
  }

  // The job rows are committed before any start, so a failed start only delays it: the
  // next chunk starts leftovers first, and the scheduled processing repair also does.
  async #report(start: () => Promise<{ claimed: number; acknowledged: number }>) {
    const event = `${this.#importer.event}_dispatch`;
    try {
      const { claimed, acknowledged } = await start();
      if (acknowledged < claimed)
        console.error(JSON.stringify({ event, status: "partial", claimed, acknowledged }));
    } catch (error) {
      console.error(JSON.stringify({ event, status: "failed", ...safeErrorSummary(error) }));
    }
  }

  async release() {
    try {
      await this.#env.MAIL_CATALOG.prepare(
        `UPDATE ${this.#importer.table} SET lease_token=NULL,lease_until=0
        WHERE run_id=? AND lease_token=?`,
      )
        .bind(this.#runId, this.#lease)
        .run();
    } catch (error) {
      const event = `${this.#importer.event}_lease_release`;
      console.error(JSON.stringify({ event, status: "failed", ...safeErrorSummary(error) }));
    }
  }
}

/**
 * Takes the run's lease and does `work` under it. Without the lease it only reports: the
 * run has ended, or another chunk holds it (`busy`).
 */
export async function withRun<Config extends ImportConfig, Row extends RunRow>(
  env: ImportEnvironment,
  importer: Importer<Config>,
  config: Config,
  work: (run: ImportRun<Row>) => Promise<ChunkResult>,
): Promise<ChunkResult> {
  const json = JSON.stringify(config);
  const lease = crypto.randomUUID();
  const now = Date.now();
  const claimed = await env.MAIL_CATALOG.prepare(
    `UPDATE ${importer.table} SET lease_token=?,lease_until=?
    WHERE run_id=? AND config_json=? AND status='running' AND lease_until<=? RETURNING *`,
  )
    .bind(lease, now + IMPORT_RUN_LIMITS.leaseMs, config.runId, json, now)
    .first<Row>();
  if (!claimed) {
    const row = await readRun(env.MAIL_CATALOG, importer, config.runId);
    if (row?.config_json !== json) throw new ImportError(`${importer.name}_config_conflict`);
    if (row.status === "stopped") {
      const position = positionIn(row, importer.stopColumn);
      return { status: "stopped", processed: 0, code: row.stop_code!, position };
    }
    return {
      status: row.status === "complete" ? "complete" : "busy",
      processed: 0,
      position: positionIn(row, importer.positionColumn),
    };
  }
  const run = new ImportRun(env, importer, {
    runId: config.runId,
    size: importer.size(config),
    lease,
    row: claimed,
  });
  try {
    await run.dispatchDue();
    return await work(run);
  } catch (error) {
    if (error instanceof ImportError) throw error;
    // Only the fixed code leaves the step; the log says what failed.
    const event = `${importer.event}_chunk`;
    console.error(JSON.stringify({ event, status: "failed", ...safeErrorSummary(error) }));
    throw new ImportError(`${importer.name}_import_failed`);
  } finally {
    // Also after a failure: the jobs of items already recorded are committed.
    await run.dispatch();
    await run.release();
  }
}
