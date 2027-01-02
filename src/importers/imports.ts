// The bulk imports' Workflow classes. The entry point exports them, so every start of the
// Worker evaluates this file: an importer is imported when its instance runs
// (docs/architecture.md#what-a-cold-start-evaluates).

import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { ImportParams } from "./import-workflow.ts";

/** Runs a configured Google Takeout import (ADR 0004). */
export class TakeoutImport extends WorkflowEntrypoint<Env, ImportParams> {
  override async run(event: Readonly<WorkflowEvent<ImportParams>>, step: WorkflowStep) {
    const { driveImport } = await import("./import-workflow.ts");
    const { TAKEOUT } = await import("./gmail-takeout-import.ts");
    return driveImport(TAKEOUT, this.env, event, step);
  }
}

/** Runs a configured Outlook PST import (ADR 0006). */
export class PstImport extends WorkflowEntrypoint<Env, ImportParams> {
  override async run(event: Readonly<WorkflowEvent<ImportParams>>, step: WorkflowStep) {
    const { driveImport } = await import("./import-workflow.ts");
    const { PST } = await import("./pst-import.ts");
    return driveImport(PST, this.env, event, step);
  }
}
