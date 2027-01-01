// The rows of `routing_dispatch_outbox`, one per source and lane (`action` or
// `owner:<pluginId>`): their receipts, retries and ends.
import { dispatchDigest } from "./plugin-offer.ts";
import { INGRESS_MANIFEST, sourceFence } from "./routing-dispatch-source.ts";
import type { OfferAdapter, OfferReceipt } from "./plugin-offer.ts";
import type { DispatchConfiguration, OfferField } from "./routing-dispatch-config.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type { ShadowCandidate } from "./routing.ts";

export interface Outbox {
  operation_id: string;
  raw_key: string;
  lane: string;
  revision: number;
  generation: number;
  source_sha256: string;
  extraction_updated_at: number;
  manifest_key: string;
  target_id: string;
  adapter_json: string;
  credential_sha256: string | null;
  payload_json: string;
  request_sha256: string;
  grant_fields_json: string;
  state:
    | "ready"
    | "sending"
    | "retry"
    | "uncertain"
    | "handled"
    | "accepted"
    | "not_applicable"
    | "rejected"
    | "revoked"
    | "dead";
  attempts: number;
  attempt_expires_at: number;
  reconciliation_attempts: number;
  next_attempt_at: number;
  lease_token: string | null;
  lease_until: number;
  receipt_json: string | null;
  failure_code: string | null;
  created_at: number;
}

/** Delays before the second to fifth offer of an owner after a guaranteed no-effect
 * answer such as Kogane's `retryable_error` while its code request is in flight. The
 * second to fourth offers go out within 7 seconds, inside the owner's sixty-second code
 * window. The last one waits a minute, past that window, so an owner that stays busy
 * answers it with a durable decline rather than exhausting its retries and logging an
 * owner error before ordinary routing proceeds. */
const OWNER_RETRY_DELAYS = [1000, 2000, 4000, 60_000] as const;

function ownerRetryDelay(attempts: number) {
  return OWNER_RETRY_DELAYS[Math.min(Math.max(attempts, 1), OWNER_RETRY_DELAYS.length) - 1]!;
}

/** An exclusive owner lane not settled this long after receipt times out and falls through
 * to ordinary routing (ADR 0014 amendment). */
export const OWNER_SETTLE_MS = 15 * 60_000;

/** Emits a structured Workers Logs / Workers Issues error for an exclusive owner failure
 * without altering the mail's routing outcome or logging mail content / tokens. */
export function logPluginError(fields: {
  rawKey: string;
  pluginId: string;
  failureCode: string;
  state: string;
  attempts?: number;
}) {
  console.error(
    JSON.stringify({
      event: "plugin_error",
      mode: "exclusive",
      ingestId: fields.rawKey.split("/")[2] ?? "",
      pluginId: fields.pluginId,
      failureCode: fields.failureCode,
      state: fields.state,
      ...(fields.attempts === undefined ? {} : { attempts: fields.attempts }),
    }),
  );
}

/** An outbox row granted `signIn` keeps its codes, links and text at most this long
 * after it was created; then it is never sent again (ADR 0014 decision 9). */
export const SIGN_IN_KEEP_MS = 15 * 60_000;

/** The outbox row was built for an owner granted `signIn`. Its grant never changes. */
export const SIGN_IN_ROW_SQL = `EXISTS(SELECT 1 FROM json_each(grant_fields_json) WHERE value='signIn')`;

/** The frozen payload without its codes, links and text. The request hash stays, so a
 * receipt lookup still works; the body is never sent again. */
const SCRUBBED_PAYLOAD_SQL = `json_remove(payload_json,'$.input.signIn','$.input.text')`;

export function grantsSignIn(row: Pick<Outbox, "grant_fields_json">) {
  return (JSON.parse(row.grant_fields_json) as string[]).includes("signIn");
}

export const MAX_ATTEMPTS = 5;

/** A generic webhook row that has been sent at least once stays with the
 * destination generation that received it (ADR 0003): its receiver holds the
 * `webhook-id` deduplication state, a new destination would not. */
export const ATTEMPTED_WEBHOOK = "attempts>0 AND json_extract(adapter_json,'$.kind')='webhook'";

export async function routingOperationId(rawKey: string, lane: string): Promise<string> {
  return dispatchDigest(JSON.stringify(["fumi-routing-v1", rawKey, lane]));
}

