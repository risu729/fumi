// Routes one source: reads what already happened to it, offers it to the exclusive owners that
// match, decides it by the rules and the classifier, and notifies it. Every way through ends in
// one decision, which is written to the source's job.
import * as v from "valibot";
import { AuthDomainUnavailableError, routingSignals } from "./routing-auth.ts";
import { routedCopy } from "./routing-copies.ts";
import {
  attemptOffer,
  ownerOffer,
  receivedTime,
  recordOwnerDead,
} from "./routing-dispatch-delivery.ts";
import { recordJob } from "./routing-dispatch-job.ts";
import {
  OWNER_SETTLE_MS,
  ingressOwnerCandidates,
  markOwnerSettleTimeout,
  ownerLaneUncertainTimedOut,
  routingOperationId,
} from "./routing-dispatch-outbox.ts";
import { hasCopies } from "./routing-dispatch-source.ts";
import {
  boundedCallback,
  ready,
  reasonPattern,
  transportFor,
} from "./routing-dispatch-transport.ts";
import {
  COPY_HANDLED_EVIDENCE,
  COPY_NOTIFIED_EVIDENCE,
  FAILED_MANIFEST,
  NOTE_IGNORE_PREFIX,
  SPAM_EVIDENCE,
} from "./routing-outcome.ts";
import { routingCategorySchema, routingReceivedAt } from "./routing.ts";
import type { PluginOfferRequest } from "./plugin-offer.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { RoutingOffer, RoutingTurn } from "./routing-dispatch-delivery.ts";
import type { JobDecision } from "./routing-dispatch-job.ts";
import type { Outbox } from "./routing-dispatch-outbox.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type { RoutingFallback } from "./routing-dispatch-transport.ts";
import type { ShadowCandidate, ShadowDecision } from "./routing.ts";

/** The source being routed, with the times its steps compare. */
interface Round extends RoutingTurn {
  item: RoutingDispatchSource;
  now: number;
  /** When the source was received, or 0 when that is unknown. */
  received: number;
}

/** A notification of the source that left fumi at least once. */
type SentNotification = Pick<
  Outbox,
  "payload_json" | "state" | "source_sha256" | "extraction_updated_at" | "manifest_key"
> & { classification: PluginOfferRequest["classification"] };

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
  evidenceCode: "extraction_failed",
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
  const action = await routingOperationId(item.rawKey, "action");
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
  const sentRow = sentRows.results[0] as Omit<SentNotification, "classification"> | undefined;
  const sent: SentNotification | null = sentRow
    ? {
        ...sentRow,
        classification: (JSON.parse(sentRow.payload_json) as PluginOfferRequest).classification,
      }
    : null;
  return {
    sent,
    /** A lane that ended the routing or is still open. */
    prior: priorRows.results[0] as Pick<Outbox, "state" | "lane"> | undefined,
    timedOutOwner: timedOutRows.results[0] as
      | Parameters<typeof markOwnerSettleTimeout>[1]
      | undefined,
    frozen: frozenRows.results[0] as
      | Pick<Outbox, "source_sha256" | "extraction_updated_at">
      | undefined,
  };
}

/** The decision while a lane that ended the routing or is still open stands. */
function priorDecision(
  prior: Pick<Outbox, "state" | "lane">,
  sent: SentNotification | null,
): JobDecision {
  return {
    state: ["handled", "accepted"].includes(prior.state) ? "complete" : "held",
    reason: "prior_routing_outcome",
    // A notification already sent keeps its outcome, whichever lane the read found
    // first; an owner's finished lane has none, and one still open no decision yet.
    outcome: sent || prior.lane === "action" ? "notify" : undefined,
    // An owner whose handled answer came after the attempt (a receipt or a lookup).
    closeAs: prior.state === "handled" && prior.lane.startsWith("owner:") ? prior.lane : null,
    // A sent notification is spam only as the classifier's urgent spam answer (a spam
    // rule never notifies); an action lane not sent yet keeps the flag its decision
    // wrote; otherwise the default: an owner's decision, or none yet.
    spam: sent
      ? sent.classification?.evidenceCode === SPAM_EVIDENCE
      : prior.lane === "action"
        ? "keep"
        : undefined,
  };
}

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

