// One offer of a source, to an owner or to the notification destination: whether it may still
// be sent, the row that carries it, the claim that lets one worker send it, and its answer.
import * as v from "valibot";
import {
  canonicalOfferJson,
  dispatchDigest,
  exchangeOffer,
  exchangeWebhook,
} from "./plugin-offer.ts";
import { copyRoutedSql } from "./routing-copies.ts";
import { GrantUnavailableError, projectedInput } from "./routing-dispatch-input.ts";
import {
  ATTEMPTED_WEBHOOK,
  MAX_ATTEMPTS,
  OWNER_SETTLE_MS,
  SCRUBBED_PAYLOAD_SQL,
  SIGN_IN_KEEP_MS,
  SIGN_IN_ROW_SQL,
  expireSignInRows,
  grantsSignIn,
  logPluginError,
  outboxRow,
  routingOperationId,
  saveReceipt,
} from "./routing-dispatch-outbox.ts";
import { INGRESS_MANIFEST, hasCopies, sourceFence } from "./routing-dispatch-source.ts";
import {
  boundedCallback,
  credentialIdentity,
  ready,
  reasonPattern,
  transportFor,
} from "./routing-dispatch-transport.ts";
import { CLASSIFICATION_FAILED_EVIDENCE } from "./routing-outcome.ts";
import type { OfferAdapter, OfferTransport } from "./plugin-offer.ts";
import type { DispatchConfiguration, OfferField } from "./routing-dispatch-config.ts";
import type { Outbox } from "./routing-dispatch-outbox.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
  RoutingFallback,
} from "./routing-dispatch-transport.ts";
import type { ShadowCandidate } from "./routing.ts";

/** One source's turn in a pass, under the lease of its job row. */
export interface RoutingTurn {
  env: RoutingDispatchEnvironment;
  db: D1DatabaseSession;
  config: DispatchConfiguration;
  /** The lease of the source's job row. */
  token: string;
  runtime: RoutingDispatchRuntime;
  /** The sends the pass has left. */
  budget: { remaining: number };
}

export interface RoutingOffer {
  item: RoutingDispatchSource;
  /** `action` for the notification, or `owner:<pluginId>`. */
  lane: string;
  targetId: string;
  adapter: OfferAdapter;
  /** The fields its receiver was granted. */
  fields: OfferField[];
  payloadExtra: Record<string, unknown>;
  /** What was decided about the source. A notification without it is held. */
  resolution?: RoutingFallback;
  /** False for a notification sent without the notification gate (ADR 0007). */
  gated?: boolean;
  /** The static rule that decided this notification; kept with the payload it built. */
  ruleId?: string | null;
  /** The lane's row, when the caller read it (null for none) under the turn's lease. */
  known?: Outbox | null;
}

/** The offer of a source to an exclusive owner that it matched. */
export function ownerOffer(
  item: RoutingDispatchSource,
  candidate: ShadowCandidate,
  owner: DispatchConfiguration["owners"][number],
): RoutingOffer {
  const { pluginId, manifestVersion, manifestSha256 } = candidate;
  return {
    item,
    lane: `owner:${pluginId}`,
    targetId: pluginId,
    adapter: owner.adapter,
    fields: owner.offerFields,
    payloadExtra: { pluginId, manifestVersion, manifestSha256 },
  };
}

/** What one attempt to send a built offer needs beside it. */
interface Attempt {
  operationId: string;
  transport: OfferTransport;
  /** The credentials the offer is sent with. */
  fingerprint: string | null;
  /** The lease of the outbox row while it is being sent. */
  token: string;
  now: number;
}

export type LaneState = Outbox["state"] | "held";
export type AttemptResult = LaneState | { state: "ignored"; evidenceCode: string };

/** The failure code of an owner lane declined without an offer: the owner is granted
 * `signIn` and the source has no fresh code or link, nor a subject that names a code. */
const NO_SIGN_IN = "no_sign_in";
/** The failure code of an owner lane that ended without a send because a granted field
 * could not be built for its source. */
const INPUT_UNAVAILABLE_CODE = "input_unavailable";
const INPUT_UNAVAILABLE = Symbol("input unavailable");

const gateSchema = v.strictObject({
  outcome: v.picklist(["allow", "ignore", "hold"]),
  evidenceCode: v.pipe(v.string(), v.regex(reasonPattern)),
});

function webhookRetryDelay(attempts: number) {
  return Math.min(3_600_000, 60_000 * 4 ** Math.max(0, attempts - 1));
}