export async function saveReceipt(
  db: D1DatabaseSession,
  row: Outbox,
  receipt: OfferReceipt,
  now: number,
  token?: string,
  httpAcceptance = false,
) {
  if (receipt.operationId !== row.operation_id || receipt.requestSha256 !== row.request_sha256)
    throw new Error("Receipt identity mismatch");
  let state: Outbox["state"] =
    receipt.result === "not_found" || receipt.result === "retryable_error"
      ? "retry"
      : receipt.result;
  if (httpAcceptance && state === "handled") state = "accepted";
  if (state === "retry" && row.attempts >= MAX_ATTEMPTS) state = "dead";
  // A row granted `signIn` is not sent again once 15 minutes old (ADR 0014 decision 9).
  const signIn = grantsSignIn(row);
  const expired = signIn && state === "retry" && now >= row.created_at + SIGN_IN_KEEP_MS;
  if (expired) state = "dead";
  // Its codes, links and text leave the frozen payload with a terminal receipt, and with
  // any receipt once it is 15 minutes old.
  const scrub =
    signIn && (!["retry", "uncertain"].includes(state) || now >= row.created_at + SIGN_IN_KEEP_MS);
  const failure = expired
    ? "sign_in_expired"
    : state === "dead"
      ? "retry_exhausted"
      : state === "rejected"
        ? "adapter_rejected"
        : state === "uncertain"
          ? row.failure_code === "owner_settle_timeout"
            ? "owner_settle_timeout"
            : "outcome_uncertain"
          : state === "accepted"
            ? "http_acceptance_only"
            : null;
  const result = await db
    .prepare(`UPDATE routing_dispatch_outbox SET state=?,receipt_json=?,failure_code=?,
    next_attempt_at=?,lease_token=NULL,lease_until=0,updated_at=?,
    payload_json=CASE WHEN ?=1 THEN ${SCRUBBED_PAYLOAD_SQL} ELSE payload_json END
    WHERE operation_id=? AND request_sha256=? ${token ? "AND lease_token=?" : "AND state='uncertain'"}`)
    .bind(
      state,
      JSON.stringify(receipt),
      failure,
      state === "uncertain"
        ? Math.max(row.attempt_expires_at + 1, now + Math.min(3_600_000, 1000 * 2 ** row.attempts))
        : state === "retry" && row.lane !== "action"
          ? now + ownerRetryDelay(row.attempts)
          : now + Math.min(3_600_000, 1000 * 2 ** row.attempts),
      now,
      scrub ? 1 : 0,
      row.operation_id,
      row.request_sha256,
      ...(token ? [token] : []),
    )
    .run();
  if (
    result.meta.changes > 0 &&
    row.lane.startsWith("owner:") &&
    (state === "rejected" ||
      state === "dead" ||
      (state === "uncertain" && row.state !== "uncertain"))
  )
    logPluginError({
      rawKey: row.raw_key,
      pluginId: row.target_id,
      failureCode: failure ?? state,
      state,
      attempts: row.attempts,
    });
  return result.meta.changes > 0;
}

/**
 * Ends the rows granted `signIn` that are 15 minutes old (ADR 0014 decision 9): one that
 * may still be sent ends `dead`, with its codes, links and text removed from the frozen
 * payload, and an `uncertain` one loses them too while its receipt is still looked up by
 * its request hash. A row being sent is left to its attempt, which scrubs it with the
 * receipt. Only `operationId`'s row when given. These are the statements; the caller
 * runs them, alone or in a larger batch.
 */
