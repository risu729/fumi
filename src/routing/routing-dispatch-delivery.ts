// One offer of a source to an owner: whether it may still be sent, the row that carries it, the
// claim that lets one worker send it, and its answer.
import { dispatchDigest, exchangeOffer } from "./plugin-offer.ts";
import { AuthDomainUnavailableError } from "./routing-auth.ts";
import { GrantUnavailableError, projectedInput } from "./routing-dispatch-input.ts";
import {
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
  ownerRetryDelay,
  saveReceipt,
} from "./routing-dispatch-outbox.ts";
import { INGRESS_MANIFEST, sourceFence } from "./routing-dispatch-source.ts";
import { credentialIdentity, ready, transportFor } from "./routing-dispatch-transport.ts";
import type { OfferTransport, PluginAdapter } from "./plugin-offer.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { OfferField } from "./routing-fields.ts";
import type { Outbox } from "./routing-dispatch-outbox.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "./routing-dispatch-transport.ts";
import type { RetryPolicy, ShadowCandidate } from "./routing.ts";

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
  /** `owner:<pluginId>`. */
  lane: string;
  targetId: string;
  adapter: PluginAdapter;
  /** The fields its receiver was granted. */
  fields: OfferField[];
  choosesSignIn: boolean;
  retry: RetryPolicy;
  payloadExtra: Record<string, unknown>;
  /** The lane's row, when the caller read it (null for none) under the turn's lease. */
  known?: Outbox | null;
}

