// The enrichment Workflow's class. The entry point exports it, so every start of the Worker
// evaluates this file: the stages and their heavy modules are imported when an instance
// runs (docs/architecture.md#what-a-cold-start-evaluates).
import { WorkflowEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { enrichmentInstanceId, parseEnrichmentParams } from "./enrichment-start.ts";
import type { EnrichmentParams } from "./enrichment-start.ts";

export class MailEnrichment extends WorkflowEntrypoint<Env, EnrichmentParams> {
  override async run(event: WorkflowEvent<EnrichmentParams>, step: WorkflowStep) {
    const params = parseEnrichmentParams(event.payload);
    if (!params || event.instanceId !== enrichmentInstanceId(params.rawKey, params.attempt))
      throw new NonRetryableError("Invalid mail enrichment identity");
    const { enrichMail } = await import("./mail-enrichment.ts");
    await enrichMail(this.env, step, params);
    return { status: "enriched" };
  }
}
