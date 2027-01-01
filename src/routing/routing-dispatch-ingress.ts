// Offers to exclusive owners as soon as a mail or an SMS is received, before the
// scheduled and Workflow passes (ADR 0012, ADR 0014).
import { inboundMessageId } from "../shared/mail-record.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import { observe } from "./routing-dispatch-control.ts";
import { INGRESS_LEASE, jobStatements } from "./routing-dispatch-job.ts";
import { dueRetry, outboxRow, routingOperationId } from "./routing-dispatch-outbox.ts";
import {
  INGRESS_MANIFEST,
  LIVE_SOURCE_SQL,
  smsSource,
  trustedEnvelope,
} from "./routing-dispatch-source.ts";
import {
  bindDestinationIdentity,
  sleep,
  snapshotRuntime,
  transportFor,
} from "./routing-dispatch-transport.ts";
import { attempt } from "./routing-dispatch.ts";
import type { DispatchConfiguration, OfferField } from "./routing-dispatch-config.ts";
import type { Outbox } from "./routing-dispatch-outbox.ts";
import type { FailedSourceRow, RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "./routing-dispatch-transport.ts";
import type { RoutingMetadata } from "./routing.ts";

/** No immediate owner round of an SMS starts later than this after its receipt, the
 * same bound as an offer at ingress (ADR 0012). */
const SMS_OWNER_WINDOW = 20_000;

/** The exclusive owners this live metadata would be offered to, in CEL priority order:
 * candidates with an enabled adoption and a provisioned adapter, as routeOne offers them.
 * Empty when none matches. */
export function ingressOwnerMatches(config: DispatchConfiguration, metadata: RoutingMetadata) {
  // Only the owners' candidates are read, and an owner's match has no expiry.
  const decision = config.router.evaluate(metadata, "live", null);
  if (decision.status !== "shadow") return [];
  return decision.candidates.flatMap((candidate) => {
    if (candidate.mode !== "exclusive") return [];
    // Only an enabled adoption has an owner.
    const owner = config.owners.find((entry) => entry.pluginId === candidate.pluginId);
    return owner ? [{ candidate, owner }] : [];
  });
}

type IngressMatch = ReturnType<typeof ingressOwnerMatches>[number];

export interface IngressOwnerOffer {
  config: DispatchConfiguration;
  rawKey: string;
  /** SHA-256 of the original bytes the metadata and text were read from. */
  rawSha256: string;
  metadata: RoutingMetadata;
  text: string | null;
  /** The decoded text and HTML parts and the original bytes, for an owner granted
   * `signIn` or `authenticatedDomain`. Without them such an owner is not offered the
   * mail here. */
  mail?: { text: string | null; html: string | null; raw: Uint8Array };
  /** No offer starts after this instant (epoch milliseconds). */
  deadline: number;
  /** Settles once the source is in the catalog, and rejects when it is not. Without it
   * the source is already there. */
  catalogued?: Promise<void>;
}

export type IngressOwnerResult =
  | { status: "inactive" | "not_live" | "no_owner" | "busy" | "input_unavailable" | "late" }
  | {
      status: "offered";
      result: Outbox["state"] | "held";
      /** Offers this call sent, and when the round that sent the first one started (epoch
       * milliseconds, 0 when none was sent). */
      sends: number;
      firstSentAt: number;
    };

/** One owner offer of a source at ingress, under the source's job lease: the lane state
 * and whether an offer left fumi, or `busy` while another pass holds the lease. */
async function ingressRound(
  env: RoutingDispatchEnvironment,
  db: D1DatabaseSession,
  config: DispatchConfiguration,
  item: RoutingDispatchSource,
  match: IngressMatch,
  runtime: RoutingDispatchRuntime,
): Promise<{ state: Outbox["state"] | "held"; sent: boolean } | "busy"> {
  const now = runtime.now?.() ?? Date.now();
  const token = crypto.randomUUID();
  const { candidate, owner } = match;
  const lane = `owner:${candidate.pluginId}`;
  const operationId = await routingOperationId(item.rawKey, lane);
  const release = () =>
    db
      .prepare(
        "UPDATE routing_dispatch_jobs SET lease_token=NULL,lease_until=0 WHERE raw_key=? AND lease_token=?",
      )
      .bind(item.rawKey, token);
  // The job row, the lease and what the round reads under it, in one round trip: a mail
  // the owner waits for waits for each. One offer of at most the adapter
  // timeout, not a classification: a shorter lease than Cron's, so an interrupted round
  // does not keep the Workflow hook out for long.
  const [, lease, priorRows, laneRows] = await db.batch<Record<string, unknown>>([
    db
      .prepare(`INSERT OR IGNORE INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,updated_at)
      VALUES(?,?,?,?,'waiting',?)`)
      .bind(item.rawKey, item.rawSha256, item.extractionUpdatedAt, config.artifact.revision, now),
    db
      .prepare(
        `UPDATE routing_dispatch_jobs SET lease_token=?,lease_until=? WHERE raw_key=? AND lease_until<=?`,
      )
      .bind(token, Date.now() + INGRESS_LEASE, item.rawKey, Date.now()),
    // An outcome another pass already recorded for this source stands, as in routeOne.
    db
      .prepare(`SELECT state FROM routing_dispatch_outbox WHERE raw_key=?
      AND state IN ('handled','accepted','sending','uncertain')
      LIMIT 1`)
      .bind(item.rawKey),
    outboxRow(db, operationId),
  ]);
  if ((lease?.meta.changes ?? 0) === 0) return "busy";
  let released = false;
  try {
    const prior = priorRows?.results[0] as { state: Outbox["state"] } | undefined;
    if (prior) return { state: prior.state, sent: false };
    const budget = { remaining: 1 };
    const result = await attempt(
      env,
      db,
      config,
      token,
      item,
      lane,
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
      undefined,
      undefined,
      undefined,
      (laneRows?.results[0] as Outbox | undefined) ?? null,
    );
    const state = typeof result === "string" ? result : "held";
    // The MIME Workflow routes the source again once it is extracted: this job's
    // extraction time (0) never matches an extraction's, so the hook and the full pass
    // select it. Only the owner lane's state is recorded here.
    // A lane that ended rejected or dead stays `waiting` too: the later pass runs
    // ordinary CEL rules and the classifier (ADR 0014 amendment).
    await db.batch([
      ...jobStatements(
        db,
        item,
        config.artifact.revision,
        state === "handled" ? "complete" : "waiting",
        state === "handled"
          ? null
          : state === "uncertain"
            ? "owner_uncertain"
            : state === "not_applicable"
              ? "owner_declined"
              : state === "held"
                ? "ingress_held"
                : ["dead", "rejected"].includes(state)
                  ? "owner_failed"
                  : "owner_pending",
        now,
        token,
        null,
        undefined,
        // An owner that handled it closes the source here: a completed SMS job is never
        // routed again (ADR 0017 item 7).
        state === "handled" ? lane : null,
      ),
      release(),
    ]);
    released = true;
    // Each claimed attempt takes one from the budget.
    return { state, sent: budget.remaining === 0 };
  } finally {
    if (!released) await release().run();
  }
}

/**
 * Offers live mail to its exclusive owners at receipt, without waiting for
 * the MIME Workflow (ADR 0012). The caller has catalogued the source and decoded its
 * metadata and text from the original bytes, whose SHA-256 must be the catalogued one.
 * It uses the same outbox, operation ID, leases, attempt expiry and claim fences as the
 * Workflow hook, so a later pass of the hook or Cron returns or retries the same frozen
 * offer. Owners are offered in priority order, moving on after `not_applicable`,
 * `rejected`, or guaranteed-no-effect `dead` (while `uncertain` stops further exclusive
 * offers); guaranteed no-effect answers are retried as soon as they are due, and no round
 * starts after `deadline`. Ordinary rules, the classifier and notifications are left to
 * the Workflow.
 */
export async function offerOwnerAtIngress(
  env: RoutingDispatchEnvironment,
  input: IngressOwnerOffer,
  runtime: RoutingDispatchRuntime = {},
): Promise<IngressOwnerResult> {
  runtime = snapshotRuntime(env, runtime);
  const { config } = input;
  const matches = ingressOwnerMatches(config, input.metadata);
  if (!matches.length) return { status: "no_owner" };
  await bindDestinationIdentity(config, transportFor(env, runtime));
  const db = env.MAIL_CATALOG.withSession("first-primary");
  // Observing dispatch needs no source, so it does not wait for the catalog commit.
  const [state] = await Promise.all([observe(db, config), input.catalogued]);
  if (state !== "active") return { status: "inactive" };
  // A new session: the one above may have started before the catalog commit it must see.
  const row = await env.MAIL_CATALOG.withSession("first-primary")
    .prepare(`SELECT s.raw_key,s.raw_sha256,s.received_at,s.receipt_snapshot,s.external_id
    FROM archive_sources s WHERE s.raw_key=? AND ${LIVE_SOURCE_SQL}`)
    .bind(input.rawKey)
    .first<FailedSourceRow>();
  if (!row || row.raw_sha256 !== input.rawSha256) return { status: "not_live" };
  const item: RoutingDispatchSource = {
    basis: "ingress",
    rawKey: row.raw_key,
    messageId: inboundMessageId(row.external_id),
    rawSha256: row.raw_sha256,
    extractionUpdatedAt: 0,
    receivedAt: row.received_at,
    metadata: input.metadata,
    metadataJson: "{}",
    bodyJsonKey: "",
    bodyTextKey: null,
    bodyHtmlKey: null,
    manifestKey: INGRESS_MANIFEST,
    envelope: trustedEnvelope(row),
    ingressText: input.text,
    ...(input.mail ? { ingressMail: input.mail } : {}),
  };
  return offerOwnersInOrder(
    env,
    db,
    config,
    item,
    matches,
    input.deadline,
    runtime,
    (fields) =>
      (!fields.includes("text") || input.text !== null) &&
      (!(fields.includes("signIn") || fields.includes("authenticatedDomain")) || !!input.mail),
  );
}

/** Offers a source to its matching exclusive owners in priority order, one round at a
 * time under the source's job lease, moving on after `not_applicable`, `rejected`, or
 * guaranteed-no-effect `dead` (while `uncertain` stops further exclusive offers). A
 * guaranteed no-effect answer is retried as soon as it is due; no round starts after
 * `deadline`. `available` says whether the source can carry an owner's granted fields:
 * an offer missing one would be refused for good under the operation ID the later
 * pass uses too, so that owner, and every one after it, is left to that pass. */
async function offerOwnersInOrder(
  env: RoutingDispatchEnvironment,
  db: D1DatabaseSession,
  config: DispatchConfiguration,
  item: RoutingDispatchSource,
  matches: IngressMatch[],
  deadline: number,
  runtime: RoutingDispatchRuntime,
  available: (fields: readonly OfferField[]) => boolean,
): Promise<IngressOwnerResult> {
  let rounds = 0;
  let sends = 0;
  let firstSentAt = 0;
  let state: Outbox["state"] | "held" = "not_applicable";
  const done = (result: Outbox["state"] | "held"): IngressOwnerResult => ({
    status: "offered",
    result,
    sends,
    firstSentAt,
  });
  // Owners in priority order, as routeOne offers them: `not_applicable`, `rejected`, and
  // `dead` advance to the next owner; `uncertain` stops further exclusive offers.
  for (const match of matches) {
    const fields = match.owner.offerFields;
    if (!available(fields) || (fields.includes("envelope") && (!item.envelope || !item.receivedAt)))
      return rounds ? done(state) : { status: "input_unavailable" };
    // oxlint-disable-next-line no-await-in-loop -- Owners are offered one at a time, in priority order.
    const operationId = await routingOperationId(item.rawKey, `owner:${match.candidate.pluginId}`);
    for (;;) {
      const now = runtime.now?.() ?? Date.now();
      if (now > deadline) return rounds ? done(state) : { status: "late" };
      // oxlint-disable-next-line no-await-in-loop -- One offer per round; a retry waits for its due time.
      const round = await ingressRound(env, db, config, item, match, runtime);
      // Another pass holds the source: it carries on from the recorded state.
      if (round === "busy") return rounds ? done(state) : { status: "busy" };
      rounds++;
      state = round.state;
      if (round.sent) {
        sends++;
        firstSentAt ||= now;
      }
      if (state !== "retry") break;
      // oxlint-disable-next-line no-await-in-loop -- The due time this owner's retry recorded.
      const due = await dueRetry(db, item.rawKey, operationId);
      if (due === null || due > deadline) return done(state);
      // oxlint-disable-next-line no-await-in-loop -- Bounded by the deadline and the attempt budget.
      await (runtime.sleep ?? sleep)(Math.max(0, due - (runtime.now?.() ?? Date.now())));
    }
    if (state !== "not_applicable" && state !== "rejected" && state !== "dead") break;
  }
  return done(state);
}

/**
 * Offers a stored SMS to its exclusive owners right after the ingest endpoint stored it
 * (ADR 0014), with the same outbox, operation IDs, leases and fences as the scheduled
 * pass. Only owners whose manifest reads `channel` match an SMS, and only an SMS whose
 * line is known is offered. Ordinary rules, the classifier and notifications stay on
 * the scheduled pass: when no owner handles the SMS its job stays `waiting` and due.
 */
export async function offerSmsOwners(
  env: RoutingDispatchEnvironment,
  rawKey: string,
  runtime: RoutingDispatchRuntime = {},
): Promise<IngressOwnerResult> {
  runtime = snapshotRuntime(env, runtime);
  let config: DispatchConfiguration | null;
  try {
    config = await loadDispatchConfiguration(env);
  } catch {
    return { status: "inactive" };
  }
  if (!config?.artifact.enabled) return { status: "inactive" };
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const item = await smsSource(db, rawKey);
  if (!item?.envelope || !item.receivedAt) return { status: "no_owner" };
  const matches = ingressOwnerMatches(config, item.metadata);
  if (!matches.length) return { status: "no_owner" };
  await bindDestinationIdentity(config, transportFor(env, runtime));
  if ((await observe(db, config)) !== "active") return { status: "inactive" };
  return offerOwnersInOrder(
    env,
    db,
    config,
    item,
    matches,
    Date.parse(item.receivedAt) + SMS_OWNER_WINDOW,
    runtime,
    () => true,
  );
}
