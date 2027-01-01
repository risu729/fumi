import * as v from "valibot";
import { FULL_SCAN, closeScan, openScan, requestFullScan } from "../shared/scan-schedule.ts";
import {
  canonicalOfferJson,
  dispatchDigest,
  exchangeOffer,
  exchangeWebhook,
} from "./plugin-offer.ts";
import { AuthDomainUnavailableError, routingSignals } from "./routing-auth.ts";
import { copyRoutedSql, routedCopy } from "./routing-copies.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import { PASS_LIMIT, observe, reconcileRoutingDispatch } from "./routing-dispatch-control.ts";
import { GrantUnavailableError, projectedInput } from "./routing-dispatch-input.ts";
import { INGRESS_LEASE, LEASE, job } from "./routing-dispatch-job.ts";
import {
  ATTEMPTED_WEBHOOK,
  MAX_ATTEMPTS,
  OWNER_SETTLE_MS,
  SIGN_IN_KEEP_MS,
  SIGN_IN_ROW_SQL,
  dueRetry,
  expireSignInRows,
  grantsSignIn,
  ingressOwnerCandidates,
  logPluginError,
  markOwnerSettleTimeout,
  outboxRow,
  ownerLaneUncertainTimedOut,
  recordOwnerDead,
  routingOperationId,
  saveReceipt,
} from "./routing-dispatch-outbox.ts";
import {
  DISPATCH_SOURCE_SQL,
  FAILED_SOURCE_SQL,
  INGRESS_MANIFEST,
  hasCopies,
  source,
  sourceFence,
} from "./routing-dispatch-source.ts";
import {
  bindDestinationIdentity,
  boundedCallback,
  credentialIdentity,
  ready,
  sleep,
  snapshotRuntime,
  transportFor,
} from "./routing-dispatch-transport.ts";
import {
  CLASSIFICATION_FAILED_EVIDENCE,
  COPY_HANDLED_EVIDENCE,
  COPY_NOTIFIED_EVIDENCE,
  FAILED_MANIFEST,
  NOTE_IGNORE_PREFIX,
  SPAM_EVIDENCE,
} from "./routing-outcome.ts";
import { routingCategorySchema, routingReceivedAt } from "./routing.ts";
import type { OfferAdapter, PluginOfferRequest } from "./plugin-offer.ts";
import type { DispatchConfiguration, OfferField } from "./routing-dispatch-config.ts";
import type { Outbox } from "./routing-dispatch-outbox.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
  RoutingFallback,
} from "./routing-dispatch-transport.ts";
import type { ShadowDecision } from "./routing.ts";

/** No job row, one for other bytes or another extraction, or an undecided (`waiting` or
 * `held`) job of an older configuration. A job decided under an older revision (`ignored`,
 * `complete` or `dead`) keeps its outcome; a new revision does not route it again
 * (owner, 2026-12-12 04:02 UTC). */
const STALE_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=e.raw_sha256 OR j.extraction_updated_at!=e.updated_at OR (j.revision<? AND j.state IN ('waiting','held'))`;

/** 1 for a source whose notification has a retry due: routing the source makes that
 * attempt. An owner's retry does not count, since a source may be past its owners. Takes
 * the current time; reads only the due `retry` rows, from their state index. */
const RETRY_DUE_SQL = `COALESCE(j.raw_key,'') IN (SELECT raw_key FROM routing_dispatch_outbox WHERE state='retry' AND next_attempt_at<=? AND lane='action')`;

/** A failed source's job records minus the failed job's `updated_at`; as for mail, only an
 * undecided job of an older configuration is routed again. */
const STALE_FAILED_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=s.raw_sha256 OR j.extraction_updated_at!=-p.updated_at OR (j.revision<? AND j.state IN ('waiting','held'))`;

/** An SMS without a current job: none, one for other bytes, or an undecided job of an older
 * configuration. */
const STALE_SMS_JOB_SQL = `j.raw_key IS NULL OR j.source_sha256!=m.raw_sha256 OR (j.revision<? AND j.state IN ('waiting','held'))`;

/** Every pass looks for SMS of the last day without a current job; the hourly full pass
 * looks across all of them, as it does for mail. */
const SMS_RECENT_MS = 24 * 60 * 60 * 1000;

/** The one classification of a failure notification. */
const FAILURE_RESOLUTION: RoutingFallback = {
  outcome: "notify",
  category: null,
  urgent: false,
  evidenceCode: "extraction_failed",
};

/** The failure code of an owner lane declined without an offer: the owner is granted
 * `signIn` and the source has no fresh code or link, nor a subject that names a code. */
const NO_SIGN_IN = "no_sign_in";

/** The failure code of an owner lane that ended without a send because a granted field
 * could not be built for its source. */
const INPUT_UNAVAILABLE_CODE = "input_unavailable";

const INPUT_UNAVAILABLE = Symbol("input unavailable");

function webhookRetryDelay(attempts: number) {
  return Math.min(3_600_000, 60_000 * 4 ** Math.max(0, attempts - 1));
}

const reasonPattern = /^[a-z][a-z0-9_]{0,63}$/;

const fallbackSchema = v.strictObject({
  outcome: v.picklist(["notify", "leave", "ignore", "unknown"]),
  category: v.nullable(routingCategorySchema),
  urgent: v.boolean(),
  evidenceCode: v.pipe(v.string(), v.regex(reasonPattern)),
  senderNote: v.optional(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/))),
  spam: v.optional(v.literal(true)),
});

const gateSchema = v.strictObject({
  outcome: v.picklist(["allow", "ignore", "hold"]),
  evidenceCode: v.pipe(v.string(), v.regex(reasonPattern)),
});

async function currentFence(
  db: D1DatabaseSession,
  config: DispatchConfiguration,
  token: string,
  item: RoutingDispatchSource,
) {
  // A stored rule set is never changed, so it is still current while no newer one exists,
  // which the statement below checks (ADR 0020).
  const fence = sourceFence(item);
  return !!(await db
    .prepare(`SELECT 1 FROM routing_dispatch_control c JOIN routing_dispatch_jobs j ON j.raw_key=?
    WHERE ${fence.sql} AND c.id=1 AND c.accepting=1 AND c.paused=0
    AND c.configuration_sha256=? AND j.lease_token=? AND j.lease_until>?
    AND (SELECT max(id) FROM routing_rule_sets)=?`)
    .bind(
      item.rawKey,
      ...fence.binds,
      config.configurationSha256,
      token,
      Date.now(),
      config.stored.id,
    )
    .first());
}

