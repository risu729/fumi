// Hands a mail from the processing Workflow to the enrichment Workflow
// (docs/processing-workflows.md#enrichment). Kept apart from mail-enrichment.ts, so that
// the processing Workflow never loads what fetches from other hosts or calls AI.
import * as v from "valibot";
import { archiveCandidate } from "../catalog/archive-key.ts";
import { SIGNATURE_PART } from "../security/smime-view.ts";
import { createInstances, processingIdentity, processingInstanceId } from "./processing-jobs.ts";

const enrichmentParamsSchema = v.pipe(
  v.object({
    rawKey: v.string(),
    /** The processing attempt that finished: its extraction is the one enriched. */
    attempt: v.number(),
    /** An imported mail gets only its signature checked. */
    imported: v.boolean(),
  }),
  v.check(({ rawKey, attempt }) => processingIdentity(rawKey, attempt) !== null),
);
export type EnrichmentParams = v.InferOutput<typeof enrichmentParamsSchema>;

interface EnrichmentEnvironment {
  MAIL_CATALOG: D1Database;
  MAIL_ENRICHMENT: Pick<Workflow<EnrichmentParams>, "createBatch">;
}

/** One instance for each processing attempt, so a step that is tried again starts no second. */
export function enrichmentInstanceId(rawKey: string, attempt: number): string {
  // Refuses an invalid key or attempt.
  processingInstanceId(rawKey, attempt);
  const { day, ingestId } = archiveCandidate(rawKey)!;
  return `enrich-v1-${day}-${ingestId}-${attempt}`;
}

export function parseEnrichmentParams(value: unknown): EnrichmentParams | null {
  const params = v.safeParse(enrichmentParamsSchema, value);
  return params.success ? params.output : null;
}

/**
 * Starts the enrichment of a mail whose processing is done. An imported mail without an
 * S/MIME signature has nothing to enrich and starts none. Throws when the instance was not
 * created, for the step's retry.
 */
export async function startEnrichment(
  env: EnrichmentEnvironment,
  params: EnrichmentParams,
): Promise<{ status: "started" | "nothing_to_enrich" }> {
  if (params.imported) {
    const signed = await env.MAIL_CATALOG.prepare(
      `SELECT 1 AS signed FROM mail_extractions
        WHERE raw_key=? AND status='complete' AND attachments_json LIKE ?`,
    )
      .bind(params.rawKey, SIGNATURE_PART)
      .first();
    if (!signed) return { status: "nothing_to_enrich" };
    // Recorded as not checked yet, before the start: the scheduled S/MIME pass looks for
    // new live mail itself, but for an imported one only by its record.
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO mail_smime (raw_key,result,checked_at) VALUES (?,'check_failed',?)
        ON CONFLICT (raw_key) DO NOTHING`,
    )
      .bind(params.rawKey, Date.now())
      .run();
  }
  const id = enrichmentInstanceId(params.rawKey, params.attempt);
  const batch = await createInstances(env.MAIL_ENRICHMENT, [{ id, params }]);
  // 10405: an earlier try created it.
  if (batch.created.length === 0 && !batch.errors.some((error) => error.code === 10405))
    throw new Error("Enrichment creation was not acknowledged");
  return { status: "started" };
}
