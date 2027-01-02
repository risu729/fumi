// Routes one source: reads what already happened to it, offers it to the exclusive owners that
// match, decides it by the rules and the classifier, and notifies it. Every way through ends in
// one decision, which is written to the source's job.
import * as v from "valibot";
import { AuthDomainUnavailableError } from "./routing-auth.ts";
import { routedCopy } from "./routing-copies.ts";
import { attemptOffers, priorityGroups } from "./owner-round.ts";
import { ownerOffer, receivedTime, recordOwnerDead } from "./routing-dispatch-delivery.ts";
import {
  OWNER_SETTLE_MS,
  endPassedOver,
  ingressOwnerCandidates,
  markOwnerSettleTimeout,
  ownerLaneUncertainTimedOut,
  routingOperationId,
} from "./routing-dispatch-outbox.ts";
import { hasCopies, neededMetadata } from "./routing-dispatch-source.ts";
import { beforeNotifyCutoff, recordDecision, sentNotification } from "./routing-notification.ts";
import {
  boundedCallback,
  ready,
  reasonPattern,
  transportFor,
} from "./routing-dispatch-transport.ts";
import {
  COPY_HANDLED_EVIDENCE,
  COPY_NOTIFIED_EVIDENCE,
  EXTRACTION_FAILED_EVIDENCE,
  NOTE_IGNORE_PREFIX,
  SPAM_EVIDENCE,
} from "./routing-outcome.ts";
import { routingCategorySchema, routingReceivedAt } from "./routing.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { LaneState, RoutingOffer, RoutingTurn } from "./routing-dispatch-delivery.ts";
import type { JobDecision } from "./routing-dispatch-job.ts";
import type { Outbox } from "./routing-dispatch-outbox.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type { FieldNeeds } from "./routing-fields.ts";
import type { RoutingFallback } from "./routing-dispatch-transport.ts";
import type { NotificationFacts } from "./routing-notification.ts";
import type { RoutingMetadata, ShadowCandidate, ShadowDecision } from "./routing.ts";

/** The source being routed, with the times its steps compare. */
interface Round extends RoutingTurn {
  item: RoutingDispatchSource;
  now: number;
  /** When the source was received, or 0 when that is unknown. */
  received: number;
}

/** The columns of an owner lane that say whether it timed out. */
type OwnerLane = Pick<
  Outbox,
  "operation_id" | "raw_key" | "target_id" | "state" | "attempts" | "created_at" | "failure_code"
>;

/** What an owner's turn leads to: a decision that ends the routing, the `next` owner, or no
 * further owner (`stop`) but the ordinary rules. */
type OwnerStep = JobDecision | "next" | "stop";

/** The one classification of a failure notification. */
const FAILURE_RESOLUTION: RoutingFallback = {
  outcome: "notify",
  category: null,
  urgent: false,
  evidenceCode: EXTRACTION_FAILED_EVIDENCE,
};

const fallbackSchema = v.strictObject({
  outcome: v.picklist(["notify", "leave", "ignore", "unknown"]),
  category: v.nullable(routingCategorySchema),
  urgent: v.boolean(),
  evidenceCode: v.pipe(v.string(), v.regex(reasonPattern)),
  senderNote: v.optional(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/))),
  spam: v.optional(v.literal(true)),
});

/** The source's prior outcomes, read in one round trip (one transaction). */
async function readPrior({ db, item, now, received }: Round) {
  const [sentRows, priorRows, timedOutRows] = await db.batch<Record<string, unknown>>([
    // A notification that already left fumi is the source's one notification: no owner is
    // offered the source after it, and an owner lane that ended without handling it no
    // longer holds it.
    sentNotification(db, item.rawKey),
    db
      .prepare(`SELECT state,lane FROM routing_dispatch_outbox WHERE raw_key=?
    AND (state='handled' OR (state IN ('sending','uncertain')
        AND COALESCE(failure_code,'')!='reconciliation_exhausted'
        AND ?<MAX(created_at,?)+?))
    ORDER BY CASE WHEN state='handled' THEN 0 ELSE 1 END LIMIT 1`)
      .bind(item.rawKey, now, received, OWNER_SETTLE_MS),
    ownerLaneUncertainTimedOut(db, item, now, received),
  ]);
  if (!sentRows || !priorRows || !timedOutRows) throw new Error("Routing outcomes unavailable");
  const sentRow = sentRows.results[0] as { result_json: string } | undefined;
  return {
    sent: sentRow ? (JSON.parse(sentRow.result_json) as NotificationFacts) : null,
    /** A lane that ended the routing or is still open. */
    prior: priorRows.results[0] as Pick<Outbox, "state" | "lane"> | undefined,
    timedOutOwner: timedOutRows.results[0] as
      | Parameters<typeof markOwnerSettleTimeout>[1]
      | undefined,
  };
}