/** When the source was received (epoch milliseconds), or 0 when that is unknown. */
export const receivedTime = (item: RoutingDispatchSource) =>
  item.receivedAt === null ? 0 : Date.parse(item.receivedAt) || 0;

/** The condition that this turn still holds its source, in the configuration and as the
 * source it read. */
function turnFence(turn: RoutingTurn, item: RoutingDispatchSource) {
  const fence = sourceFence(item);
  return {
    sql: `EXISTS(SELECT 1 FROM routing_dispatch_control c JOIN routing_dispatch_jobs j ON j.raw_key=?
      WHERE ${fence.sql} AND c.id=1 AND c.accepting=1 AND c.paused=0 AND j.lease_token=? AND c.configuration_sha256=? AND j.lease_until>?)`,
    binds: () => [
      item.rawKey,
      ...fence.binds,
      turn.token,
      turn.config.configurationSha256,
      Date.now(),
    ],
  };
}

/** Whether {@link turnFence} holds and the rule set is the newest. A stored rule set is
 * never changed, so it is still current while no newer one exists (ADR 0020). */
async function turnCurrent(turn: RoutingTurn, item: RoutingDispatchSource) {
  const fence = turnFence(turn, item);
  return !!(await turn.db
    .prepare(`SELECT 1 WHERE ${fence.sql} AND (SELECT max(id) FROM routing_rule_sets)=?`)
    .bind(...fence.binds(), turn.config.stored.id)
    .first());
}

/** Records an unattempted owner lane as `dead` with a fixed failure code
 * (`input_unavailable` or `owner_unavailable_timeout`) and no payload under the current
 * lease fence, logging a structured error once when the transition commits. `held` when a
 * concurrent worker wrote the lane first or this pass no longer holds the source. */