export function signInExpiry(db: D1DatabaseSession, now: number, operationId?: string) {
  const one = operationId ?? null;
  return [
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state='dead',failure_code='sign_in_expired',
      payload_json=${SCRUBBED_PAYLOAD_SQL},next_attempt_at=?,updated_at=?
      WHERE state IN ('ready','retry','revoked') AND created_at<=? AND ${SIGN_IN_ROW_SQL}
      AND (? IS NULL OR operation_id=?)
      RETURNING raw_key,lane,target_id,attempts`)
      .bind(now, now, now - SIGN_IN_KEEP_MS, one, one),
    db
      .prepare(`UPDATE routing_dispatch_outbox SET payload_json=${SCRUBBED_PAYLOAD_SQL},updated_at=?
      WHERE state='uncertain' AND created_at<=? AND ${SIGN_IN_ROW_SQL}
      AND (json_type(payload_json,'$.input.signIn') IS NOT NULL OR json_type(payload_json,'$.input.text') IS NOT NULL)
      AND (? IS NULL OR operation_id=?)`)
      .bind(now, now - SIGN_IN_KEEP_MS, one, one),
  ];
}

export function logExpiredSignInRows(result: D1Result<unknown> | undefined) {
  const rows = (result?.results ?? []) as {
    raw_key: string;
    lane: string;
    target_id: string;
    attempts: number;
  }[];
  for (const row of rows) {
    if (row.lane.startsWith("owner:"))
      logPluginError({
        rawKey: row.raw_key,
        pluginId: row.target_id,
        failureCode: "sign_in_expired",
        state: "dead",
        attempts: row.attempts,
      });
  }
}

export async function expireSignInRows(db: D1DatabaseSession, now: number, operationId?: string) {
  const [expired] = await db.batch(signInExpiry(db, now, operationId));
  logExpiredSignInRows(expired);
}

/** Records an unattempted owner lane as `dead` with a fixed failure code
 * (`input_unavailable` or `owner_unavailable_timeout`) and no payload under the current
 * lease fence, logging a structured error once when the transition commits. `held` when a
 * concurrent worker wrote the lane first or this pass no longer holds the source. */
export async function recordOwnerDead(
  db: D1DatabaseSession,
  config: DispatchConfiguration,
  globalToken: string,
  item: RoutingDispatchSource,
  lane: string,
  operationId: string,
  targetId: string,
  adapter: OfferAdapter,
  fields: OfferField[],
  failureCode: string,
  now: number,
): Promise<"dead" | "held"> {
  const fence = sourceFence(item);
  // Written only under this pass's source lease, configuration and source, as a claim is:
  // a worker whose lease expired or whose configuration was replaced writes nothing. One
  // batch, one round trip.
  const [updated, inserted, recordedRows] = await db.batch<{
    state: string;
    failure_code: string | null;
  }>([
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state='dead',failure_code=?,
    payload_json=${SCRUBBED_PAYLOAD_SQL},updated_at=?
    WHERE operation_id=? AND attempts=0 AND state IN ('ready','revoked')
    AND EXISTS(SELECT 1 FROM routing_dispatch_control c JOIN routing_dispatch_jobs j ON j.raw_key=?
      WHERE ${fence.sql} AND c.id=1 AND c.accepting=1 AND c.paused=0 AND j.lease_token=? AND c.configuration_sha256=? AND j.lease_until>?)`)
      .bind(
        failureCode,
        now,
        operationId,
        item.rawKey,
        ...fence.binds,
        globalToken,
        config.configurationSha256,
        Date.now(),
      ),
    db
      .prepare(`INSERT OR IGNORE INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
    extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,request_sha256,grant_fields_json,
    state,failure_code,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,?,?,NULL,'{}','',?,'dead',?,?,?
    WHERE EXISTS(SELECT 1 FROM routing_dispatch_control c JOIN routing_dispatch_jobs j ON j.raw_key=?
      WHERE ${fence.sql} AND c.id=1 AND c.accepting=1 AND c.paused=0 AND j.lease_token=? AND c.configuration_sha256=? AND j.lease_until>?)`)
      .bind(
        operationId,
        item.rawKey,
        lane,
        config.artifact.revision,
        config.artifact.generation,
        item.rawSha256,
        item.extractionUpdatedAt,
        item.manifestKey,
        targetId,
        JSON.stringify(adapter),
        JSON.stringify(fields),
        failureCode,
        now,
        now,
        item.rawKey,
        ...fence.binds,
        globalToken,
        config.configurationSha256,
        Date.now(),
      ),
    db
      .prepare("SELECT state,failure_code FROM routing_dispatch_outbox WHERE operation_id=?")
      .bind(operationId),
  ]);
  if (
    ((updated?.meta.changes ?? 0) > 0 || (inserted?.meta.changes ?? 0) > 0) &&
    lane.startsWith("owner:")
  )
    logPluginError({
      rawKey: item.rawKey,
      pluginId: targetId,
      failureCode,
      state: "dead",
      attempts: 0,
    });
  const recorded = recordedRows?.results[0];
  return recorded?.state === "dead" && recorded.failure_code === failureCode ? "dead" : "held";
}

