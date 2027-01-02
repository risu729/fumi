import { Hono } from "hono";
import * as v from "valibot";
import { HttpError } from "../shared/auth.ts";
import { archiveCandidate } from "../catalog/archive-key.ts";
import { MAIL_SOURCE_SQL } from "../shared/mail-record.ts";
import {
  allowMethods,
  type Authenticated,
  jsonBody,
  noQueryParams,
  requireScope,
  REST,
  sameOrigin,
} from "../shared/http.ts";
import { reextractProcessing, retryFailedProcessing } from "../processing/processing-jobs.ts";

export interface ProcessingRetryEnvironment {
  MAIL_CATALOG: D1Database;
  MAIL_PROCESSING: Parameters<typeof retryFailedProcessing>[1];
}
/** The attempt that the caller saw. */
const retrySchema = v.strictObject({
  expectedAttempt: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(Number.MAX_SAFE_INTEGER - 1),
  ),
});
const conflict = () => new HttpError(409, "retry_conflict");

/** Starts the next attempt of exactly one mail, by its `mail_<id>` without the prefix. */
async function startAgain(
  env: ProcessingRetryEnvironment,
  start: typeof retryFailedProcessing,
  ingestId: string,
  expectedAttempt: number,
): Promise<void> {
  try {
    // External IDs are scoped by source kind/namespace in the catalog. Do not
    // select an arbitrary source if corrupt or conflicting identities exist.
    const sources = await env.MAIL_CATALOG.withSession("first-primary")
      .prepare(
        `SELECT s.raw_key,s.raw_state FROM archive_sources s
        WHERE s.external_id=? AND ${MAIL_SOURCE_SQL} LIMIT 2`,
      )
      .bind(ingestId)
      .all<{ raw_key: string; raw_state: string }>();
    if (!sources.results.length) throw new HttpError(404, "not_found");
    if (sources.results.length !== 1) throw conflict();
    const source = sources.results[0]!;
    const candidate = archiveCandidate(source.raw_key);
    if (
      !candidate ||
      candidate.ingestId !== ingestId ||
      source.raw_key !== `${candidate.prefix}/raw.eml` ||
      source.raw_state !== "present"
    )
      throw conflict();
    const accepted = await start(
      env.MAIL_CATALOG,
      env.MAIL_PROCESSING,
      source.raw_key,
      expectedAttempt,
    );
    if (!accepted) throw conflict();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    // A lost response can follow a committed retry. The same expected attempt
    // cannot advance again; inspect status before choosing a different attempt.
    throw new HttpError(503, "processing_retry_unavailable", { cause: error });
  }
}

/**
 * `retry` starts a failed job again; `reextract` extracts a complete mail again and keeps its
 * routing (docs/processing-workflows.md#operator-re-extraction). Both are for a script that
 * names its origin.
 */
export const processingRetryRoutes = new Hono<Authenticated>();

const MAIL_ID = "mail_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";

for (const [action, start] of [
  ["retry", retryFailedProcessing],
  ["reextract", reextractProcessing],
] as const) {
  processingRetryRoutes.use(`/${action}/${REST}`, requireScope({ all: ["mail:import"] }));
  processingRetryRoutes.all(
    `/${action}/:mail{${MAIL_ID}}`,
    sameOrigin({ requireOriginHeader: true }),
    allowMethods("POST"),
    noQueryParams,
    async (c) => {
      const { expectedAttempt } = await jsonBody(c.req.raw, retrySchema, 128);
      await startAgain(c.env, start, c.req.param("mail").slice("mail_".length), expectedAttempt);
      return Response.json({ status: "accepted", attempt: expectedAttempt + 1 }, { status: 202 });
    },
  );
}