/** The decision of a source whose notification left fumi: rules, a classifier policy or an
 * answer that changed since decide nothing about it (ADR 0020 decision 3). Its plugin tries
 * it again or ends it, whatever became of the extraction. It is spam only as the classifier's
 * urgent spam answer, since a spam rule never notifies. */
const sentDecision = (sent: NotificationFacts): JobDecision => ({
  state: "complete",
  reason: null,
  outcome: "notify",
  spam: sent.evidenceCode === SPAM_EVIDENCE,
});

/** The decision while an owner's lane that ended the routing or is still open stands. */
const priorDecision = (
  prior: Pick<Outbox, "state" | "lane">,
  sent: NotificationFacts | null,
): JobDecision => ({
  // A notification already sent keeps its outcome; otherwise an owner's finished lane has
  // none, and one still open no decision yet.
  ...(sent ? sentDecision(sent) : {}),
  state: prior.state === "handled" ? "complete" : "held",
  reason: "prior_routing_outcome",
  // An owner whose handled answer came after the attempt (a receipt or a lookup).
  closeAs: prior.state === "handled" ? prior.lane : null,
});

/** The source's row of an owner lane. */
const readOwnerLane = ({ db, item }: Round, lane: string) =>
  db
    .prepare(
      "SELECT operation_id,raw_key,target_id,state,attempts,created_at,failure_code FROM routing_dispatch_outbox WHERE raw_key=? AND lane=?",
    )
    .bind(item.rawKey, lane)
    .first<OwnerLane>();

/** Whether a lane without a known outcome ended its wait, as `ownerLaneUncertainTimedOut`
 * reads it from D1. */
const laneTimedOut = (row: OwnerLane, { now, received }: Round) =>
  (row.state === "uncertain" && row.failure_code === "reconciliation_exhausted") ||
  (row.attempts > 0 &&
    ["sending", "uncertain", "revoked"].includes(row.state) &&
    now >= Math.max(row.created_at, received) + OWNER_SETTLE_MS);

/** An unprovisioned or revoked owner cannot receive data. No active in-flight attempt is
 * allowed to fall through while still inside its settle window. */
async function passRevokedOwner(round: Round, lane: string): Promise<OwnerStep> {
  const previous = await readOwnerLane(round, lane);
  if (previous?.state === "handled")
    return { state: "complete", reason: "owner_revoked", closeAs: lane };
  if (previous?.state !== "sending" && previous?.state !== "uncertain") return "next";
  return laneTimedOut(previous, round) ? "stop" : { state: "held", reason: "owner_revoked" };
}

/** Whether an owner whose binding still cannot be reached 15 minutes after receipt (or with
 * no receipt time) was recorded dead: it never received the source. Recorded once under the
 * lease fence, which prevents repeated error logs and exposes it to explain_routing. */
async function endUnreachableOwner(round: Round, offer: RoutingOffer): Promise<boolean> {
  const { item, now, received } = round;
  if (item.receivedAt !== null && now < received + OWNER_SETTLE_MS) return false;
  if (ready(offer.adapter, transportFor(round.env, round.runtime))) return false;
  const operationId = await routingOperationId(item.rawKey, offer.lane);
  return (
    (await recordOwnerDead(round, offer, operationId, "owner_unavailable_timeout", now)) === "dead"
  );
}

/** An owner that the source matched; none when it is no longer adopted. */
interface AskedOwner {
  candidate: ShadowCandidate;
  owner: DispatchConfiguration["owners"][number] | undefined;
}

