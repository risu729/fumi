// Offers to exclusive owners as soon as a mail or an SMS is received, before the
// scheduled and Workflow passes (ADR 0012, ADR 0014).
import { inboundMessageId } from "../shared/mail-record.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import { observe } from "./routing-dispatch-control.ts";
import { TAYORI_WEBHOOK_PLUGIN } from "./builtin-plugins.ts";
import { attemptOffers, priorityGroups, roundState } from "./owner-round.ts";
import { ownerOffer } from "./routing-dispatch-delivery.ts";
import {
  INGRESS_LEASE,
  jobStatements,
  leaseStatements,
  releaseStatement,
} from "./routing-dispatch-job.ts";
import { dueRetry, outboxRow, routingOperationId } from "./routing-dispatch-outbox.ts";
import {
  INGRESS_MANIFEST,
  LIVE_SOURCE_SQL,
  routingRecipient,
  smsSource,
  trustedEnvelope,
} from "./routing-dispatch-source.ts";
import { sleep, snapshotRuntime } from "./routing-dispatch-transport.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { OfferField } from "./routing-fields.ts";
import type { LaneState, RoutingTurn } from "./routing-dispatch-delivery.ts";
import type { Outbox } from "./routing-dispatch-outbox.ts";
import type { FailedSourceRow, RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "./routing-dispatch-transport.ts";
import type { SignInReading } from "../extraction/sign-in-reading.ts";
import type { RoutingMetadata } from "./routing.ts";

/** No immediate owner round of an SMS starts later than this after its receipt, the
 * same bound as an offer at ingress (ADR 0012). */
const SMS_OWNER_WINDOW = 20_000;

/** The exclusive owners this live metadata would be offered to, in CEL priority order:
 * candidates with an enabled adoption and a provisioned adapter, as `routeSource` offers them.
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

/** The same before the receipt is read, or null when a match names `recipient`, which only
 * the receipt tells. */
export const earlyOwnerMatches = (config: DispatchConfiguration, metadata: RoutingMetadata) =>
  config.router.needs.exclusive.recipient ? null : ingressOwnerMatches(config, metadata);

type IngressMatch = ReturnType<typeof ingressOwnerMatches>[number];

export interface IngressOwnerOffer {
  config: DispatchConfiguration;
  rawKey: string;
  /** SHA-256 of the original bytes the metadata and text were read from. */
  rawSha256: string;
  /** With every field that an owner's match or offer names, but `recipient`: that one is in
   * the receipt, which is read here. */
  metadata: RoutingMetadata;
  text: string | null;
  /** Its code and links and the original bytes, for an owner granted `signIn` or
   * `authenticatedDomain`. Without them such an owner is not offered the mail here. */
  mail?: { signIn: () => Promise<SignInReading>; raw: Uint8Array };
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
      result: LaneState;
      /** Offers this call sent, and when the round that sent the first one started (epoch
       * milliseconds, 0 when none was sent). */
      sends: number;
      firstSentAt: number;
    };

/** The offers of a source to the owners of one priority at ingress, under the source's job
 * lease: what their lanes amount to and how many offers left fumi, or `busy` while another
 * pass holds the lease. */
async function ingressRound(
  env: RoutingDispatchEnvironment,
  db: D1DatabaseSession,
  config: DispatchConfiguration,
  item: RoutingDispatchSource,
  group: readonly IngressMatch[],
  runtime: RoutingDispatchRuntime,
): Promise<{ state: LaneState; sent: number } | "busy"> {
  const now = runtime.now?.() ?? Date.now();
  const turn: RoutingTurn = {
    env,
    db,
    config,
    token: crypto.randomUUID(),
    runtime,
    budget: { remaining: 1 },
  };
  const offers = group.map(({ candidate, owner }) => ownerOffer(item, candidate, owner));
  const operationIds = await Promise.all(
    offers.map(({ lane }) => routingOperationId(item.rawKey, lane)),
  );
  const release = () => releaseStatement(turn, item);
  // The job row, the lease and what the round reads under it, in one round trip: a mail
  // the owner waits for waits for each. Offers of at most the adapter
  // timeout, not a classification: a shorter lease than Cron's, so an interrupted round
  // does not keep the Workflow hook out for long.
  const [, lease, priorRows, ...laneRows] = await db.batch<Record<string, unknown>>([
    ...leaseStatements(turn, item, now, INGRESS_LEASE),
    // An outcome another pass already recorded for this source stands, as in `routeSource`.
    db
      .prepare(`SELECT state FROM (SELECT state FROM routing_dispatch_outbox WHERE raw_key=?1
      AND state IN ('handled','sending','uncertain')
      UNION ALL SELECT 'held' FROM plugin_deliveries
      WHERE raw_key=?1 AND plugin_id=?2 AND attempts>0) ORDER BY state='handled' DESC LIMIT 1`)
      .bind(item.rawKey, TAYORI_WEBHOOK_PLUGIN),
    ...operationIds.map((operationId) => outboxRow(db, operationId)),
  ]);
  if ((lease?.meta.changes ?? 0) === 0) return "busy";
  let released = false;
  try {
    const prior = priorRows?.results[0] as { state: LaneState } | undefined;
    if (prior) return { state: prior.state, sent: 0 };
    const states = await attemptOffers(
      turn,
      offers.map((offer, index) => ({
        ...offer,
        known: (laneRows[index]?.results[0] as Outbox | undefined) ?? null,
      })),
    );
    const state = roundState(states);
    // The MIME Workflow routes the source again once it is extracted: this job's
    // extraction time (0) never matches an extraction's, so the hook and the full pass
    // select it. Only the state of the owners' lanes is recorded here.
    // A lane that ended rejected or dead stays `waiting` too: the later pass runs
    // ordinary CEL rules and the classifier (ADR 0014 amendment).
    await db.batch([
      ...jobStatements(turn, item, now, {
        state: state === "handled" ? "complete" : "waiting",
        reason:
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
        // An owner that handled it closes the source here: a completed SMS job is never
        // routed again (ADR 0017 item 7).
        closeAs: state === "handled" ? offers[states.indexOf("handled")]!.lane : null,
      }),
      release(),
    ]);
    released = true;
    // Each claimed attempt takes one from the budget.
    return { state, sent: 1 - turn.budget.remaining };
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
 * offer. Owners are offered in priority order, those of one priority at once, moving on
 * after `not_applicable`, `rejected`, or guaranteed-no-effect `dead` (while `uncertain`
 * stops further exclusive offers); guaranteed no-effect answers are retried as soon as they are due, and no round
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
  const early = earlyOwnerMatches(config, input.metadata);
  if (early?.length === 0) return { status: "no_owner" };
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
  const metadata = { ...input.metadata, recipient: routingRecipient(row) };
  const matches = early ?? ingressOwnerMatches(config, metadata);
  if (!matches.length) return { status: "no_owner" };
  const item: RoutingDispatchSource = {
    basis: "ingress",
    rawKey: row.raw_key,
    messageId: inboundMessageId(row.external_id),
    rawSha256: row.raw_sha256,
    extractionUpdatedAt: 0,
    receivedAt: row.received_at,
    metadata,
    metadataJson: "{}",
    bodyJsonKey: "",
    bodyTextKey: null,
    bodyHtmlKey: null,
    manifestKey: INGRESS_MANIFEST,
    envelope: trustedEnvelope(row),
    ingressText: input.text,
    ...(input.mail ? { ingressRaw: input.mail.raw, signIn: input.mail.signIn() } : {}),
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

/** Offers a source to its matching exclusive owners in priority order, those of one priority
 * in one round under the source's job lease, moving on after `not_applicable`, `rejected`, or
 * guaranteed-no-effect `dead` (while `uncertain` stops further exclusive offers). A
 * guaranteed no-effect answer is retried as soon as it is due; no round starts after
 * `deadline`. `available` says whether the source can carry an owner's granted fields:
 * an offer missing one would be refused for good under the operation ID the later
 * pass uses too, so that owner, and every one of a later priority, is left to that pass. */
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
  let state: LaneState = "not_applicable";
  const done = (result: LaneState): IngressOwnerResult => ({
    status: "offered",
    result,
    sends,
    firstSentAt,
  });
  // As `routeSource` offers them: `not_applicable`, `rejected` and `dead` advance to the
  // owners of the next priority; `uncertain` stops further exclusive offers.
  for (const group of priorityGroups(matches)) {
    const offered = group.filter(
      ({ owner: { offerFields } }) =>
        available(offerFields) &&
        !(offerFields.includes("envelope") && (!item.envelope || !item.receivedAt)),
    );
    if (!offered.length) return rounds ? done(state) : { status: "input_unavailable" };
    for (;;) {
      const now = runtime.now?.() ?? Date.now();
      if (now > deadline) return rounds ? done(state) : { status: "late" };
      // oxlint-disable-next-line no-await-in-loop -- One round per priority; a retry waits for its due time.
      const round = await ingressRound(env, db, config, item, offered, runtime);
      // Another pass holds the source: it carries on from the recorded state.
      if (round === "busy") return rounds ? done(state) : { status: "busy" };
      rounds++;
      state = round.state;
      if (round.sent) {
        sends += round.sent;
        firstSentAt ||= now;
      }
      if (state !== "retry") break;
      // The earliest retry of these owners: those of an earlier priority have ended.
      // oxlint-disable-next-line no-await-in-loop -- The due time that the round recorded.
      const due = await dueRetry(db, item.rawKey);
      // One that was due and was not sent is held, such as by a paused dispatch.
      if (due === null || due > deadline || (!round.sent && due <= now)) return done(state);
      // oxlint-disable-next-line no-await-in-loop -- Bounded by the deadline and the attempt budget.
      await (runtime.sleep ?? sleep)(Math.max(0, due - (runtime.now?.() ?? Date.now())));
    }
    if (state !== "not_applicable" && state !== "rejected" && state !== "dead") break;
    if (offered.length < group.length) break;
  }
  return done(state);
}

/**
 * Offers a stored SMS to its exclusive owners right after the ingest endpoint stored it
 * (ADR 0014), with the same outbox, operation IDs, leases and fences as the scheduled
 * pass. Only owners whose manifest reads `channel` match an SMS, and only an SMS whose
 * line is known is offered. Ordinary rules, the classifier and notifications are left to
 * the Workflow that starts after this (src/processing/sms-processing.ts): when no owner
 * handles the SMS its job stays `waiting` and due.
 */
export async function offerSmsOwners(
  env: RoutingDispatchEnvironment,
  rawKey: string,
  runtime: RoutingDispatchRuntime = {},
): Promise<IngressOwnerResult> {
  runtime = snapshotRuntime(env, runtime);
  let loaded: DispatchConfiguration | null;
  try {
    loaded = await loadDispatchConfiguration(env);
  } catch {
    return { status: "inactive" };
  }
  if (!loaded?.stored.enabled) return { status: "inactive" };
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const item = await smsSource(db, rawKey);
  if (!item?.envelope || !item.receivedAt) return { status: "no_owner" };
  const matches = ingressOwnerMatches(loaded, item.metadata);
  if (!matches.length) return { status: "no_owner" };
  if ((await observe(db, loaded)) !== "active") return { status: "inactive" };
  return offerOwnersInOrder(
    env,
    db,
    loaded,
    item,
    matches,
    Date.parse(item.receivedAt) + SMS_OWNER_WINDOW,
    runtime,
    () => true,
  );
}