/** The offer of a source to an exclusive owner that it matched. */
export function ownerOffer(
  item: RoutingDispatchSource,
  candidate: ShadowCandidate,
  owner: DispatchConfiguration["owners"][number],
): RoutingOffer {
  const { pluginId, manifestVersion } = candidate;
  return {
    item,
    lane: `owner:${pluginId}`,
    targetId: pluginId,
    adapter: owner.adapter,
    fields: owner.offerFields,
    choosesSignIn: owner.choosesSignIn,
    retry: owner.retry,
    payloadExtra: { pluginId, manifestVersion },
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

/** The failure code of an owner lane declined without an offer: the owner is granted
 * `signIn` and the source has no fresh code or link, nor a subject that names a code. */
const NO_SIGN_IN = "no_sign_in";
/** The failure code of an owner lane that ended without a send because a granted field
 * could not be built for its source. */
const INPUT_UNAVAILABLE_CODE = "input_unavailable";
const INPUT_UNAVAILABLE = Symbol("input unavailable");

/** When the source was received (epoch milliseconds), or 0 when that is unknown. */
export const receivedTime = (item: RoutingDispatchSource) =>
  item.receivedAt === null ? 0 : Date.parse(item.receivedAt) || 0;

/** The condition that this turn still holds its source, in the configuration and as the
 * source it read. */
export function turnFence(turn: RoutingTurn, item: RoutingDispatchSource) {
  const fence = sourceFence(item);
  return {
    sql: `EXISTS(SELECT 1 FROM routing_dispatch_control c JOIN routing_dispatch_jobs j ON j.raw_key=?
      WHERE ${fence.sql} AND c.id=1 AND c.accepting=1 AND c.paused=0 AND j.lease_token=? AND c.revision=? AND j.lease_until>?)`,
    binds: () => [item.rawKey, ...fence.binds, turn.token, turn.config.stored.id, Date.now()],
  };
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
        config.stored.id,
        config.stored.generation,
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
  if ((updated?.meta.changes ?? 0) > 0 || (inserted?.meta.changes ?? 0) > 0)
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
/** Whether the owner may still be sent every field of a body that left fumi. Its manifest can
 * have asked for more since, which the frozen body does not have. */
const stillGranted = (row: Outbox, { fields }: RoutingOffer) =>
  (JSON.parse(row.grant_fields_json) as string[]).every((field) =>
    (fields as string[]).includes(field),
  );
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
 * being held and retried for good. A field read from an original that still cannot be
 * read 15 minutes after receipt counts as one too. The ingress pass checks its fields first
 * and leaves such an owner to this pass. */
async function offerInput(
  env: RoutingDispatchEnvironment,
  { item, fields, choosesSignIn }: RoutingOffer,
  now: number,
) {
  try {
    return await projectedInput(env, item, fields, { chosen: choosesSignIn });
  } catch (error) {
    const unreadable =
      error instanceof AuthDomainUnavailableError && now >= receivedTime(item) + OWNER_SETTLE_MS;
    if (!unreadable && !(error instanceof GrantUnavailableError)) throw error;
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
        config.stored.id,
        config.stored.generation,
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
 * rule set of a new generation revoked it and its last answer guaranteed that it had no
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
 * The claim binds the exact bytes sent. A worker whose source lease expired may
 * still rebuild a never-attempted row: the bytes sent must be the bytes that D1
 * keeps for the retries, and the source and grant identity a retry compares must
 * be the ones checked before. A stored rule set is never changed, so it is still
 * current while no newer one exists (ADR 0020). */
function claimStatement(
  turn: RoutingTurn,
  offer: RoutingOffer,
  attempt: Attempt,
  sent: Pick<Outbox, "payload_json" | "grant_fields_json">,
) {
  const { config } = turn;
  const { item, adapter } = offer;
  const { now } = attempt;
  const fence = turnFence(turn, item);
  const expiresAt = Date.now() + adapter.timeoutMs;
  const statement = turn.db
    .prepare(`UPDATE routing_dispatch_outbox SET state='sending',lease_token=?,lease_until=?,attempts=attempts+1,attempt_expires_at=?,
    revision=?,generation=?,target_id=?,adapter_json=?,credential_sha256=?,retry=?,updated_at=? WHERE operation_id=? AND payload_json=?
    AND source_sha256=? AND extraction_updated_at=? AND manifest_key=? AND grant_fields_json=?
    AND state IN ('ready','retry','revoked') AND attempts<?
    AND NOT (${SIGN_IN_ROW_SQL} AND created_at<=?) AND ${fence.sql}
    AND (SELECT max(id) FROM routing_rule_sets)=?`)
    .bind(
      attempt.token,
      Date.now() + 30_000,
      expiresAt,
      config.stored.id,
      config.stored.generation,
      offer.targetId,
      JSON.stringify(adapter),
      attempt.fingerprint,
      offer.retry,
      now,
      attempt.operationId,
      sent.payload_json,
      item.rawSha256,
      item.extractionUpdatedAt,
      item.manifestKey,
      sent.grant_fields_json,
      MAX_ATTEMPTS,
      now - SIGN_IN_KEEP_MS,
      ...fence.binds(),
      config.stored.id,
    );
  return { statement, expiresAt };
}

/** A claim that was run: whether this attempt owns the row, and until when it may be sent. */
interface Claim {
  won: boolean;
  expiresAt: number;
}

/** Builds the offer's frozen payload and its row, and claims it in the same round trip
 * (`claim`). */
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
  const input = known ?? (await offerInput(turn.env, offer, now));
  if (input === INPUT_UNAVAILABLE) return unavailable();
  if (!input) return { ended: "not_applicable" };
  const body = JSON.stringify({
    schemaVersion: 1,
    kind: "owner",
    operationId,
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
    return item.basis !== "mime" && item.basis !== "sms" ? { ended: "held" } : unavailable();
  const grant = JSON.stringify(offer.fields);
  // The insert, the read of the row that won and its claim, in one round trip: a mail waits
  // for each.
  const statements = [
    db
      .prepare(`INSERT OR IGNORE INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
      extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,request_sha256,grant_fields_json,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'',?,'ready',?,?)`)
      .bind(
        operationId,
        item.rawKey,
        lane,
        config.stored.id,
        config.stored.generation,
        item.rawSha256,
        item.extractionUpdatedAt,
        item.manifestKey,
        offer.targetId,
        JSON.stringify(offer.adapter),
        attempt.fingerprint,
        body,
        grant,
        now,
        now,
      ),
    outboxRow(db, operationId),
  ];
  const claim =
    turn.budget.remaining > 0
      ? claimStatement(turn, offer, attempt, { payload_json: body, grant_fields_json: grant })
      : null;
  if (claim) statements.push(claim.statement);
  const [, inserted, sending] = await db.batch<Outbox>(statements);
  const row = inserted?.results[0];
  // A concurrent worker inserted a different payload first. Its decision was never
  // checked here, so hold; the next pass sends it if the decision is unchanged and
  // rebuilds it if it changed and the row is still unattempted.
  if (row?.payload_json !== body) return { ended: "held" };
  return {
    row,
    claim: claim && sending ? { won: sending.meta.changes > 0, expiresAt: claim.expiresAt } : null,
  };
}

/** Sends a claimed row to an owner and stores its receipt. No configuration, authorization
 * or data lookup is started here. Interruption or missing acknowledgement leaves the durable
 * sending row uncertain. */
async function sendToOwner(
  { db }: RoutingTurn,
  { adapter, retry }: RoutingOffer,
  claimed: Outbox,
  { operationId, transport, token, now }: Attempt,
  expiresAt: number,
): Promise<LaneState> {
  const receipt = await exchangeOffer(adapter, transport, operationId, claimed.payload_json);
  const row = {
    ...claimed,
    attempts: claimed.attempts + 1,
    attempt_expires_at: expiresAt,
    retry,
  };
  await saveReceipt(db, row, receipt, now, token);
  return receipt.result === "retryable_error"
    ? ownerRetryDelay(row) === null
      ? "dead"
      : "retry"
    : receipt.result === "not_found"
      ? "uncertain"
      : receipt.result;
}

/** Offers a source to one owner, or says why it is not offered now: the state its lane ends
 * this attempt in, or `held` when a later pass has to look again. */
export async function attemptOffer(turn: RoutingTurn, offered: RoutingOffer): Promise<LaneState> {
  const { db, config, runtime, budget } = turn;
  const { lane, adapter, fields } = offered;
  const operationId = await routingOperationId(offered.item.rawKey, lane);
  let row =
    offered.known === undefined ? await outboxRow(db, operationId).first<Outbox>() : offered.known;
  // Settled for good. This includes a `signIn` decline that never left fumi (failure code
  // `no_sign_in`): unlike an unsent offer it is not rebuilt, so a later pass cannot offer
  // the source to this owner after a lower one.
  if (row && ["handled", "not_applicable", "rejected", "dead"].includes(row.state))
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
    (row.revision !== config.stored.id ||
      sourceChanged(row, offer) ||
      grantChanged(row, offer) ||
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
        ? await offerInput(turn.env, offer, now)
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
    !credentialsReplaceable(row, config.stored.generation)
  )
    return "held";
  if (row && !stillGranted(row, offer)) return "held";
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
  if (budget.remaining <= 0) return "held";
  if (!claim) {
    const { statement, expiresAt } = claimStatement(turn, offer, attempt, row);
    claim = { won: (await statement.run()).meta.changes > 0, expiresAt };
  }
  if (!claim.won) return "held";
  budget.remaining--;
  return sendToOwner(turn, offer, row, attempt, claim.expiresAt);
}