export async function recordOwnerDead(
  turn: RoutingTurn,
  offer: RoutingOffer,
  operationId: string,
  failureCode: string,
  now: number,
): Promise<"dead" | "held"> {
  const { db, config } = turn;
  const { item, lane, targetId } = offer;
  // Written only under this pass's source lease, configuration and source, as a claim is:
  // a worker whose lease expired or whose configuration was replaced writes nothing. One
  // batch, one round trip.
  const fence = turnFence(turn, item);
  const [updated, inserted, recordedRows] = await db.batch<{
    state: string;
    failure_code: string | null;
  }>([
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state='dead',failure_code=?,
    payload_json=${SCRUBBED_PAYLOAD_SQL},updated_at=?
    WHERE operation_id=? AND attempts=0 AND state IN ('ready','revoked')
    AND ${fence.sql}`)
      .bind(failureCode, now, operationId, ...fence.binds()),
    db
      .prepare(`INSERT OR IGNORE INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
    extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,request_sha256,grant_fields_json,
    state,failure_code,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,?,?,NULL,'{}','',?,'dead',?,?,?
    WHERE ${fence.sql}`)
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
        JSON.stringify(offer.adapter),
        JSON.stringify(offer.fields),
        failureCode,
        now,
        now,
        ...fence.binds(),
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

/** The offer as its row was built. An owner offer built at ingress (ADR 0012) that has left
 * fumi keeps its frozen body and identity: a later pass retries it against the same original
 * bytes, not against the extraction that completed since. */
function asFirstSent(offer: RoutingOffer, row: Outbox | null): RoutingOffer {
  const { item } = offer;
  if (
    !row ||
    offer.lane === "action" ||
    row.manifest_key !== INGRESS_MANIFEST ||
    row.attempts === 0 ||
    row.source_sha256 !== item.rawSha256 ||
    item.basis === "ingress"
  )
    return offer;
  return {
    ...offer,
    item: {
      ...item,
      basis: "ingress",
      extractionUpdatedAt: row.extraction_updated_at,
      manifestKey: INGRESS_MANIFEST,
    },
  };
}

const sourceChanged = (row: Outbox, { item }: RoutingOffer) =>
  row.source_sha256 !== item.rawSha256 ||
  row.extraction_updated_at !== item.extractionUpdatedAt ||
  row.manifest_key !== item.manifestKey;
const grantChanged = (row: Outbox, { fields }: RoutingOffer) =>
  JSON.stringify(fields) !== row.grant_fields_json;
function classificationChanged(row: Outbox, { lane, resolution }: RoutingOffer) {
  if (lane !== "action" || !resolution) return false;
  const frozen = JSON.parse(row.payload_json) as {
    classification?: { category: string | null; urgent: boolean; evidenceCode: string };
  };
  const failed = (code: string) => code === CLASSIFICATION_FAILED_EVIDENCE;
  return (
    !frozen.classification ||
    frozen.classification.category !== resolution.category ||
    frozen.classification.urgent !== resolution.urgent ||
    // Only a failure that never left fumi gives way to an answer.
    (row.attempts === 0 &&
      failed(frozen.classification.evidenceCode) !== failed(resolution.evidenceCode))
  );
}

/** Deletes a row that no attempt has claimed, so that it is built again. False when a row is
 * still there: it was claimed or inserted by a concurrent worker whose decision was never
 * checked here; the next pass reads it from the start. */
async function discardUnsent(db: D1DatabaseSession, operationId: string): Promise<boolean> {
  await db
    .prepare(
      "DELETE FROM routing_dispatch_outbox WHERE operation_id=? AND attempts=0 AND state IN ('ready','revoked')",
    )
    .bind(operationId)
    .run();
  // Not one batch with the delete: a row another worker inserts between the two is
  // held (a test pins this). A row with the same bytes inserted later is sent,
  // as before batching.
  return !(await outboxRow(db, operationId).first<Outbox>());
}

/** Ends a row that is too old to be sent again, or null when it is not.
 *
 * Codes and links are kept briefly: a row granted `signIn` that is not finished 15
 * minutes after it was created is never sent again (ADR 0014 decision 9). An owner still
 * in `retry` 15 minutes after receipt ends too, so that it is not offered the source after
 * the next owner. */
async function endOverdue(
  db: D1DatabaseSession,
  offer: RoutingOffer,
  row: Outbox,
  now: number,
): Promise<"dead" | "held" | null> {
  if (grantsSignIn(row) && now >= row.created_at + SIGN_IN_KEEP_MS) {
    await expireSignInRows(db, now, row.operation_id);
    return "dead";
  }
  if (
    offer.lane === "action" ||
    row.state !== "retry" ||
    row.attempts === 0 ||
    now < Math.max(row.created_at, receivedTime(offer.item)) + OWNER_SETTLE_MS
  )
    return null;
  const expired = await db
    .prepare(`UPDATE routing_dispatch_outbox SET state='dead',failure_code='owner_settle_timeout',
        next_attempt_at=?,updated_at=? WHERE operation_id=? AND state='retry'`)
    .bind(now, now, row.operation_id)
    .run();
  // A concurrent worker settled or claimed the lane first: the next pass reads it.
  if (expired.meta.changes === 0) return "held";
  logPluginError({
    rawKey: offer.item.rawKey,
    pluginId: row.target_id,
    failureCode: "owner_settle_timeout",
    state: "dead",
    attempts: row.attempts,
  });
  return "dead";
}

/** The granted fields of an offer, null when an owner granted `signIn` must not be offered
 * the source, or `INPUT_UNAVAILABLE`.
 *
 * An owner granted a text this source cannot supply, such as a text part over 16 KiB,
 * is never offered it: the lane ends `dead` (`input_unavailable`) without a send, logs
 * a structured error, and falls through to any next owner and ordinary rules instead of
 * being held and retried for good. The ingress pass checks its fields first and leaves
 * such an owner to this pass. */
async function offerInput(env: RoutingDispatchEnvironment, { item, fields }: RoutingOffer) {
  try {
    return await projectedInput(env, item, fields);
  } catch (error) {
    if (!(error instanceof GrantUnavailableError)) throw error;
    if (item.basis !== "mime" && item.basis !== "sms") throw error;
    return INPUT_UNAVAILABLE;
  }
}

/** Records that an owner granted `signIn` is not offered this source, with no payload, so
 * that later passes (the Workflow after an ingress offer included) keep it even when a DKIM
 * lookup or a decoded part would now differ, and no lower owner offered meanwhile is followed
 * by this one. */
async function recordDecline(
  { db, config }: RoutingTurn,
  offer: RoutingOffer,
  operationId: string,
  now: number,
): Promise<"not_applicable" | "held"> {
  const { item } = offer;
  const [, declinedRows] = await db.batch<{ failure_code: string | null }>([
    db
      .prepare(`INSERT OR IGNORE INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
      extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,request_sha256,grant_fields_json,
      state,failure_code,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,'{}','',?,'not_applicable',?,?,?)`)
      .bind(
        operationId,
        item.rawKey,
        offer.lane,
        config.artifact.revision,
        config.artifact.generation,
        item.rawSha256,
        item.extractionUpdatedAt,
        item.manifestKey,
        offer.targetId,
        JSON.stringify(offer.adapter),
        JSON.stringify(offer.fields),
        NO_SIGN_IN,
        now,
        now,
      ),
    db
      .prepare("SELECT failure_code FROM routing_dispatch_outbox WHERE operation_id=?")
      .bind(operationId),
  ]);
  // A concurrent worker inserted an offer first: the next pass reads it.
  return declinedRows?.results[0]?.failure_code === NO_SIGN_IN ? "not_applicable" : "held";
}

/** Whether a row built with other credentials may be sent with the current ones: only when a
 * new destination generation revoked it and its last answer guaranteed that it had no
 * effect. */
function credentialsReplaceable(row: Outbox, generation: number) {
  const noEffect = row.receipt_json
    ? (JSON.parse(row.receipt_json) as { result?: string }).result
    : null;
  return (
    row.state === "revoked" &&
    row.generation < generation &&
    (noEffect === "retryable_error" || noEffect === "not_found")
  );
}

/** The statement that claims a row for this attempt, and when the attempt expires.
 *
 * The claim binds the exact bytes sent. A worker whose source lease
 * expired may still rebuild a never-attempted row: the bytes sent must be the
 * bytes whose hash D1 keeps for receipts and reconciliation, and the source and
 * grant identity a retry compares must be the ones checked before. A stored rule set is
 * never changed, so it is still current while no newer one exists (ADR 0020). A
 * notification is not sent once an owner is known to have handled the source: its late
 * answer can be reconciled while the classifier or the gate runs. Nor is it sent when a
 * copy of the same message settled it or is being sent, so of two copies routed at the
 * same time only one notifies. */
function claimStatement(
  turn: RoutingTurn,
  offer: RoutingOffer,
  attempt: Attempt,
  requestSha256: string,
) {
  const { config } = turn;
  const { item, adapter } = offer;
  const { now } = attempt;
  const copyRouted =
    offer.lane === "action" && hasCopies(item)
      ? copyRoutedSql(item.rawKey, now < receivedTime(item) + OWNER_SETTLE_MS)
      : null;
  const fence = turnFence(turn, item);
  const expiresAt = Date.now() + adapter.timeoutMs;
  const statement = turn.db
    .prepare(`UPDATE routing_dispatch_outbox SET state='sending',lease_token=?,lease_until=?,attempts=attempts+1,attempt_expires_at=?,
    revision=?,generation=?,target_id=?,adapter_json=?,credential_sha256=?,updated_at=? WHERE operation_id=? AND request_sha256=?
    AND source_sha256=? AND extraction_updated_at=? AND manifest_key=? AND grant_fields_json=?
    AND state IN ('ready','retry','revoked') AND attempts<? AND NOT (${ATTEMPTED_WEBHOOK} AND generation<>?)
    AND NOT (${SIGN_IN_ROW_SQL} AND created_at<=?) AND ${fence.sql}
    AND (SELECT max(id) FROM routing_rule_sets)=?
    AND (lane!='action' OR NOT EXISTS(SELECT 1 FROM routing_dispatch_outbox o
      WHERE o.raw_key=routing_dispatch_outbox.raw_key AND o.lane!='action' AND o.state='handled'))
    ${copyRouted ? `AND NOT ${copyRouted.sql}` : ""}`)
    .bind(
      attempt.token,
      Date.now() + 30_000,
      expiresAt,
      config.artifact.revision,
      config.artifact.generation,
      offer.targetId,
      JSON.stringify(adapter),
      attempt.fingerprint,
      now,
      attempt.operationId,
      requestSha256,
      item.rawSha256,
      item.extractionUpdatedAt,
      item.manifestKey,
      JSON.stringify(offer.fields),
      MAX_ATTEMPTS,
      config.artifact.generation,
      now - SIGN_IN_KEEP_MS,
      ...fence.binds(),
      config.stored.id,
      ...(copyRouted?.binds ?? []),
    );
  return { statement, expiresAt };
}

/** A claim that was run: whether this attempt owns the row, and until when it may be sent. */
interface Claim {
  won: boolean;
  expiresAt: number;
}

/** Builds the offer's frozen payload and its row. An owner's offer passes no gate, so it is
 * claimed in the same round trip (`claim`). */
async function buildRow(
  turn: RoutingTurn,
  offer: RoutingOffer,
  attempt: Attempt,
  /** The granted fields, when they were already read. */
  known: Record<string, unknown> | undefined,
): Promise<{ row: Outbox; claim: Claim | null } | { ended: LaneState }> {
  const { db, config } = turn;
  const { item, lane } = offer;
  const { operationId, now } = attempt;
  const unavailable = async () => ({
    ended: await recordOwnerDead(turn, offer, operationId, INPUT_UNAVAILABLE_CODE, now),
  });
  const input = known ?? (await offerInput(turn.env, offer));
  if (input === INPUT_UNAVAILABLE) return unavailable();
  if (!input) return { ended: "not_applicable" };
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
    ...offer.payloadExtra,
    input,
  });
  if (new TextEncoder().encode(body).byteLength > 32 * 1024)
    // The same source gives the same body on every pass, so an owner is never offered it.
    return lane === "action" || (item.basis !== "mime" && item.basis !== "sms")
      ? { ended: "held" }
      : unavailable();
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
        offer.targetId,
        JSON.stringify(offer.adapter),
        attempt.fingerprint,
        body,
        hash,
        JSON.stringify(offer.fields),
        offer.ruleId ?? null,
        now,
        now,
      ),
    outboxRow(db, operationId),
  ];
  const claim =
    lane !== "action" && turn.budget.remaining > 0
      ? claimStatement(turn, offer, attempt, hash)
      : null;
  if (claim) statements.push(claim.statement);
  const [, inserted, sending] = await db.batch<Outbox>(statements);
  const row = inserted?.results[0];
  // A concurrent worker inserted a different payload first. Its decision was never
  // checked here, so hold; the next pass sends it if the decision is unchanged and
  // rebuilds it if it changed and the row is still unattempted.
  if (row?.request_sha256 !== hash) return { ended: "held" };
  return {
    row,
    claim: claim && sending ? { won: sending.meta.changes > 0, expiresAt: claim.expiresAt } : null,
  };
}

/** Asks the notification gate. Null when it allows the notification. */
async function gateRefusal(
  { db, runtime }: RoutingTurn,
  { item }: RoutingOffer,
  resolution: RoutingFallback,
  { operationId, now }: Attempt,
): Promise<AttemptResult | null> {
  if (!runtime.gateNotification) return "held";
  const gate = v.parse(
    gateSchema,
    await boundedCallback(runtime.gateNotification(item, resolution, operationId)),
  );
  if (gate.outcome === "allow") return null;
  if (gate.outcome === "hold") return "held";
  await db
    .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code=?,updated_at=?
      WHERE operation_id=? AND state IN ('ready','retry','revoked')`)
    .bind(gate.evidenceCode, now, operationId)
    .run();
  return { state: "ignored", evidenceCode: gate.evidenceCode };
}