export async function attempt(
  env: RoutingDispatchEnvironment,
  db: D1DatabaseSession,
  config: DispatchConfiguration,
  globalToken: string,
  item: RoutingDispatchSource,
  lane: string,
  targetId: string,
  adapter: OfferAdapter,
  fields: OfferField[],
  payloadExtra: Record<string, unknown>,
  runtime: RoutingDispatchRuntime,
  budget: { remaining: number },
  resolution?: RoutingFallback,
  /** A failure notification (ADR 0007) is sent without the notification gate. */
  gated = true,
  /** The static rule that decided this notification; kept with the payload it built. */
  ruleId: string | null = null,
  /** The lane's row, when the caller read it (null for none) under the lease `globalToken`. */
  known?: Outbox | null,
): Promise<Outbox["state"] | "held" | { state: "ignored"; evidenceCode: string }> {
  const operationId = await routingOperationId(item.rawKey, lane);
  let row = known === undefined ? await outboxRow(db, operationId).first<Outbox>() : known;
  // Settled for good. This includes a `signIn` decline that never left fumi (failure code
  // `no_sign_in`): unlike an unsent offer it is not rebuilt, so a later pass cannot offer
  // the source to this owner after a lower one.
  if (row && ["handled", "accepted", "not_applicable", "rejected", "dead"].includes(row.state))
    return row.state;
  if (row?.state === "uncertain" || row?.state === "sending") return row.state;
  // An owner offer built at ingress (ADR 0012) that has left fumi keeps its frozen body
  // and identity: a later pass retries it against the same original bytes, not against
  // the extraction that completed since.
  if (
    row &&
    lane !== "action" &&
    row.manifest_key === INGRESS_MANIFEST &&
    row.attempts > 0 &&
    row.source_sha256 === item.rawSha256 &&
    item.basis !== "ingress"
  )
    item = {
      ...item,
      basis: "ingress",
      extractionUpdatedAt: row.extraction_updated_at,
      manifestKey: INGRESS_MANIFEST,
    };
  const sourceChanged = (existing: Outbox) =>
    existing.source_sha256 !== item.rawSha256 ||
    existing.extraction_updated_at !== item.extractionUpdatedAt ||
    existing.manifest_key !== item.manifestKey;
  const grantChanged = (existing: Outbox) => JSON.stringify(fields) !== existing.grant_fields_json;
  const classificationChanged = (existing: Outbox) => {
    if (lane !== "action" || !resolution) return false;
    const frozen = JSON.parse(existing.payload_json) as {
      classification?: { category: string | null; urgent: boolean; evidenceCode: string };
    };
    const failed = (code: string) => code === CLASSIFICATION_FAILED_EVIDENCE;
    return (
      !frozen.classification ||
      frozen.classification.category !== resolution.category ||
      frozen.classification.urgent !== resolution.urgent ||
      // Only a failure that never left fumi gives way to an answer.
      (existing.attempts === 0 &&
        failed(frozen.classification.evidenceCode) !== failed(resolution.evidenceCode))
    );
  };
  const transport = transportFor(env, runtime);
  const fingerprint = await credentialIdentity(adapter, transport);
  // While the adapter has no credentials the row waits: nothing could be sent.
  const credentialsChanged = (existing: Outbox) =>
    ready(adapter, transport) && existing.credential_sha256 !== fingerprint;
  // A payload that no attempt has claimed has never left fumi, so it is rebuilt
  // from the current decision and for the current credentials. Only an attempted
  // payload stays frozen and holds.
  if (
    row &&
    row.attempts === 0 &&
    (row.revision !== config.artifact.revision ||
      sourceChanged(row) ||
      grantChanged(row) ||
      classificationChanged(row) ||
      credentialsChanged(row))
  ) {
    await db
      .prepare(
        "DELETE FROM routing_dispatch_outbox WHERE operation_id=? AND attempts=0 AND state IN ('ready','revoked')",
      )
      .bind(operationId)
      .run();
    // Not one batch with the delete: a row another worker inserts between the two is
    // held below (a test pins this). A row with the same bytes inserted later is sent,
    // as before batching.
    row = await db
      .prepare("SELECT * FROM routing_dispatch_outbox WHERE operation_id=?")
      .bind(operationId)
      .first<Outbox>();
    // A row that survived the delete was claimed or inserted by a concurrent worker
    // whose decision was never checked here; the next pass reads it from the start.
    if (row) return "held";
  }
  const now = runtime.now?.() ?? Date.now();
  // Codes and links are kept briefly: a row granted `signIn` that is not finished 15
  // minutes after it was created is never sent again (ADR 0014 decision 9). An owner still
  // in `retry` 15 minutes after receipt ends too, so that it is not offered the source after
  // the next owner. Both come before every check that holds the row, such as an extraction
  // written again since: a held row would keep the source from the rules for good.
  if (row && grantsSignIn(row) && now >= row.created_at + SIGN_IN_KEEP_MS) {
    await expireSignInRows(db, now, operationId);
    return "dead";
  }
  const received = item.receivedAt === null ? 0 : Date.parse(item.receivedAt) || 0;
  if (
    row &&
    lane !== "action" &&
    row.state === "retry" &&
    row.attempts > 0 &&
    now >= Math.max(row.created_at, received) + OWNER_SETTLE_MS
  ) {
    const expired = await db
      .prepare(`UPDATE routing_dispatch_outbox SET state='dead',failure_code='owner_settle_timeout',
        next_attempt_at=?,updated_at=? WHERE operation_id=? AND state='retry'`)
      .bind(now, now, operationId)
      .run();
    // A concurrent worker settled or claimed the lane first: the next pass reads it.
    if (expired.meta.changes === 0) return "held";
    logPluginError({
      rawKey: item.rawKey,
      pluginId: row.target_id,
      failureCode: "owner_settle_timeout",
      state: "dead",
      attempts: row.attempts,
    });
    return "dead";
  }
  if (row && sourceChanged(row)) return "held";
  // An owner granted `signIn` is offered only code and sign-in mail (ADR 0014 decision
  // 8), and only while it is fresh: mail received earlier, such as a backlog routed when
  // the owner is adopted, is passed over. Any other source goes on to the next owner and
  // the ordinary rules, even while that owner cannot be reached. Once the source is no
  // longer fresh, an owner that cannot be reached is not recorded as declining it: it is
  // `held` below, and routeOne ends the lane as `owner_unavailable_timeout`.
  // An owner granted a text this source cannot supply, such as a text part over 16 KiB,
  // is never offered it: the lane ends `dead` (`input_unavailable`) without a send, logs
  // a structured error, and falls through to any next owner and ordinary rules instead of
  // being held and retried for good. The ingress pass checks its fields first and leaves
  // such an owner to this pass.
  const projected = async () => {
    try {
      return await projectedInput(env, item, fields);
    } catch (error) {
      if (!(error instanceof GrantUnavailableError)) throw error;
      if (item.basis !== "mime" && item.basis !== "sms") throw error;
      return INPUT_UNAVAILABLE;
    }
  };
  const signInInput =
    !row && fields.includes("signIn")
      ? item.receivedAt !== null && now < Date.parse(item.receivedAt) + SIGN_IN_KEEP_MS
        ? await projected()
        : ready(adapter, transport)
          ? null
          : undefined
      : undefined;
  if (signInInput === INPUT_UNAVAILABLE)
    return recordOwnerDead(
      db,
      config,
      globalToken,
      item,
      lane,
      operationId,
      targetId,
      adapter,
      fields,
      INPUT_UNAVAILABLE_CODE,
      now,
    );
  if (signInInput === null) {
    // The decline is recorded, with no payload, so that later passes (the Workflow after
    // an ingress offer included) keep it even when a DKIM lookup or a decoded part would
    // now differ, and no lower owner offered meanwhile is followed by this one.
    const [, declinedRows] = await db.batch<{ failure_code: string | null }>([
      db
        .prepare(`INSERT OR IGNORE INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
      extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,request_sha256,grant_fields_json,
      state,failure_code,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,'{}','',?,'not_applicable',?,?,?)`)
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
          NO_SIGN_IN,
          now,
          now,
        ),
      db
        .prepare("SELECT failure_code FROM routing_dispatch_outbox WHERE operation_id=?")
        .bind(operationId),
    ]);
    const declined = declinedRows?.results[0];
    // A concurrent worker inserted an offer first: the next pass reads it.
    return declined?.failure_code === NO_SIGN_IN ? "not_applicable" : "held";
  }
  if (row && row.next_attempt_at > now && row.state !== "revoked") return row.state;
  if (!ready(adapter, transport)) return "held";
  if (row && row.credential_sha256 !== fingerprint) {
    const noEffect = row.receipt_json
      ? (JSON.parse(row.receipt_json) as { result?: string }).result
      : null;
    if (!(
      row.state === "revoked" &&
      row.generation < config.artifact.generation &&
      (noEffect === "retryable_error" || noEffect === "not_found")
    ))
      return "held";
  }
  if (row && (grantChanged(row) || classificationChanged(row))) return "held";
  const token = crypto.randomUUID();
  let attemptExpiresAt = 0;
  const fence = sourceFence(item);
  // The claim binds the exact bytes sent. A worker whose source lease
  // expired may still rebuild a never-attempted row: the bytes sent must be the
  // bytes whose hash D1 keeps for receipts and reconciliation, and the source and
  // grant identity a retry compares must be the ones checked above. A stored rule set is
  // never changed, so it is still current while no newer one exists (ADR 0020). A
  // notification is not sent once an owner is known to have handled the source: its late
  // answer can be reconciled while the classifier or the gate runs. Nor is it sent when a
  // copy of the same message settled it or is being sent, so of two copies routed at the
  // same time only one notifies.
  const copyRouted =
    lane === "action" && hasCopies(item)
      ? copyRoutedSql(item.rawKey, now < received + OWNER_SETTLE_MS)
      : null;
  const claim = (requestSha256: string) => {
    attemptExpiresAt = Date.now() + adapter.timeoutMs;
    return db
      .prepare(`UPDATE routing_dispatch_outbox SET state='sending',lease_token=?,lease_until=?,attempts=attempts+1,attempt_expires_at=?,
    revision=?,generation=?,target_id=?,adapter_json=?,credential_sha256=?,updated_at=? WHERE operation_id=? AND request_sha256=?
    AND source_sha256=? AND extraction_updated_at=? AND manifest_key=? AND grant_fields_json=?
    AND state IN ('ready','retry','revoked') AND attempts<? AND NOT (${ATTEMPTED_WEBHOOK} AND generation<>?)
    AND NOT (${SIGN_IN_ROW_SQL} AND created_at<=?) AND EXISTS(SELECT 1 FROM routing_dispatch_control c JOIN routing_dispatch_jobs j ON j.raw_key=?
      WHERE ${fence.sql} AND c.id=1 AND c.accepting=1 AND c.paused=0 AND j.lease_token=? AND c.configuration_sha256=? AND j.lease_until>?)
    AND (SELECT max(id) FROM routing_rule_sets)=?
    AND (lane!='action' OR NOT EXISTS(SELECT 1 FROM routing_dispatch_outbox o
      WHERE o.raw_key=routing_dispatch_outbox.raw_key AND o.lane!='action' AND o.state='handled'))
    ${copyRouted ? `AND NOT ${copyRouted.sql}` : ""}`)
      .bind(
        token,
        Date.now() + 30_000,
        attemptExpiresAt,
        config.artifact.revision,
        config.artifact.generation,
        targetId,
        JSON.stringify(adapter),
        fingerprint,
        now,
        operationId,
        requestSha256,
        item.rawSha256,
        item.extractionUpdatedAt,
        item.manifestKey,
        JSON.stringify(fields),
        MAX_ATTEMPTS,
        config.artifact.generation,
        now - SIGN_IN_KEEP_MS,
        item.rawKey,
        ...fence.binds,
        globalToken,
        config.configurationSha256,
        Date.now(),
        config.stored.id,
        ...(copyRouted?.binds ?? []),
      );
  };
  let claimed: D1Result | undefined;
  if (!row) {
    const input = signInInput ?? (await projected());
    if (input === INPUT_UNAVAILABLE)
      return recordOwnerDead(
        db,
        config,
        globalToken,
        item,
        lane,
        operationId,
        targetId,
        adapter,
        fields,
        INPUT_UNAVAILABLE_CODE,
        now,
      );
    if (!input) return "not_applicable";
    const body = canonicalOfferJson({
      schemaVersion: 1,
      kind: lane === "action" ? "notification" : "owner",
      operationId,
      ...(lane === "action" ? { messageId: item.messageId } : {}),
      source: {
        eventId: await dispatchDigest(JSON.stringify(["fumi-event-v1", item.rawKey])),
        rawSha256: item.rawSha256,
        receivedAt: item.receivedAt,
      },
      ...payloadExtra,
      input,
    });
    if (new TextEncoder().encode(body).byteLength > 32 * 1024) {
      // The same source gives the same body on every pass, so an owner is never offered it.
      if (lane === "action" || (item.basis !== "mime" && item.basis !== "sms")) return "held";
      return recordOwnerDead(
        db,
        config,
        globalToken,
        item,
        lane,
        operationId,
        targetId,
        adapter,
        fields,
        INPUT_UNAVAILABLE_CODE,
        now,
      );
    }
    const hash = await dispatchDigest(body);
    // The insert and the read of the row that won, in one round trip. An owner's offer
    // passes no gate, so it is claimed in the same one: a mail waits for each.
    const statements = [
      db
        .prepare(`INSERT OR IGNORE INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
      extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,request_sha256,grant_fields_json,rule_id,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'ready',?,?)`)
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
          fingerprint,
          body,
          hash,
          JSON.stringify(fields),
          ruleId,
          now,
          now,
        ),
      outboxRow(db, operationId),
    ];
    if (lane !== "action" && budget.remaining > 0) statements.push(claim(hash));
    const [, inserted, sending] = await db.batch<Outbox>(statements);
    claimed = sending;
    row = inserted?.results[0] ?? null;
    // A concurrent worker inserted a different payload first. Its decision was never
    // checked here, so hold; the next pass sends it if the decision is unchanged and
    // rebuilds it if it changed and the row is still unattempted.
    if (row?.request_sha256 !== hash) return "held";
  }
  if (!row) return "held";
  const ignore = async (evidenceCode: string) => {
    await db
      .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code=?,updated_at=?
      WHERE operation_id=? AND state IN ('ready','retry','revoked')`)
      .bind(evidenceCode, now, operationId)
      .run();
    return { state: "ignored" as const, evidenceCode };
  };
  if (lane === "action" && !resolution) return "held";
  if (lane === "action" && gated && resolution) {
    if (!runtime.gateNotification) return "held";
    const gate = v.parse(
      gateSchema,
      await boundedCallback(runtime.gateNotification(item, resolution, operationId)),
    );
    if (gate.outcome === "ignore") return ignore(gate.evidenceCode);
    if (gate.outcome !== "allow") return "held";
  }
  if (budget.remaining <= 0) return "held";
  if (lane === "action" && gated && resolution && runtime.gateNotification) {
    // The claim checks the same fence; a gate is not asked again for a source that moved on.
    if (!(await currentFence(db, config, globalToken, item))) return "held";
    const gate = v.parse(
      gateSchema,
      await boundedCallback(runtime.gateNotification(item, resolution, operationId)),
    );
    if (gate.outcome === "ignore") return ignore(gate.evidenceCode);
    if (gate.outcome !== "allow") return "held";
  }
  claimed ??= await claim(row.request_sha256).run();
  if (claimed.meta.changes === 0) return "held";
  budget.remaining--;
  if (adapter.kind === "webhook") {
    const result = await exchangeWebhook(adapter, transport, operationId, row.payload_json);
    const attempts = row.attempts + 1;
    const state = result === "accepted" ? "accepted" : attempts >= MAX_ATTEMPTS ? "dead" : "retry";
    const written = await db
      .prepare(`UPDATE routing_dispatch_outbox SET state=?,failure_code=?,lease_token=NULL,lease_until=0,updated_at=?,next_attempt_at=?
      WHERE operation_id=? AND lease_token=? AND state='sending'`)
      .bind(
        state,
        state === "accepted"
          ? "http_acceptance_only"
          : state === "dead"
            ? "retry_exhausted"
            : "webhook_not_accepted",
        Date.now(),
        state === "retry" ? now + webhookRetryDelay(attempts) : now,
        operationId,
        token,
      )
      .run();
    // A lost lease means recovery already moved the row; the job must not settle on
    // this attempt's result.
    return written.meta.changes > 0 ? state : "held";
  }
  // No configuration, authorization or data lookup is started after this claim.
  // Interruption or missing acknowledgement leaves the durable sending row uncertain.
  const receipt = await exchangeOffer(
    adapter,
    transport,
    operationId,
    row.request_sha256,
    row.payload_json,
    false,
    { generation: config.artifact.generation, expiresAt: attemptExpiresAt },
  );
  await saveReceipt(
    db,
    { ...row, attempts: row.attempts + 1, attempt_expires_at: attemptExpiresAt },
    receipt,
    now,
    token,
  );
  return receipt.result === "retryable_error"
    ? row.attempts + 1 >= MAX_ATTEMPTS
      ? "dead"
      : "retry"
    : receipt.result === "not_found"
      ? "uncertain"
      : receipt.result;
}

async function routeOne(
  env: RoutingDispatchEnvironment,
  db: D1DatabaseSession,
  config: DispatchConfiguration,
  token: string,
  item: RoutingDispatchSource,
  runtime: RoutingDispatchRuntime,
  budget: { remaining: number },
) {
  const now = runtime.now?.() ?? Date.now();
  const received = item.receivedAt === null ? 0 : Date.parse(item.receivedAt) || 0;
  const action = await routingOperationId(item.rawKey, "action");
  // The source's prior outcomes, read in one round trip (one transaction): each read
  // below is used only as the code after it decides.
  const [sentRows, priorRows, timedOutRows, frozenRows] = await db.batch<Record<string, unknown>>([
    // A notification that already left fumi is the source's one notification: it keeps
    // retrying with its own classification, no owner is offered the source after it,
    // and an owner lane that ended without handling it no longer holds it.
    db
      .prepare(`SELECT payload_json,state,source_sha256,extraction_updated_at,manifest_key
    FROM routing_dispatch_outbox WHERE operation_id=? AND attempts>0`)
      .bind(action),
    db
      .prepare(`SELECT state,lane FROM routing_dispatch_outbox WHERE raw_key=?
    AND (state IN ('handled','accepted')
      OR (lane='action' AND state IN ('sending','uncertain'))
      OR (lane!='action' AND state IN ('sending','uncertain')
        AND COALESCE(failure_code,'')!='reconciliation_exhausted'
        AND ?<MAX(created_at,?)+?))
    ORDER BY CASE WHEN state IN ('handled','accepted') THEN 0 ELSE 1 END LIMIT 1`)
      .bind(item.rawKey, now, received, OWNER_SETTLE_MS),
    ownerLaneUncertainTimedOut(db, item, now, received),
    // A failure notification that was sent at least once (ADR 0007) stays the source's
    // one notification: it keeps retrying its own frozen body and identity, even after a
    // later extraction completed or failed again.
    db
      .prepare(`SELECT source_sha256,extraction_updated_at FROM routing_dispatch_outbox
    WHERE operation_id=? AND manifest_key=? AND attempts>0 AND state IN ('retry','revoked')`)
      .bind(action, FAILED_MANIFEST),
  ]);
  if (!sentRows || !priorRows || !timedOutRows || !frozenRows)
    throw new Error("Routing outcomes unavailable");
  const sentAction = sentRows.results[0] as
    | Pick<
        Outbox,
        "payload_json" | "state" | "source_sha256" | "extraction_updated_at" | "manifest_key"
      >
    | undefined;
  const actionSent = !!sentAction;
  const sentClassification = sentAction
    ? (JSON.parse(sentAction.payload_json) as PluginOfferRequest).classification
    : undefined;
  const sentEvidence = sentClassification?.evidenceCode;
  const prior = priorRows.results[0] as { state: string; lane: string } | undefined;
  if (prior) {
    await job(
      db,
      item,
      config.artifact.revision,
      ["handled", "accepted"].includes(prior.state) ? "complete" : "held",
      "prior_routing_outcome",
      now,
      token,
      null,
      // A notification already sent keeps its outcome, whichever lane the read found
      // first; an owner's finished lane has none, and one still open no decision yet.
      actionSent || prior.lane === "action"
        ? "notify"
        : ["handled", "accepted"].includes(prior.state)
          ? null
          : "unknown",
      // An owner whose handled answer came after the attempt (a receipt or a lookup).
      prior.state === "handled" && prior.lane.startsWith("owner:") ? prior.lane : null,
      null,
      // A sent notification is spam only as the classifier's urgent spam answer (a spam
      // rule never notifies); an action lane not sent yet keeps the flag its decision
      // wrote; otherwise the default: an owner's decision, or none yet.
      actionSent ? sentEvidence === SPAM_EVIDENCE : prior.lane === "action" ? "keep" : undefined,
    );
    return;
  }
  const timedOutOwner = timedOutRows.results[0] as
    | {
        operation_id: string;
        raw_key: string;
        lane: string;
        target_id: string;
        state: string;
        attempts: number;
        failure_code: string | null;
      }
    | undefined;
  if (timedOutOwner && !actionSent) await markOwnerSettleTimeout(db, timedOutOwner, now);
  const frozen = frozenRows.results[0] as
    | { source_sha256: string; extraction_updated_at: number }
    | undefined;
  let send = item;
  // A MIME failure's fixed classification skips the rules and the classifier.
  let fixed: RoutingFallback | null = null;
  let decision: ShadowDecision | null = null;
  if (frozen) {
    send = {
      ...item,
      basis: "frozen",
      rawSha256: frozen.source_sha256,
      extractionUpdatedAt: frozen.extraction_updated_at,
      manifestKey: FAILED_MANIFEST,
    };
    fixed = FAILURE_RESOLUTION;
  } else if (item.basis === "failed") fixed = FAILURE_RESOLUTION;
  else {
    // Owners never read authDomain: it is added just before the rules decide, below.
    decision = config.router.evaluate(item.metadata, "live", routingReceivedAt(item.receivedAt));
    if (decision.status !== "shadow") {
      await job(db, item, config.artifact.revision, "held", "invalid_metadata", now, token);
      return;
    }
  }
  // An SMS is offered only to owners whose manifest reads `channel` (the router leaves
  // the rest out), and only when its line is known (ADR 0014).
  // A failed source has no metadata to match, but an owner offer that already left fumi
  // at ingress (ADR 0012) keeps retrying its frozen body before the failure is notified.
  // A timed-out uncertain/sent owner skips subsequent exclusive owners so we never
  // double-consume a single-use token, while still falling through to ordinary rules.
  const candidates =
    timedOutOwner || actionSent
      ? []
      : item.basis === "failed" && !frozen
        ? await ingressOwnerCandidates(db, item.rawKey)
        : fixed || (item.basis === "sms" && !item.envelope)
          ? []
          : (decision?.candidates ?? []);
  for (const candidate of candidates) {
    if (candidate.mode !== "exclusive") continue;
    // Only an enabled adoption has an owner.
    const owner = config.owners.find((entry) => entry.pluginId === candidate.pluginId);
    // An unprovisioned/revoked owner cannot receive data. No active in-flight attempt is
    // allowed to fall through while still inside its settle window.
    if (!owner) {
      // oxlint-disable-next-line no-await-in-loop -- Check durable ambiguity before skipping a revoked owner.
      const previous = await db
        .prepare(
          "SELECT state,attempts,created_at,failure_code FROM routing_dispatch_outbox WHERE raw_key=? AND lane=?",
        )
        .bind(item.rawKey, `owner:${candidate.pluginId}`)
        .first<{
          state: string;
          attempts: number;
          created_at: number;
          failure_code: string | null;
        }>();
      if (previous?.state === "handled") {
        // oxlint-disable-next-line no-await-in-loop -- Preserve the handled exclusive lane.
        await job(
          db,
          item,
          config.artifact.revision,
          "complete",
          "owner_revoked",
          now,
          token,
          null,
          undefined,
          `owner:${candidate.pluginId}`,
        );
        return;
      }
      if (previous && (previous.state === "sending" || previous.state === "uncertain")) {
        const previousTimedOut =
          (previous.state === "uncertain" &&
            previous.failure_code === "reconciliation_exhausted") ||
          (previous.attempts > 0 &&
            now >= Math.max(previous.created_at, received) + OWNER_SETTLE_MS);
        if (previousTimedOut) break;
        // oxlint-disable-next-line no-await-in-loop -- Preserve the exclusive lane on active ambiguous claims.
        await job(
          db,
          item,
          config.artifact.revision,
          "held",
          "owner_revoked",
          now,
          token,
          null,
          undefined,
          null,
        );
        return;
      }
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- Only the current exclusive owner may act before fallback.
    const state = await attempt(
      env,
      db,
      config,
      token,
      item,
      `owner:${candidate.pluginId}`,
      candidate.pluginId,
      owner.adapter,
      owner.offerFields,
      {
        pluginId: candidate.pluginId,
        manifestVersion: candidate.manifestVersion,
        manifestSha256: candidate.manifestSha256,
      },
      runtime,
      budget,
    );
    if (typeof state !== "string") {
      // oxlint-disable-next-line no-await-in-loop -- Fail closed if an unexpected owner result requests policy suppression.
      await job(
        db,
        item,
        config.artifact.revision,
        "ignored",
        state.evidenceCode,
        now,
        token,
        null,
        "leave",
      );
      return;
    }
    // Guaranteed no-effect terminal outcomes (`not_applicable`, `rejected`, `dead`) continue
    // to any subsequent exclusive owner and then fall through to ordinary routing.
    if (state === "not_applicable" || state === "rejected" || state === "dead") continue;
    // An owner whose binding still cannot be reached 15 minutes after receipt (or with no
    // receipt time) never received the source: record it dead once under the lease fence
    // (preventing repeated error logs and exposing it to explain_routing) and continue.
    if (
      state === "held" &&
      (item.receivedAt === null || now >= received + OWNER_SETTLE_MS) &&
      !ready(owner.adapter, transportFor(env, runtime))
    ) {
      // oxlint-disable-next-line no-await-in-loop -- Compute the deterministic operation ID before recording the lane dead.
      const operationId = await routingOperationId(item.rawKey, `owner:${candidate.pluginId}`);
      // oxlint-disable-next-line no-await-in-loop -- Persist the unavailable timeout under the source lease before advancing.
      const recorded = await recordOwnerDead(
        db,
        config,
        token,
        item,
        `owner:${candidate.pluginId}`,
        operationId,
        candidate.pluginId,
        owner.adapter,
        owner.offerFields,
        "owner_unavailable_timeout",
        now,
      );
      if (recorded === "dead") continue;
    }
    if (state !== "handled") {
      // oxlint-disable-next-line no-await-in-loop -- Read the lane this attempt just wrote.
      const laneRow = await db
        .prepare(
          "SELECT operation_id,raw_key,target_id,state,attempts,created_at,failure_code FROM routing_dispatch_outbox WHERE raw_key=? AND lane=?",
        )
        .bind(item.rawKey, `owner:${candidate.pluginId}`)
        .first<{
          operation_id: string;
          raw_key: string;
          target_id: string;
          state: string;
          attempts: number;
          created_at: number;
          failure_code: string | null;
        }>();
      const laneTimedOut =
        laneRow !== null &&
        ((laneRow.state === "uncertain" && laneRow.failure_code === "reconciliation_exhausted") ||
          (laneRow.attempts > 0 &&
            ["sending", "uncertain", "revoked"].includes(laneRow.state) &&
            now >= Math.max(laneRow.created_at, received) + OWNER_SETTLE_MS));
      if (laneTimedOut) {
        // oxlint-disable-next-line no-await-in-loop -- Mark the timed-out lane once before falling through.
        await markOwnerSettleTimeout(db, laneRow, now);
        break;
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- Persist the lane outcome before another scheduled attempt.
    await job(
      db,
      item,
      config.artifact.revision,
      state === "handled" ? "complete" : "waiting",
      state === "handled" ? null : state === "uncertain" ? "owner_uncertain" : "owner_pending",
      now,
      token,
      null,
      undefined,
      // An owner that handled the mail closes it (ADR 0017 item 7).
      state === "handled" ? `owner:${candidate.pluginId}` : null,
    );
    return;
  }
  // A removed matcher cannot bypass an old handled or active in-flight claim.
  const blocking = await db
    .prepare(`SELECT state,lane FROM routing_dispatch_outbox WHERE raw_key=? AND lane!='action'
    AND (state='handled'
      OR (state IN ('sending','uncertain')
        AND COALESCE(failure_code,'')!='reconciliation_exhausted'
        AND ?<MAX(created_at,?)+?)) LIMIT 1`)
    .bind(item.rawKey, now, received, OWNER_SETTLE_MS)
    .first<{ state: string; lane: string }>();
  if (blocking) {
    await job(
      db,
      item,
      config.artifact.revision,
      blocking.state === "handled" ? "complete" : "held",
      "prior_owner_claim",
      now,
      token,
      null,
      undefined,
      blocking.state === "handled" && blocking.lane.startsWith("owner:") ? blocking.lane : null,
    );
    return;
  }
  // Mail received before the configured cutoff is never notified, so a new
  // destination does not notify the backlog held while there was none. Owners and the
  // rules come first, so an ignore rule still decides such mail (ADR 0017 item 17); any
  // other decision, a rule's notify included, and a hold that only a notification or
  // a rule would wait out, is left for the sweep and never closed, with no classifier
  // call. A pending notification of such mail is revoked either way. An unknown
  // receipt time cannot be shown to be after the cutoff.
  const cutoff = config.artifact.notifyReceivedAfter;
  const beforeCutoff =
    cutoff !== undefined &&
    !(item.receivedAt !== null && Date.parse(item.receivedAt) >= Date.parse(cutoff));
  const revokeBeforeCutoff = async () => {
    await db
      .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code='received_before_cutoff',updated_at=?
      WHERE operation_id=? AND (state IN ('ready','retry')
        OR (state='revoked' AND failure_code='configuration_revoked'))`)
      .bind(now, await routingOperationId(item.rawKey, "action"))
      .run();
  };
  const leaveBeforeCutoff = async () => {
    await revokeBeforeCutoff();
    await job(
      db,
      item,
      config.artifact.revision,
      "ignored",
      "received_before_cutoff",
      now,
      token,
      null,
      "leave",
    );
  };
  const destination = config.artifact.destination;
  if (!destination) {
    // Owners remain independent of ordinary delivery. Without a destination,
    // unmatched mail is held before classification, gating, or notification IO.
    await job(
      db,
      item,
      config.artifact.revision,
      "held",
      "notification_not_configured",
      now,
      token,
    );
    return;
  }
  // A notification that already left fumi and still has a retry keeps its own decision:
  // rules, a classifier policy or an answer that changed since decide nothing about it.
  // Otherwise the retry would conflict with the frozen body, or never be claimed, and the
  // notification would be lost (ADR 0020 decision 3). The cutoff above still applies, and
  // so does the end of a policy ignore, which revoked the row.
  let sent: RoutingFallback | null = null;
  if (
    sentAction &&
    sentClassification &&
    !frozen &&
    !beforeCutoff &&
    sentAction.state === "retry"
  ) {
    sent = {
      outcome: "notify",
      category: sentClassification.category,
      urgent: sentClassification.urgent,
      evidenceCode: sentClassification.evidenceCode,
      ...(sentEvidence === SPAM_EVIDENCE ? { spam: true as const } : {}),
    };
    fixed = null;
    decision = null;
    // A webhook body carries nothing read from the extraction, so one written again since
    // changes nothing in it: like a failure notification, the retry then checks only the
    // original bytes.
    if (
      sentAction.source_sha256 === item.rawSha256 &&
      (sentAction.extraction_updated_at !== item.extractionUpdatedAt ||
        sentAction.manifest_key !== item.manifestKey)
    )
      send = {
        ...item,
        basis: "frozen",
        extractionUpdatedAt: sentAction.extraction_updated_at,
        manifestKey: sentAction.manifest_key,
      };
  }
  // A rule that names authDomain needs it (ADR 0017 item 9): read only now, after the
  // owners and the destination checks, so an unreadable original holds only the rules'
  // decision. An SMS has none.
  if (!fixed && decision && config.router.readsSignals && item.basis === "mime") {
    try {
      const signals = await routingSignals(env, item.rawKey, item.rawSha256, now);
      decision = config.router.evaluate(
        { ...item.metadata, authDomain: signals.authDomain, dmarc: signals.dmarc },
        "live",
        routingReceivedAt(item.receivedAt),
      );
    } catch (error) {
      if (!(error instanceof AuthDomainUnavailableError)) throw error;
      if (beforeCutoff) return leaveBeforeCutoff();
      await job(db, item, config.artifact.revision, "held", "auth_domain_unavailable", now, token);
      return;
    }
    if (decision.status !== "shadow") {
      if (beforeCutoff) return leaveBeforeCutoff();
      await job(db, item, config.artifact.revision, "held", "invalid_metadata", now, token);
      return;
    }
  }
  let resolution: RoutingFallback | null = fixed ?? sent;
  // Kept for the web client's list: with the job when the rule ends the routing, with
  // the notification's lane when it sends one. A decision the classifier resolves, and
  // a fixed failure notification, have no rule.
  let ruleId: string | null = null;
  if (!resolution && decision) {
    if (decision.fallback.outcome !== "unresolved") ruleId = decision.fallback.ruleId;
    resolution =
      decision.fallback.outcome === "notify"
        ? {
            outcome: "notify",
            category: decision.fallback.category ?? null,
            urgent: decision.fallback.urgent ?? false,
            evidenceCode: "static_rule",
          }
        : {
            // `unresolved` without a classifier has no decision.
            outcome:
              decision.fallback.outcome === "unresolved" ? "unknown" : decision.fallback.outcome,
            category: null,
            urgent: false,
            evidenceCode: "static_rule",
            ...(decision.fallback.spam === true ? { spam: true as const } : {}),
          };
    if (beforeCutoff && resolution.outcome !== "ignore") resolution = null;
    else if (decision.fallback.outcome === "unresolved" && runtime.resolveFallback)
      resolution = v.parse(
        fallbackSchema,
        await boundedCallback(runtime.resolveFallback(item, decision), 45_000),
      );
  }
  if (beforeCutoff && (!resolution || resolution.outcome !== "ignore")) return leaveBeforeCutoff();
  if (beforeCutoff) await revokeBeforeCutoff();
  if (!resolution) throw new Error("Routing decision unavailable");
  if (resolution.outcome !== "notify") {
    await job(
      db,
      item,
      config.artifact.revision,
      resolution.outcome === "unknown" ? "held" : "ignored",
      resolution.evidenceCode,
      now,
      token,
      ruleId,
      resolution.outcome,
      // An ignore rule closes the mail, and so does a classifier ignore a sender note
      // allowed or a spam answer the switch allowed; an ignore fallback closes nothing
      // (ADR 0017 items 7 and 12, ADR 0021 decision 5).
      resolution.outcome !== "ignore"
        ? null
        : ruleId !== null && resolution.evidenceCode === "static_rule"
          ? `rule:${ruleId}`
          : (resolution.senderNote !== undefined &&
                resolution.evidenceCode.startsWith(NOTE_IGNORE_PREFIX)) ||
              (resolution.spam === true && resolution.evidenceCode === SPAM_EVIDENCE)
            ? "model"
            : null,
      resolution.senderNote !== undefined
        ? `sender note ${resolution.senderNote}`
        : resolution.spam === true && resolution.evidenceCode === SPAM_EVIDENCE
          ? "spam"
          : null,
      resolution.outcome === "unknown" ? null : resolution.spam === true,
    );
    return;
  }
  // The same message may have reached fumi at another address too (docs/copy-grouping.md).
  // It is notified once: not after an owner handled a copy or a copy notified, and while a
  // copy's offer has no answer this mail waits for it, at most 15 minutes after receipt.
  const copy = hasCopies(send)
    ? await routedCopy(env, item, now < received + OWNER_SETTLE_MS, now)
    : null;
  if (copy?.status === "open") {
    await job(
      db,
      item,
      config.artifact.revision,
      "waiting",
      "copy_pending",
      now,
      token,
      null,
      "notify",
      null,
      null,
      resolution.spam === true,
    );
    return;
  }
  if (copy) {
    const handled = copy.status === "handled";
    const evidence = handled ? COPY_HANDLED_EVIDENCE : COPY_NOTIFIED_EVIDENCE;
    await db
      .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code=?,updated_at=?
      WHERE operation_id=? AND state IN ('ready','retry','revoked')`)
      .bind(evidence, now, action)
      .run();
    await job(
      db,
      item,
      config.artifact.revision,
      "ignored",
      evidence,
      now,
      token,
      null,
      // The owner that handled the copy closes this mail too, as the message it took needs
      // nothing more; a notified message is still owed.
      handled ? "ignore" : "leave",
      handled ? copy.lane : null,
      null,
      resolution.spam === true,
    );
    return;
  }
  // A pre-deploy `owner_failed` notification still retrying was written with empty
  // `grant_fields_json` and bypassed the notification gate; keep retrying it unchanged.
  const legacyOwnerFailure = sent !== null && sentEvidence === "owner_failed";
  const state = await attempt(
    env,
    db,
    config,
    token,
    send,
    "action",
    destination.id,
    destination.adapter,
    // A notification carries no input.
    [],
    {
      classification: {
        outcome: "review",
        category: resolution.category,
        urgent: resolution.urgent,
        evidenceCode: resolution.evidenceCode,
      },
    },
    runtime,
    budget,
    resolution,
    fixed !== FAILURE_RESOLUTION && !legacyOwnerFailure && send.basis !== "frozen",
    ruleId,
  );
  if (typeof state !== "string") {
    // The notification gate decided, not the rule: nothing closes the mail.
    await job(
      db,
      item,
      config.artifact.revision,
      "ignored",
      state.evidenceCode,
      now,
      token,
      null,
      "leave",
      null,
      null,
      resolution.spam === true,
    );
    return;
  }
  await job(
    db,
    item,
    config.artifact.revision,
    ["handled", "accepted"].includes(state)
      ? "complete"
      : ["dead", "rejected"].includes(state)
        ? "dead"
        : "waiting",
    ["handled", "accepted"].includes(state) ? null : "notification_pending",
    now,
    token,
    null,
    "notify",
    null,
    null,
    // Urgent spam is notified, flagged (ADR 0021 decision 5).
    resolution.spam === true,
  );
}

/** Scheduler mount: absent/disabled private configuration never starts external IO. */
export async function repairRoutingDispatch(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime = {},
  rawKey?: string,
  scheduled = false,
) {
  runtime = snapshotRuntime(env, runtime);
  const sweep = scheduled && rawKey === undefined;
  // Codes and links leave D1 after 15 minutes even while dispatch is off or its
  // configuration is refused (ADR 0014 decision 9).
  // Best effort, on every call while dispatch is off (one UPDATE on the state index): a
  // failure here is not a dispatch failure, and the next pass tries again.
  const expire = async () => {
    try {
      await expireSignInRows(
        env.MAIL_CATALOG.withSession("first-primary"),
        runtime.now?.() ?? Date.now(),
      );
    } catch {
      /* Retried by the next scheduled pass. */
    }
  };
  let config: DispatchConfiguration | null;
  try {
    config = await loadDispatchConfiguration(env);
  } catch {
    await expire();
    return { status: "invalid_config", processed: 0 };
  }
  if (!config) {
    await expire();
    return { status: "disabled", processed: 0 };
  }
  await bindDestinationIdentity(config, transportFor(env, runtime));
  const db = env.MAIL_CATALOG.withSession("first-primary");
  // Sources that arrive while dispatch is paused, draining, stale or disabled get no job
  // row, from the Workflow hook or from Cron; the first scheduled run after it becomes
  // active again looks for them across the whole catalog. Without a configuration object
  // the stage touches D1 only to expire sign-in offers.
  const inactive = async <T>(result: T) => {
    await requestFullScan(db, "routing_dispatch");
    return result;
  };
  const state = await observe(db, config);
  if (!config.artifact.enabled) {
    await expire();
    return inactive({ status: "disabled", processed: 0 });
  }
  await reconcileRoutingDispatch(env, runtime, rawKey);
  const active = state === "draining" ? await observe(db, config) : state;
  if (active !== "active") return inactive({ status: active, processed: 0 });
  const now = runtime.now?.() ?? Date.now();
  let processed = 0;
  const budget = { remaining: PASS_LIMIT };
  const fingerprint = String(config.artifact.revision);
  const window = sweep ? await openScan(db, "routing_dispatch", fingerprint, now) : FULL_SCAN;
  type Row = { raw_key: string; raw_sha256: string; updated_at: number };
  type DueRow = Row & { due_at: number; retry_due: number };
  /** Failed sources without a current job and (with `due`) their due retries. Failed
   * jobs are few: the selection reads only `failed` rows of the processing_jobs state
   * index. */
  const failedRows = async (due: boolean) =>
    (
      await db
        .prepare(`SELECT s.raw_key,s.raw_sha256,-p.updated_at AS updated_at,COALESCE(j.next_attempt_at,0) AS due_at,${RETRY_DUE_SQL} AS retry_due FROM processing_jobs p
      CROSS JOIN archive_sources s ON s.raw_key=p.raw_key LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key
      WHERE ${FAILED_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_FAILED_JOB_SQL}${due ? " OR (j.state IN ('waiting','held') AND j.next_attempt_at<=?)" : ""})
      ORDER BY retry_due DESC,COALESCE(j.next_attempt_at,0),s.raw_key LIMIT ?`)
        .bind(now, Date.now(), config.artifact.revision, ...(due ? [now] : []), PASS_LIMIT)
        .all<DueRow>()
    ).results;
  /** SMS without a current job, or whose owners declined or failed at ingest and are due
   * for ordinary routing: those of the last day (the `received_at` index), or all of them.
   * SMS rows are few. No Workflow hook names an SMS, so only Cron routes them. */
  const smsRows = async (scope: "recent" | "all") =>
    (
      await db
        .prepare(`SELECT m.raw_key,m.raw_sha256,0 AS updated_at,COALESCE(j.next_attempt_at,0) AS due_at FROM sms_messages m
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=m.raw_key
      WHERE ${scope === "recent" ? "m.received_at>=?" : "1"}
      AND COALESCE(j.lease_until,0)<=? AND (${STALE_SMS_JOB_SQL}
      OR (j.state='waiting' AND j.failure_code IN ('owner_declined','owner_failed') AND j.next_attempt_at<=?))
      ORDER BY COALESCE(j.next_attempt_at,0),m.raw_key LIMIT ?`)
        .bind(
          ...(scope === "recent" ? [new Date(now - SMS_RECENT_MS).toISOString()] : []),
          Date.now(),
          config.artifact.revision,
          now,
          PASS_LIMIT,
        )
        .all<Row & { due_at: number }>()
    ).results;
  /** Due retries of SMS jobs, read from the job side like mail's. */
  const dueSmsRows = async () =>
    (
      await db
        .prepare(`SELECT m.raw_key,m.raw_sha256,0 AS updated_at,j.next_attempt_at AS due_at,${RETRY_DUE_SQL} AS retry_due FROM routing_dispatch_jobs j
      CROSS JOIN sms_messages m ON m.raw_key=j.raw_key
      WHERE j.state IN ('waiting','held') AND j.next_attempt_at<=? AND j.lease_until<=?
      ORDER BY retry_due DESC,j.next_attempt_at,m.raw_key LIMIT ?`)
        .bind(now, now, Date.now(), PASS_LIMIT)
        .all<DueRow>()
    ).results;
  let rows: Row[];
  let uncovered = 0;
  if (rawKey !== undefined) {
    // The Workflow hook names one source: read it by key. A `? IS NULL OR e.raw_key=?`
    // filter cannot use the key and read every extraction for each hook call.
    rows = (
      await db
        .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
      WHERE e.raw_key=? AND ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_JOB_SQL} OR j.state IN ('waiting','held','ignored'))
      LIMIT ?`)
        .bind(rawKey, Date.now(), config.artifact.revision, PASS_LIMIT)
        .all<Row>()
    ).results;
    // The same hook runs after a MIME failure (ADR 0007).
    if (!rows.length)
      rows = (
        await db
          .prepare(`SELECT s.raw_key,s.raw_sha256,-p.updated_at AS updated_at FROM processing_jobs p
      JOIN archive_sources s ON s.raw_key=p.raw_key LEFT JOIN routing_dispatch_jobs j ON j.raw_key=s.raw_key
      WHERE p.raw_key=? AND ${FAILED_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_FAILED_JOB_SQL} OR j.state IN ('waiting','held','ignored'))
      LIMIT ?`)
          .bind(rawKey, Date.now(), config.artifact.revision, PASS_LIMIT)
          .all<Row>()
      ).results;
  } else if (!sweep) {
    rows = (
      await db
        .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
      WHERE ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=?
      AND (${STALE_JOB_SQL} OR (j.state IN ('waiting','held') AND j.next_attempt_at<=?))
      ORDER BY COALESCE(j.next_attempt_at,0),e.raw_key LIMIT ?`)
        .bind(Date.now(), config.artifact.revision, now, PASS_LIMIT)
        .all<Row>()
    ).results;
    if (rows.length < PASS_LIMIT)
      rows.push(...(await failedRows(true)).slice(0, PASS_LIMIT - rows.length));
    for (const more of [() => smsRows("all"), dueSmsRows]) {
      if (rows.length >= PASS_LIMIT) break;
      const chosen = new Set(rows.map((row) => row.raw_key));
      // oxlint-disable-next-line no-await-in-loop -- Only while slots are left.
      for (const row of await more())
        if (rows.length < PASS_LIMIT && !chosen.has(row.raw_key)) rows.push(row);
    }
  } else {
    // The MIME Workflow dispatches each new source itself. A full pass (scan-schedule.ts)
    // looks for sources without a current job; due retries come from the indexed query
    // below, so they cannot keep a full pass from ever coming back below its limit.
    // Failed sources are few and are found through the processing_jobs state index on
    // every pass, so a long full pass cannot keep a failure waiting for its notification.
    // SMS have no Workflow hook: each pass finds the last day's new SMS, so one waits
    // for at most one scheduled run, and a full pass finds any older one without a
    // current job. They share the pass's slots with failures, ahead of mail.
    const sms = await smsRows(window.full ? "all" : "recent");
    const failed = [...(await failedRows(false)), ...sms];
    const full = window.full
      ? (
          await db
            .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at,${RETRY_DUE_SQL} AS retry_due FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN routing_dispatch_jobs j ON j.raw_key=e.raw_key
      WHERE ${DISPATCH_SOURCE_SQL} AND COALESCE(j.lease_until,0)<=? AND (${STALE_JOB_SQL})
      ORDER BY retry_due DESC,COALESCE(j.next_attempt_at,0),e.raw_key LIMIT ?`)
            .bind(now, Date.now(), config.artifact.revision, PASS_LIMIT)
            .all<Row>()
        ).results
      : [];
    const picked = new Set([...failed, ...full].map((row) => row.raw_key));
    const due = (
      await db
        .prepare(`SELECT e.raw_key,e.raw_sha256,e.updated_at,j.next_attempt_at AS due_at,${RETRY_DUE_SQL} AS retry_due FROM routing_dispatch_jobs j CROSS JOIN mail_extractions e ON e.raw_key=j.raw_key
      CROSS JOIN archive_sources s ON s.raw_key=e.raw_key
      WHERE j.state IN ('waiting','held') AND j.next_attempt_at<=? AND j.lease_until<=? AND ${DISPATCH_SOURCE_SQL}
      ${window.full ? `AND NOT (${STALE_JOB_SQL})` : ""}
      ORDER BY retry_due DESC,j.next_attempt_at,e.raw_key LIMIT ?`)
        // A full pass already reads the stale jobs (an older revision's held jobs are both
        // stale and due): leaving them out here keeps them from filling the retries.
        .bind(now, now, Date.now(), ...(window.full ? [config.artifact.revision] : []), PASS_LIMIT)
        .all<DueRow>()
    ).results;
    // Due failures and due SMS share the retries with due extractions: first a mail whose
    // notification has a retry due, then the oldest.
    const retries = [...due, ...(await failedRows(true)), ...(await dueSmsRows())]
      .filter((row) => !picked.has(row.raw_key))
      .sort(
        (a, b) =>
          b.retry_due - a.retry_due || a.due_at - b.due_at || (a.raw_key < b.raw_key ? -1 : 1),
      );
    // On a full pass one slot stays with the first due retry, so a backlog of sources
    // without a current job (after an outage, or a new revision that re-routes many held
    // jobs) cannot hold a live mail's retry for hours, and held retries take at most the
    // slots the full pass leaves plus that one. Between full passes failures and new SMS
    // still come first.
    const cap = window.full && retries.length ? PASS_LIMIT - 1 : PASS_LIMIT;
    // A full-pass source left out for a failure or a retry keeps the scan open for the
    // next pass. So does a full pass whose SMS filled the limit: older SMS may be behind
    // them.
    uncovered =
      failed.length + full.length > cap || (window.full && sms.length >= PASS_LIMIT)
        ? PASS_LIMIT
        : full.length;
    rows = [...failed, ...full].slice(0, cap);
    const chosen = new Set(rows.map((row) => row.raw_key));
    for (const row of retries) {
      if (rows.length >= PASS_LIMIT) break;
      if (chosen.has(row.raw_key)) continue;
      chosen.add(row.raw_key);
      rows.push(row);
    }
  }
  for (const row of rows) {
    // oxlint-disable-next-line no-await-in-loop -- Per-source leases and a three-source batch bound scheduled work.
    const item = await source(db, row.raw_key);
    if (!item) {
      // oxlint-disable-next-line no-await-in-loop -- Persist fixed failures so malformed metadata cannot starve later sources.
      await db
        .prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,failure_code,outcome,next_attempt_at,updated_at)
          VALUES(?,?,?,?,'held','invalid_source','unknown',?,?) ON CONFLICT(raw_key) DO UPDATE SET
          source_sha256=excluded.source_sha256,extraction_updated_at=excluded.extraction_updated_at,
          revision=excluded.revision,state='held',failure_code='invalid_source',rule_id=NULL,outcome='unknown',
          spam=NULL,next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at
          WHERE routing_dispatch_jobs.lease_until<=?`)
        .bind(
          row.raw_key,
          row.raw_sha256,
          row.updated_at,
          config.artifact.revision,
          now + 60_000,
          now,
          Date.now(),
        )
        .run();
      continue;
    }
    const token = crypto.randomUUID();
    // The job row and the compare-and-set lease in one round trip, before any
    // asynchronous classification or adapter work.
    // oxlint-disable-next-line no-await-in-loop -- Per-source leases allow urgent owners to avoid unrelated classifier work.
    const [, lease] = await db.batch([
      db
        .prepare(`INSERT OR IGNORE INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,updated_at)
        VALUES(?,?,?,?,'waiting',?)`)
        .bind(item.rawKey, item.rawSha256, item.extractionUpdatedAt, config.artifact.revision, now),
      db
        .prepare(
          `UPDATE routing_dispatch_jobs SET lease_token=?,lease_until=? WHERE raw_key=? AND lease_until<=?`,
        )
        .bind(token, Date.now() + LEASE, item.rawKey, Date.now()),
    ]);
    if ((lease?.meta.changes ?? 0) === 0) continue;
    processed++;
    try {
      // oxlint-disable-next-line no-await-in-loop -- Complete each lane's durable decision before advancing.
      await routeOne(env, db, config, token, item, runtime, budget);
    } catch {
      // oxlint-disable-next-line no-await-in-loop -- Poison metadata cannot starve later sources.
      await job(db, item, config.artifact.revision, "held", "processing_unavailable", now, token);
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- Release only the exact acquired source lease.
      await db
        .prepare(
          "UPDATE routing_dispatch_jobs SET lease_token=NULL,lease_until=0 WHERE raw_key=? AND lease_token=?",
        )
        .bind(item.rawKey, token)
        .run();
    }
  }
  // Each selected source now has a job row; a full pass that found fewer than PASS_LIMIT
  // left no source without a current job.
  if (sweep && window.full && uncovered < PASS_LIMIT)
    await closeScan(db, "routing_dispatch", fingerprint, window, now);
  return { status: "complete", processed };
}

/** The longest a hook waits in place for one retry to come due: an owner's quick
 * retries, not a webhook's minutes. */
const RETRY_WAIT_LIMIT = 4000;

/** Immediate MIME-completion hook. An offer that got a guaranteed no-effect answer is
 * retried in place while it comes due within four seconds (an owner's 1, 2 and 4 second
 * retries), independently of the five-minute repair
 * cadence; status reconciliation still precedes uncertain work. While another pass, such
 * as the offer at ingress, holds the source's lease, it waits up to four
 * seconds and looks again. */
export async function dispatchRoutingSource(
  env: RoutingDispatchEnvironment,
  rawKey: string,
  runtime: RoutingDispatchRuntime = {},
) {
  let result = await repairRoutingDispatch(env, runtime, rawKey);
  for (let retries = 0; retries < MAX_ATTEMPTS - 1; retries++) {
    if (result.status !== "complete") break;
    const db = env.MAIL_CATALOG.withSession("first-primary");
    let wait: number | null;
    if (result.processed === 0) {
      // This pass routed nothing. Only a source held by a short lease, such as the
      // offer at ingress, is worth waiting for; a Cron classification's lease
      // is not, and neither is a retry row no current pass picks up.
      // oxlint-disable-next-line no-await-in-loop -- Only when this pass routed nothing.
      const lease = await db
        .prepare("SELECT lease_until FROM routing_dispatch_jobs WHERE raw_key=? AND lease_until>?")
        .bind(rawKey, Date.now())
        .first<{ lease_until: number }>();
      const left = lease ? lease.lease_until - Date.now() : null;
      wait = left !== null && left <= INGRESS_LEASE ? Math.min(left, RETRY_WAIT_LIMIT) : null;
    } else {
      // oxlint-disable-next-line no-await-in-loop -- At most four brief waits after guaranteed no-effect answers.
      const due = await dueRetry(db, rawKey);
      wait = due === null ? null : due - (runtime.now?.() ?? Date.now());
    }
    if (wait === null || wait > RETRY_WAIT_LIMIT) break;
    // oxlint-disable-next-line no-await-in-loop -- Each wait is at most four seconds, with no detached work.
    await (runtime.sleep ?? sleep)(Math.max(0, wait));
    // oxlint-disable-next-line no-await-in-loop -- Retry the same durable operation/body, never blind replay of uncertainty.
    result = await repairRoutingDispatch(env, runtime, rawKey);
  }
  return result;
}