/** What the state of an owner's lane after its offer leads to. */
async function stepAfter(round: Round, offer: RoutingOffer, state: LaneState): Promise<OwnerStep> {
  // An owner that handled the mail closes it (ADR 0017 item 7).
  if (state === "handled") return { state: "complete", reason: null, closeAs: offer.lane };
  // Guaranteed no-effect terminal outcomes continue to any subsequent exclusive owner and
  // then fall through to ordinary routing.
  if (state === "not_applicable" || state === "rejected" || state === "dead") return "next";
  if (state === "held" && (await endUnreachableOwner(round, offer))) return "next";
  const lane = await readOwnerLane(round, offer.lane);
  if (lane && laneTimedOut(lane, round)) {
    await markOwnerSettleTimeout(round.db, lane, round.now);
    return "stop";
  }
  return { state: "waiting", reason: state === "uncertain" ? "owner_uncertain" : "owner_pending" };
}

/** Offers the source to the owners of one priority at once. */
async function offerToGroup(round: Round, group: readonly AskedOwner[]): Promise<OwnerStep> {
  const offers = group.flatMap(({ candidate, owner }) =>
    owner ? [ownerOffer(round.item, candidate, owner)] : [],
  );
  // One that is no longer adopted is alone in its group.
  if (!offers.length) return passRevokedOwner(round, `owner:${group[0]!.candidate.pluginId}`);
  const states = await attemptOffers(round, offers);
  const steps: OwnerStep[] = [];
  for (const [index, offer] of offers.entries())
    // oxlint-disable-next-line no-await-in-loop -- A few reads of lanes that did not end.
    steps.push(await stepAfter(round, offer, states[index]!));
  const decisions = steps.filter((step) => typeof step === "object");
  // The first by ID closes the mail if several handled it. An owner whose answer is out past
  // its time ends the offers, and one that may still answer holds the mail (`blockingClaim`).
  return (
    decisions.find(({ state }) => state === "complete") ??
    steps.find((step) => step === "stop") ??
    decisions.find(({ reason }) => reason === "owner_uncertain") ??
    decisions[0] ??
    "next"
  );
}

/** Offers the source to its exclusive owners in the order of their priority. Null when none
 * of them ends the routing. */
async function offerToOwners(
  round: Round,
  candidates: readonly ShadowCandidate[],
): Promise<JobDecision | null> {
  const asked = candidates
    .filter(({ mode }) => mode === "exclusive")
    .map((candidate) => ({
      candidate,
      // Only an enabled adoption has an owner.
      owner: round.config.owners.find((entry) => entry.pluginId === candidate.pluginId),
    }));
  for (const group of priorityGroups(asked)) {
    // oxlint-disable-next-line no-await-in-loop -- Only the owners of one priority may act before the next ones or the fallback.
    const step = await offerToGroup(round, group);
    if (step === "stop") {
      // oxlint-disable-next-line no-await-in-loop -- Once: it ends the loop.
      await endPassedOver(round.db, round.item.rawKey, round.now).run();
      break;
    }
    if (step !== "next") return step;
  }
  return null;
}

/** A removed matcher cannot bypass an old handled or active in-flight claim. */
async function blockingClaim({ db, item, now, received }: Round): Promise<JobDecision | null> {
  const blocking = await db
    .prepare(`SELECT state,lane FROM routing_dispatch_outbox WHERE raw_key=?
    AND (state='handled'
      OR (state IN ('sending','uncertain')
        AND COALESCE(failure_code,'')!='reconciliation_exhausted'
        AND ?<MAX(created_at,?)+?)) ORDER BY state='handled' DESC LIMIT 1`)
    .bind(item.rawKey, now, received, OWNER_SETTLE_MS)
    .first<{ state: string; lane: string }>();
  if (!blocking) return null;
  return {
    state: blocking.state === "handled" ? "complete" : "held",
    reason: "prior_owner_claim",
    closeAs:
      blocking.state === "handled" && blocking.lane.startsWith("owner:") ? blocking.lane : null,
  };
}

/** Whether the source was received before the configured cutoff, and so is never notified: a
 * new cutoff does not notify the backlog held while there was none. Owners and the
 * rules come first, so an ignore rule still decides such mail (ADR 0017 item 17); any
 * other decision, a rule's notify included, and a hold that only a notification or
 * a rule would wait out, is left for the sweep and never closed, with no classifier
 * call. An unknown receipt time cannot be shown to be after the cutoff. */