/** Sends a claimed row to the notification webhook, whose HTTP answer is the only one. */
async function sendWebhook(
  db: D1DatabaseSession,
  adapter: Extract<OfferAdapter, { kind: "webhook" }>,
  row: Outbox,
  { operationId, transport, token, now }: Attempt,
): Promise<LaneState> {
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

/** Sends a claimed row to an owner and stores its receipt. No configuration, authorization
 * or data lookup is started here. Interruption or missing acknowledgement leaves the durable
 * sending row uncertain. */
async function sendToOwner(
  { db, config }: RoutingTurn,
  adapter: Extract<OfferAdapter, { kind: "rpc" }>,
  row: Outbox,
  { operationId, transport, token, now }: Attempt,
  expiresAt: number,
): Promise<LaneState> {
  const receipt = await exchangeOffer(
    adapter,
    transport,
    operationId,
    row.request_sha256,
    row.payload_json,
    false,
    { generation: config.artifact.generation, expiresAt },
  );
  await saveReceipt(
    db,
    { ...row, attempts: row.attempts + 1, attempt_expires_at: expiresAt },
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

/** Offers a source to one receiver, or says why it is not offered now: the state its lane
 * ends this attempt in, `held` when a later pass has to look again, or `ignored` when the
 * notification gate refused it. */
export async function attemptOffer(
  turn: RoutingTurn,
  offered: RoutingOffer,
): Promise<AttemptResult> {
  const { db, config, runtime, budget } = turn;
  const { lane, adapter, fields, resolution } = offered;
  const operationId = await routingOperationId(offered.item.rawKey, lane);
  let row =
    offered.known === undefined ? await outboxRow(db, operationId).first<Outbox>() : offered.known;
  // Settled for good. This includes a `signIn` decline that never left fumi (failure code
  // `no_sign_in`): unlike an unsent offer it is not rebuilt, so a later pass cannot offer
  // the source to this owner after a lower one.
  if (row && ["handled", "accepted", "not_applicable", "rejected", "dead"].includes(row.state))
    return row.state;
  if (row?.state === "uncertain" || row?.state === "sending") return row.state;
  const offer = asFirstSent(offered, row);
  const { item } = offer;
  const transport = transportFor(turn.env, runtime);
  const fingerprint = await credentialIdentity(adapter, transport);
  // A payload that no attempt has claimed has never left fumi, so it is rebuilt
  // from the current decision and for the current credentials. Only an attempted
  // payload stays frozen and holds.
  if (
    row &&
    row.attempts === 0 &&
    (row.revision !== config.artifact.revision ||
      sourceChanged(row, offer) ||
      grantChanged(row, offer) ||
      classificationChanged(row, offer) ||
      // While the adapter has no credentials the row waits: nothing could be sent.
      (ready(adapter, transport) && row.credential_sha256 !== fingerprint))
  ) {
    if (!(await discardUnsent(db, operationId))) return "held";
    row = null;
  }
  const now = runtime.now?.() ?? Date.now();
  // Before every check that holds the row, such as an extraction written again since: a
  // held row would keep the source from the rules for good.
  const overdue = row && (await endOverdue(db, offer, row, now));
  if (overdue) return overdue;
  if (row && sourceChanged(row, offer)) return "held";
  // An owner granted `signIn` is offered only code and sign-in mail (ADR 0014 decision
  // 8), and only while it is fresh: mail received earlier, such as a backlog routed when
  // the owner is adopted, is passed over. Any other source goes on to the next owner and
  // the ordinary rules, even while that owner cannot be reached. Once the source is no
  // longer fresh, an owner that cannot be reached is not recorded as declining it: it is
  // `held` below, and routing ends the lane as `owner_unavailable_timeout`.
  const signInInput =
    !row && fields.includes("signIn")
      ? item.receivedAt !== null && now < Date.parse(item.receivedAt) + SIGN_IN_KEEP_MS
        ? await offerInput(turn.env, offer)
        : ready(adapter, transport)
          ? null
          : undefined
      : undefined;
  if (signInInput === INPUT_UNAVAILABLE)
    return recordOwnerDead(turn, offer, operationId, INPUT_UNAVAILABLE_CODE, now);
  if (signInInput === null) return recordDecline(turn, offer, operationId, now);
  if (row && row.next_attempt_at > now && row.state !== "revoked") return row.state;
  if (!ready(adapter, transport)) return "held";
  if (
    row &&
    row.credential_sha256 !== fingerprint &&
    !credentialsReplaceable(row, config.artifact.generation)
  )
    return "held";
  if (row && (grantChanged(row, offer) || classificationChanged(row, offer))) return "held";
  const attempt: Attempt = {
    operationId,
    transport,
    fingerprint,
    token: crypto.randomUUID(),
    now,
  };
  let claim: Claim | null = null;
  if (!row) {
    const built = await buildRow(turn, offer, attempt, signInInput);
    if ("ended" in built) return built.ended;
    ({ row, claim } = built);
  }
  if (lane === "action" && !resolution) return "held";
  const gated = lane === "action" && offer.gated !== false ? resolution : undefined;
  if (gated) {
    const refusal = await gateRefusal(turn, offer, gated, attempt);
    if (refusal) return refusal;
  }
  if (budget.remaining <= 0) return "held";
  if (gated) {
    // The claim checks the same fence; a gate is not asked again for a source that moved on.
    if (!(await turnCurrent(turn, item))) return "held";
    const refusal = await gateRefusal(turn, offer, gated, attempt);
    if (refusal) return refusal;
  }
  if (!claim) {
    const { statement, expiresAt } = claimStatement(turn, offer, attempt, row.request_sha256);
    claim = { won: (await statement.run()).meta.changes > 0, expiresAt };
  }
  if (!claim.won) return "held";
  budget.remaining--;
  return adapter.kind === "webhook"
    ? sendWebhook(db, adapter, row, attempt)
    : sendToOwner(turn, adapter, row, attempt, claim.expiresAt);
}
