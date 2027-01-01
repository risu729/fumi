// What the entry point needs of the bulk imports: their Workflows and the cron's check.

import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { logStageError } from "../shared/error-summary.ts";
import { TAKEOUT } from "./gmail-takeout-import.ts";
import { driveImport, type ImportParams, resumeImport } from "./import-workflow.ts";
import { PST } from "./pst-import.ts";

/** Runs a configured Google Takeout import (ADR 0004). */
export class TakeoutImport extends WorkflowEntrypoint<Env, ImportParams> {
  override run(event: Readonly<WorkflowEvent<ImportParams>>, step: WorkflowStep) {
    return driveImport(TAKEOUT, this.env, event, step);
  }
}

/** Runs a configured Outlook PST import (ADR 0006). */
export class PstImport extends WorkflowEntrypoint<Env, ImportParams> {
  override run(event: Readonly<WorkflowEvent<ImportParams>>, step: WorkflowStep) {
    return driveImport(PST, this.env, event, step);
  }
}

/**
 * Called from the cron: starts or restarts the Workflow of each configured run. Without a
 * configuration it reads and logs nothing, and a run that has ended costs one D1 read
 * (#793). Returns false when a configured import could not be checked.
 */
export async function resumeImports(env: Parameters<typeof resumeImport>[1] & Env) {
  const imports = [
    { importer: TAKEOUT, resume: () => resumeImport(TAKEOUT, env) },
    { importer: PST, resume: () => resumeImport(PST, env) },
  ];
  let checked = true;
  for (const { importer, resume } of imports) {
    if (!env[importer.secret]) continue;
    try {
      // oxlint-disable-next-line no-await-in-loop -- One import is configured at a time.
      const result = await resume();
      console.log(JSON.stringify({ event: importer.event, ...result }));
    } catch (error) {
      logStageError(importer.event, "deferred", error);
      checked = false;
    }
  }
  return checked;
}