const isBeforeCutoff = ({ config, item }: Round): boolean =>
  beforeNotifyCutoff(config, item.receivedAt);
const BEFORE_CUTOFF: JobDecision = {
  state: "ignored",
  reason: "received_before_cutoff",
  outcome: "leave",
};

/** Decides with what `needs` names beside the message's own headers. An original that
 * cannot be read for it holds the mail. */
async function evaluateWith(
  { env, config, item, now }: Round,
  needs: FieldNeeds,
): Promise<{ decision: ShadowDecision; item: RoutingDispatchSource } | { held: string }> {
  let metadata: RoutingMetadata;
  try {
    metadata = await neededMetadata(env, item, needs, now);
  } catch (error) {
    if (!(error instanceof AuthDomainUnavailableError)) throw error;
    return { held: "auth_domain_unavailable" };
  }
  const decision = config.router.evaluate(metadata, "live", routingReceivedAt(item.receivedAt));
  // The item that comes back keeps what was read, so that an offer does not read it again.
  return decision.status === "shadow"
    ? { decision, item: { ...item, metadata } }
    : { held: "invalid_metadata" };
}

/** What the rules decided; `unknown` when they left it to the classifier. */
function ruleResolution({ fallback }: ShadowDecision): RoutingFallback {
  return fallback.outcome === "notify"
    ? {
        outcome: "notify",
        category: fallback.category ?? null,
        urgent: fallback.urgent ?? false,
        evidenceCode: "static_rule",
      }
    : {
        // `unresolved` without a classifier has no decision.
        outcome: fallback.outcome === "unresolved" ? "unknown" : fallback.outcome,
        category: null,
        urgent: false,
        evidenceCode: "static_rule",
        ...(fallback.spam === true ? { spam: true as const } : {}),
      };
}

/** The decision of a source that is not notified. */
function unnotified(resolution: RoutingFallback, ruleId: string | null): JobDecision {
  const { outcome, evidenceCode, senderNote } = resolution;
  const spamAnswer = resolution.spam === true && evidenceCode === SPAM_EVIDENCE;
  const allowedByNote = senderNote !== undefined && evidenceCode.startsWith(NOTE_IGNORE_PREFIX);
  return {
    state: outcome === "unknown" ? "held" : "ignored",
    reason: evidenceCode,
    ruleId,
    outcome,
    // An ignore rule closes the mail, and so does a classifier ignore a sender note
    // allowed or a spam answer the switch allowed; an ignore fallback closes nothing
    // (ADR 0017 items 7 and 12, ADR 0021 decision 5).
    closeAs:
      outcome !== "ignore"
        ? null
        : ruleId !== null && evidenceCode === "static_rule"
          ? `rule:${ruleId}`
          : allowedByNote || spamAnswer
            ? "model"
            : null,
    closeNote: senderNote !== undefined ? `sender note ${senderNote}` : spamAnswer ? "spam" : null,
    spam: outcome === "unknown" ? null : resolution.spam === true,
  };
}

/** The decision that a copy of the message makes for this one, or null when it notifies.
 * The same message may have reached fumi at another address too (docs/copy-grouping.md).
 * It is notified once: not after an owner handled a copy or a copy notified, and while a
 * copy's offer has no answer this mail waits for it, at most 15 minutes after receipt. */
async function copyDecision(
  { env, item, now, received }: Round,
  spam: boolean,
): Promise<JobDecision | null> {
  const copy = await routedCopy(env, item, now < received + OWNER_SETTLE_MS, now);
  if (!copy) return null;
  if (copy.status === "open")
    return { state: "waiting", reason: "copy_pending", outcome: "notify", spam };
  const handled = copy.status === "handled";
  return {
    state: "ignored",
    reason: handled ? COPY_HANDLED_EVIDENCE : COPY_NOTIFIED_EVIDENCE,
    // The owner that handled the copy closes this mail too, as the message it took needs
    // nothing more; a notified message is still owed.
    outcome: handled ? "ignore" : "leave",
    closeAs: handled ? copy.lane : null,
    spam,
  };
}

/** What `decide` found and decided. */
interface Decided {
  decision: JobDecision;
  /** Whether the source's notification had left fumi before. */
  sent: boolean;
}