/** Offers the source to one exclusive owner that it matched. */
async function offerToOwner(
  round: Round,
  candidate: ShadowCandidate,
  owner: DispatchConfiguration["owners"][number],
): Promise<OwnerStep> {
  const offer = ownerOffer(round.item, candidate, owner);
  const state = await attemptOffer(round, offer);
  // Fail closed if an unexpected owner result requests policy suppression.
  if (typeof state !== "string")
    return { state: "ignored", reason: state.evidenceCode, outcome: "leave" };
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

/** Offers the source to its exclusive owners in order. Null when none of them ends the
 * routing. */
async function offerToOwners(
  round: Round,
  candidates: readonly ShadowCandidate[],
): Promise<JobDecision | null> {
  for (const candidate of candidates) {
    if (candidate.mode !== "exclusive") continue;
    // Only an enabled adoption has an owner.
    const owner = round.config.owners.find((entry) => entry.pluginId === candidate.pluginId);
    // oxlint-disable-next-line no-await-in-loop -- Only the current exclusive owner may act before the next one or the fallback.
    const step = await (owner
      ? offerToOwner(round, candidate, owner)
      : passRevokedOwner(round, `owner:${candidate.pluginId}`));
    if (step === "stop") break;
    if (step !== "next") return step;
  }
  return null;
}

/** A removed matcher cannot bypass an old handled or active in-flight claim. */
async function blockingClaim({ db, item, now, received }: Round): Promise<JobDecision | null> {
  const blocking = await db
    .prepare(`SELECT state,lane FROM routing_dispatch_outbox WHERE raw_key=? AND lane!='action'
    AND (state='handled'
      OR (state IN ('sending','uncertain')
        AND COALESCE(failure_code,'')!='reconciliation_exhausted'
        AND ?<MAX(created_at,?)+?)) LIMIT 1`)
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
 * new destination does not notify the backlog held while there was none. Owners and the
 * rules come first, so an ignore rule still decides such mail (ADR 0017 item 17); any
 * other decision, a rule's notify included, and a hold that only a notification or
 * a rule would wait out, is left for the sweep and never closed, with no classifier
 * call. A pending notification of such mail is revoked either way. An unknown
 * receipt time cannot be shown to be after the cutoff. */
function isBeforeCutoff({ config, item }: Round): boolean {
  const cutoff = config.artifact.notifyReceivedAfter;
  return (
    cutoff !== undefined &&
    !(item.receivedAt !== null && Date.parse(item.receivedAt) >= Date.parse(cutoff))
  );
}
async function revokeBeforeCutoff({ db, item, now }: Round): Promise<void> {
  await db
    .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code='received_before_cutoff',updated_at=?
      WHERE operation_id=? AND (state IN ('ready','retry')
        OR (state='revoked' AND failure_code='configuration_revoked'))`)
    .bind(now, await routingOperationId(item.rawKey, "action"))
    .run();
}
async function leaveBeforeCutoff(round: Round): Promise<JobDecision> {
  await revokeBeforeCutoff(round);
  return { state: "ignored", reason: "received_before_cutoff", outcome: "leave" };
}

/** The decision a notification was sent with. */
function sentResolution(
  classification: NonNullable<SentNotification["classification"]>,
): RoutingFallback {
  return {
    outcome: "notify",
    category: classification.category,
    urgent: classification.urgent,
    evidenceCode: classification.evidenceCode,
    ...(classification.evidenceCode === SPAM_EVIDENCE ? { spam: true as const } : {}),
  };
}

/** The source that the retry of a sent notification checks. Its body carries nothing read
 * from the extraction, so one written again since changes nothing in it: like a failure
 * notification, the retry then checks only the original bytes. */
function asFirstNotified(
  item: RoutingDispatchSource,
  sent: SentNotification,
): RoutingDispatchSource {
  const extractionChanged =
    sent.extraction_updated_at !== item.extractionUpdatedAt ||
    sent.manifest_key !== item.manifestKey;
  if (sent.source_sha256 !== item.rawSha256 || !extractionChanged) return item;
  return {
    ...item,
    basis: "frozen",
    extractionUpdatedAt: sent.extraction_updated_at,
    manifestKey: sent.manifest_key,
  };
}

/** Decides again with `authDomain` and `dmarc` when a rule names them (ADR 0017 item 9).
 * They are read only after the owners and the destination checks, so an unreadable original
 * holds only the rules' decision. An SMS has none. */
async function decideWithSignals(
  { env, config, item, now }: Round,
  decision: ShadowDecision,
): Promise<{ decision: ShadowDecision } | { held: string }> {
  if (!config.router.readsSignals || item.basis !== "mime") return { decision };
  try {
    const signals = await routingSignals(env, item.rawKey, item.rawSha256, now);
    const decided = config.router.evaluate(
      { ...item.metadata, authDomain: signals.authDomain, dmarc: signals.dmarc },
      "live",
      routingReceivedAt(item.receivedAt),
    );
    return decided.status === "shadow" ? { decision: decided } : { held: "invalid_metadata" };
  } catch (error) {
    if (!(error instanceof AuthDomainUnavailableError)) throw error;
    return { held: "auth_domain_unavailable" };
  }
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
  { env, db, item, now, received }: Round,
  spam: boolean,
): Promise<JobDecision | null> {
  const copy = await routedCopy(env, item, now < received + OWNER_SETTLE_MS, now);
  if (!copy) return null;
  if (copy.status === "open")
    return { state: "waiting", reason: "copy_pending", outcome: "notify", spam };
  const handled = copy.status === "handled";
  const evidence = handled ? COPY_HANDLED_EVIDENCE : COPY_NOTIFIED_EVIDENCE;
  await db
    .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code=?,updated_at=?
      WHERE operation_id=? AND state IN ('ready','retry','revoked')`)
    .bind(evidence, now, await routingOperationId(item.rawKey, "action"))
    .run();
  return {
    state: "ignored",
    reason: evidence,
    // The owner that handled the copy closes this mail too, as the message it took needs
    // nothing more; a notified message is still owed.
    outcome: handled ? "ignore" : "leave",
    closeAs: handled ? copy.lane : null,
    spam,
  };
}

/** Notifies the source, `send` as its notification identifies it. */
async function notify(
  round: Round,
  send: RoutingDispatchSource,
  destination: NonNullable<DispatchConfiguration["artifact"]["destination"]>,
  resolution: RoutingFallback,
  ruleId: string | null,
  gated: boolean,
): Promise<JobDecision> {
  // Urgent spam is notified, flagged (ADR 0021 decision 5).
  const spam = resolution.spam === true;
  const state = await attemptOffer(round, {
    item: send,
    lane: "action",
    targetId: destination.id,
    adapter: destination.adapter,
    // A notification carries no input.
    fields: [],
    payloadExtra: {
      classification: {
        outcome: "review",
        category: resolution.category,
        urgent: resolution.urgent,
        evidenceCode: resolution.evidenceCode,
      },
    },
    resolution,
    gated,
    ruleId,
  });
  // The notification gate decided, not the rule: nothing closes the mail.
  if (typeof state !== "string")
    return { state: "ignored", reason: state.evidenceCode, outcome: "leave", spam };
  if (state === "handled" || state === "accepted")
    return { state: "complete", reason: null, outcome: "notify", spam };
  return {
    state: state === "dead" || state === "rejected" ? "dead" : "waiting",
    reason: "notification_pending",
    outcome: "notify",
    spam,
  };
}

async function decide(round: Round): Promise<JobDecision> {
  const { db, config, runtime, item, now } = round;
  const { sent, prior, timedOutOwner, frozen } = await readPrior(round);
  if (prior) return priorDecision(prior, sent);
  if (timedOutOwner && !sent) await markOwnerSettleTimeout(db, timedOutOwner, now);
  // A MIME failure's fixed classification skips the rules and the classifier. Owners never
  // read authDomain: it is added just before the rules decide, below.
  const matched =
    frozen || item.basis === "failed"
      ? null
      : config.router.evaluate(item.metadata, "live", routingReceivedAt(item.receivedAt));
  if (matched && matched.status !== "shadow") return { state: "held", reason: "invalid_metadata" };
  // An SMS is offered only to owners whose manifest reads `channel` (the router leaves
  // the rest out), and only when its line is known (ADR 0014).
  // A failed source has no metadata to match, but an owner offer that already left fumi
  // at ingress (ADR 0012) keeps retrying its frozen body before the failure is notified.
  // A timed-out uncertain/sent owner skips subsequent exclusive owners so we never
  // double-consume a single-use token, while still falling through to ordinary rules.
  const candidates =
    timedOutOwner || sent
      ? []
      : item.basis === "failed" && !frozen
        ? await ingressOwnerCandidates(db, item.rawKey)
        : !matched || (item.basis === "sms" && !item.envelope)
          ? []
          : matched.candidates;
  const claimed = (await offerToOwners(round, candidates)) ?? (await blockingClaim(round));
  if (claimed) return claimed;
  const beforeCutoff = isBeforeCutoff(round);
  const destination = config.artifact.destination;
  // Owners remain independent of ordinary delivery. Without a destination,
  // unmatched mail is held before classification, gating, or notification IO.
  if (!destination) return { state: "held", reason: "notification_not_configured" };
  let send: RoutingDispatchSource = frozen
    ? {
        ...item,
        basis: "frozen",
        rawSha256: frozen.source_sha256,
        extractionUpdatedAt: frozen.extraction_updated_at,
        manifestKey: FAILED_MANIFEST,
      }
    : item;
  let resolution: RoutingFallback;
  let gated = true;
  // Kept for the web client's list: with the job when the rule ends the routing, with
  // the notification's lane when it sends one. A decision the classifier resolves, and
  // a fixed failure notification, have no rule.
  let ruleId: string | null = null;
  if (sent?.classification && sent.state === "retry" && !frozen && !beforeCutoff) {
    // A notification that already left fumi and still has a retry keeps its own decision:
    // rules, a classifier policy or an answer that changed since decide nothing about it.
    // Otherwise the retry would conflict with the frozen body, or never be claimed, and the
    // notification would be lost (ADR 0020 decision 3). The cutoff above still applies, and
    // so does the end of a policy ignore, which revoked the row.
    resolution = sentResolution(sent.classification);
    send = asFirstNotified(item, sent);
    // A pre-deploy `owner_failed` notification still retrying was written with empty
    // `grant_fields_json` and bypassed the notification gate; keep retrying it unchanged.
    gated = send.basis !== "frozen" && resolution.evidenceCode !== "owner_failed";
  } else if (!matched) {
    resolution = FAILURE_RESOLUTION;
    gated = false;
  } else {
    const ruled = await decideWithSignals(round, matched);
    if ("held" in ruled)
      return beforeCutoff ? leaveBeforeCutoff(round) : { state: "held", reason: ruled.held };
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
  if (beforeCutoff) {
    if (resolution.outcome !== "ignore") return leaveBeforeCutoff(round);
    await revokeBeforeCutoff(round);
  }
  if (resolution.outcome !== "notify") return unnotified(resolution, ruleId);
  const copied = hasCopies(send) ? await copyDecision(round, resolution.spam === true) : null;
  return copied ?? notify(round, send, destination, resolution, ruleId, gated);
}

/** Routes a source that the turn holds under its job lease, and records what was decided. */
export async function routeSource(turn: RoutingTurn, item: RoutingDispatchSource): Promise<void> {
  const now = turn.runtime.now?.() ?? Date.now();
  const round = { ...turn, item, now, received: receivedTime(item) };
  await recordJob(turn, item, now, await decide(round));
}