export const outboxRow = (db: D1DatabaseSession, operationId: string) =>
  db.prepare("SELECT * FROM routing_dispatch_outbox WHERE operation_id=?").bind(operationId);

/** Owner offers built at ingress that were sent and may still be retried, as router
 * candidates taken from their frozen bodies. */
export async function ingressOwnerCandidates(
  db: D1DatabaseSession,
  rawKey: string,
): Promise<ShadowCandidate[]> {
  const rows = await db
    .prepare(`SELECT payload_json FROM routing_dispatch_outbox WHERE raw_key=? AND lane!='action'
    AND manifest_key=? AND attempts>0 AND state IN ('retry','revoked') ORDER BY created_at,operation_id`)
    .bind(rawKey, INGRESS_MANIFEST)
    .all<{ payload_json: string }>();
  return rows.results.flatMap((row) => {
    const payload = JSON.parse(row.payload_json) as Partial<
      Record<"pluginId" | "manifestVersion" | "manifestSha256", unknown>
    >;
    return typeof payload.pluginId === "string" &&
      typeof payload.manifestVersion === "string" &&
      typeof payload.manifestSha256 === "string"
      ? [
          {
            pluginId: payload.pluginId,
            manifestVersion: payload.manifestVersion,
            manifestSha256: payload.manifestSha256,
            mode: "exclusive" as const,
          },
        ]
      : [];
  });
}

/** Whether an exclusive owner lane of this source timed out in an uncertain or previously
 * sent state (ADR 0014 amendment): reconciliation was exhausted, or a sent lane is still in
 * `sending`, `uncertain` or `revoked` 15 minutes after receipt or lane creation, whichever
 * is later. Such a lane skips subsequent exclusive owners (to avoid double-consuming a
 * single-use token) while falling through to ordinary CEL rules and the classifier. */
export function ownerLaneUncertainTimedOut(
  db: D1DatabaseSession,
  item: RoutingDispatchSource,
  now: number,
  received: number,
) {
  return db
    .prepare(`SELECT operation_id,raw_key,lane,target_id,state,attempts,failure_code FROM routing_dispatch_outbox
    WHERE raw_key=? AND lane!='action'
    AND ((state='uncertain' AND failure_code='reconciliation_exhausted')
      OR (attempts>0 AND state IN ('sending','uncertain','revoked') AND ?>=MAX(created_at,?)+?))
    LIMIT 1`)
    .bind(item.rawKey, now, received, OWNER_SETTLE_MS);
}

/** Records `owner_settle_timeout` once on an open timed-out owner lane (`sending`,
 * `uncertain`, or `revoked`) and logs a structured error only on the transition, so
 * subsequent passes neither repeat the log nor clobber `reconciliation_exhausted`. */
export async function markOwnerSettleTimeout(
  db: D1DatabaseSession,
  row: {
    operation_id: string;
    raw_key: string;
    target_id: string;
    state: string;
    attempts: number;
    failure_code: string | null;
  },
  now: number,
) {
  if (
    row.failure_code === "reconciliation_exhausted" ||
    row.failure_code === "owner_settle_timeout"
  )
    return;
  const marked = await db
    .prepare(`UPDATE routing_dispatch_outbox SET failure_code='owner_settle_timeout',updated_at=?
      WHERE operation_id=? AND state IN ('sending','uncertain','revoked')
      AND COALESCE(failure_code,'') NOT IN ('reconciliation_exhausted','owner_settle_timeout')`)
    .bind(now, row.operation_id)
    .run();
  if (marked.meta.changes > 0)
    logPluginError({
      rawKey: row.raw_key,
      pluginId: row.target_id,
      failureCode: "owner_settle_timeout",
      state: row.state,
      attempts: row.attempts,
    });
}

/** The earliest due time of a retryable offer of this source (or of one operation), or
 * null. */
export async function dueRetry(
  db: D1DatabaseSession,
  rawKey: string,
  operationId?: string,
): Promise<number | null> {
  const row = await db
    .prepare(`SELECT MIN(next_attempt_at) AS due FROM routing_dispatch_outbox WHERE raw_key=?
    AND state='retry' AND attempts<? AND (? IS NULL OR operation_id=?)`)
    .bind(rawKey, MAX_ATTEMPTS, operationId ?? null, operationId ?? null)
    .first<{ due: number | null }>();
  return row?.due ?? null;
}
