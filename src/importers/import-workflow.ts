// The Workflow side of a bulk import: starting an instance for a configured run, and the
// loop of steps that an instance runs (docs/bulk-imports.md).

import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { repairMailIdentity } from "../catalog/mail-identity.ts";
import { safeErrorSummary } from "../shared/error-summary.ts";
import { ImportError } from "./archive-original.ts";
import {
  failureCode,
  importConfig,
  type ImportConfig,
  type ImportEnvironment,
  type Importer,
  startRun,
  stopFailedRun,
} from "./import-run.ts";

export interface ImportParams {
  runId: string;
}

const IMPORT_WORKFLOW_LIMITS = {
  /** Chunks one Workflow instance runs before the hourly sweep starts a fresh one.
   * Platform: an instance has 10,000 steps. A chunk takes two or three, so this is 6,000 at most. */
  chunks: 2000,
} as const;
/** One chunk. Choice: R2 or D1 may be away for some minutes, which five tries outlast.
 * From: the 100 entries of a Takeout chunk take up to two minutes, so a chunk that the timeout
 * ends hangs. The next try goes on from its checkpoint. */
const retry: WorkflowStepConfig = {
  retries: { limit: 5, delay: "30 seconds", backoff: "exponential" },
  timeout: "15 minutes",
};

/** Codes of a missing or changed configuration, which is the operator's doing. */
const isConfigurationCode = ({ name }: { name: string }, code: string) =>
  [`${name}_not_configured`, `${name}_config_conflict`, `invalid_${name}_configuration`].includes(
    code,
  );

/** Only fixed codes leave a step: causes can hold SQL parameters or object keys. */
export function importStepError<Config extends ImportConfig>(
  importer: Importer<Config>,
  error: unknown,
): Error {
  if (error instanceof NonRetryableError) return error;
  const code = error instanceof ImportError ? error.code : undefined;
  if (code !== undefined && isConfigurationCode(importer, code)) return new NonRetryableError(code);
  return new Error(failureCode(importer, code));
}

/**
 * Drives one configured run chunk by chunk. Progress lives in D1, so a replacement
 * instance continues from the run's checkpoint.
 */
export async function driveImport<Config extends ImportConfig>(
  importer: Importer<Config>,
  env: ImportEnvironment & { [name in Importer<Config>["secret"]]?: string },
  event: Readonly<WorkflowEvent<ImportParams>>,
  step: WorkflowStep,
) {
  const { runId } = event.payload;
  const logFailure = (part: "step" | "workflow" | "identity", error: unknown) =>
    console.error(
      JSON.stringify({
        event: `${importer.event}_${part}`,
        status: "failed",
        ...safeErrorSummary(error),
      }),
    );
  for (let chunk = 0; chunk < IMPORT_WORKFLOW_LIMITS.chunks; chunk++) {
    let result;
    try {
      // oxlint-disable-next-line no-await-in-loop -- Chunks advance one checkpoint in order.
      result = await step.do(`chunk-${chunk}`, retry, async () => {
        try {
          const config = importConfig(importer, env);
          if (!config || config.runId !== runId)
            throw new ImportError(`${importer.name}_not_configured`);
          return await importer.runChunk(env, config);
        } catch (error) {
          // A chunk logs its own failure and throws a fixed code; this is one outside it.
          if (!(error instanceof ImportError)) logFailure("step", error);
          throw importStepError(importer, error);
        }
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      // The operator removed or changed the configuration; leave the run as is.
      if (isConfigurationCode(importer, code)) throw new NonRetryableError(code);
      // Also a step that timed out, which has logged nothing itself.
      logFailure("workflow", error);
      // Every retry failed: record the fixed code so the sweep does not restart forever.
      // oxlint-disable-next-line no-await-in-loop -- Runs once, as the instance ends.
      await step.do(`stop-${chunk}`, retry, () =>
        stopFailedRun(env.MAIL_CATALOG, importer, runId, event.instanceId, code),
      );
      throw new Error(failureCode(importer, code), { cause: error });
    }
    // The copies that the mail of this chunk belongs to (ADR 0022). What fails is left to the
    // hourly sweep.
    if (result.processed > 0)
      try {
        // oxlint-disable-next-line no-await-in-loop -- In the order of the import.
        await step.do(`index-identity-${chunk}`, retry, async () => {
          for (;;) {
            // oxlint-disable-next-line no-await-in-loop -- One batch after the other.
            const done = await repairMailIdentity(env, undefined, undefined, true);
            if (!done.more || done.indexed + done.blocked === 0) return;
          }
        });
      } catch (error) {
        logFailure("identity", error);
      }
    if (result.status === "busy")
      // oxlint-disable-next-line no-await-in-loop -- Another runner holds the lease; wait for it.
      await step.sleep(`busy-${chunk}`, "2 minutes");
    else if (result.status !== "advanced") return result;
  }
  return { status: "chunk_limit" };
}

/** Where an instance should run: near `fumi-catalog` and `fumi-mail`. */
const LOCATION_HINT = "apac" satisfies WorkflowInstanceLocationHint;
const LIVE_STATUSES = new Set(["queued", "running", "waiting", "waitingForPause", "paused"]);

/**
 * Makes sure a configured, running run has a live Workflow instance. The Workflow does the
 * work; the lease keeps one runner at a time.
 */
export async function resumeImport<Config extends ImportConfig>(
  importer: Importer<Config>,
  env: Pick<ImportEnvironment, "MAIL_CATALOG"> & {
    [name in Importer<Config>["secret"]]?: string;
  } & { [name in Importer<Config>["workflow"]]: Pick<Workflow<ImportParams>, "create" | "get"> },
  now = Date.now(),
): Promise<{ status: "none" | "complete" | "stopped" | "active" | "created" }> {
  const config = importConfig(importer, env);
  if (!config) return { status: "none" };
  const row = await startRun(env.MAIL_CATALOG, importer, config);
  if (row.status !== "running") return { status: row.status };
  const workflow = env[importer.workflow];
  if (row.workflow_instance) {
    const status = await workflow
      .get(row.workflow_instance)
      .then((instance) => instance.status())
      .then((state) => state.status)
      .catch(() => "unknown");
    if (LIVE_STATUSES.has(status)) return { status: "active" };
  }
  const id = `${importer.name}-${config.runId}-${now}`;
  const claimed = await env.MAIL_CATALOG.prepare(
    `UPDATE ${importer.table} SET workflow_instance=? WHERE run_id=? AND status='running'
    AND workflow_instance IS ?`,
  )
    .bind(id, config.runId, row.workflow_instance)
    .run();
  if (!claimed.meta.changes) return { status: "active" };
  // The catalog's D1 primary and the archive bucket are in APAC, and each item makes
  // several sequential calls to them, so the instance is asked to run there. The hint is
  // not in the Workflows guides yet: if it is refused, the run starts without it.
  const params = { runId: config.runId };
  try {
    await workflow.create({ id, params, locationHint: LOCATION_HINT });
  } catch (error) {
    // Any failure retries without the hint.
    console.error(
      JSON.stringify({
        event: `${importer.event}_create`,
        status: "retry_without_hint",
        ...safeErrorSummary(error),
      }),
    );
    try {
      await workflow.create({ id, params });
    } catch {
      throw error;
    }
  }
  return { status: "created" };
}