async function decide(round: Round): Promise<Decided> {
  const { sent, prior, timedOutOwner } = await readPrior(round);
  const decided = (decision: JobDecision) => ({ decision, sent: sent !== null });
  if (prior) return decided(priorDecision(prior, sent));
  if (sent) return decided(sentDecision(sent));
  if (timedOutOwner) {
    await markOwnerSettleTimeout(round.db, timedOutOwner, round.now);
    await endPassedOver(round.db, round.item.rawKey, round.now).run();
  }
  return decided(await decideUnsent(round, timedOutOwner !== undefined));
}

/** Decides a source that was never notified. */
async function decideUnsent(round: Round, ownerTimedOut: boolean): Promise<JobDecision> {
  const { db, config, runtime } = round;
  const { needs } = config.router;
  // A MIME failure's fixed classification skips the rules and the classifier. Only what the
  // owners' matches name is read before they are asked; the rules' fields follow below.
  const first = round.item.basis === "failed" ? null : await evaluateWith(round, needs.exclusive);
  // Before the cutoff too: that ends only what no owner takes.
  if (first && "held" in first) return { state: "held", reason: first.held };
  const item = first?.item ?? round.item;
  const matched = first?.decision ?? null;
  // An SMS is offered only to owners whose manifest reads `channel` (the router leaves
  // the rest out), and only when its line is known (ADR 0014).
  // A failed source has no metadata to match, but an owner offer that already left fumi
  // at ingress (ADR 0012) keeps retrying its frozen body before the failure is notified.
  // A timed-out uncertain/sent owner skips subsequent exclusive owners so we never
  // double-consume a single-use token, while still falling through to ordinary rules.
  const candidates = ownerTimedOut
    ? []
    : !matched
      ? await ingressOwnerCandidates(db, item.rawKey)
      : item.basis === "sms" && !item.envelope
        ? []
        : matched.candidates;
  const claimed =
    (await offerToOwners({ ...round, item }, candidates)) ?? (await blockingClaim(round));
  if (claimed) return claimed;
  // Owners remain independent of notifications. Without a cutoff, unmatched mail is
  // held before classification.
  if (config.stored.notifyReceivedAfter === null || !runtime.notification)
    return { state: "held", reason: "notification_not_configured" };
  const beforeCutoff = isBeforeCutoff(round);
  let resolution: RoutingFallback;
  // A decision the classifier resolves, and a fixed failure notification, have no rule.
  let ruleId: string | null = null;
  if (!matched) resolution = FAILURE_RESOLUTION;
  else {
    // Read only after the owners and the cutoff checks, so an unreadable original holds only
    // the rules' decision.
    const ruled = await evaluateWith({ ...round, item }, needs.rules);
    if ("held" in ruled)
      return beforeCutoff ? BEFORE_CUTOFF : { state: "held", reason: ruled.held };
    const { decision } = ruled;
    const unresolved = decision.fallback.outcome === "unresolved";
    if (decision.fallback.outcome !== "unresolved") ruleId = decision.fallback.ruleId;
    resolution =
      unresolved && !beforeCutoff && runtime.resolveFallback
        ? v.parse(
            fallbackSchema,
            await boundedCallback(runtime.resolveFallback(item, decision), 45_000),
          )
        : ruleResolution(decision);
  }
  if (beforeCutoff && resolution.outcome !== "ignore") return BEFORE_CUTOFF;
  if (resolution.outcome !== "notify") return unnotified(resolution, ruleId);
  // Urgent spam is notified, flagged (ADR 0021 decision 5).
  const spam = resolution.spam === true;
  const copied = hasCopies(item) ? await copyDecision(round, spam) : null;
  const { category, urgent, evidenceCode } = resolution;
  return (
    copied ?? {
      state: "complete",
      reason: null,
      outcome: "notify",
      spam,
      notification: { category, urgent, evidenceCode, ruleId },
    }
  );
}

/** Routes a source that the turn holds under its job lease, and records what was decided. */
export async function routeSource(turn: RoutingTurn, item: RoutingDispatchSource): Promise<void> {
  const now = turn.runtime.now?.() ?? Date.now();
  const round = { ...turn, item, now, received: receivedTime(item) };
  const { decision, sent } = await decide(round);
  if (await recordDecision(turn, item, now, decision, sent))
    await turn.runtime.notification?.send(turn.env, turn.config, item.rawKey, turn.runtime);
}
