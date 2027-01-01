import * as v from "valibot";
import { FULL_SCAN, closeScan, openScan, requestFullScan } from "../shared/scan-schedule.ts";
import { AuthDomainUnavailableError, routingSignals } from "./routing-auth.ts";
import { routedCopy } from "./routing-copies.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import { PASS_LIMIT, observe, reconcileRoutingDispatch } from "./routing-dispatch-control.ts";
import {
  attemptOffer,
  ownerOffer,
  receivedTime,
  recordOwnerDead,
} from "./routing-dispatch-delivery.ts";
import { INGRESS_LEASE, LEASE, job } from "./routing-dispatch-job.ts";
import {
  MAX_ATTEMPTS,
  OWNER_SETTLE_MS,
  dueRetry,
  expireSignInRows,
  ingressOwnerCandidates,
  markOwnerSettleTimeout,
  ownerLaneUncertainTimedOut,
  routingOperationId,
} from "./routing-dispatch-outbox.ts";
import {
  DISPATCH_SOURCE_SQL,
  FAILED_SOURCE_SQL,
  hasCopies,
  source,
} from "./routing-dispatch-source.ts";
import {
  bindDestinationIdentity,
  boundedCallback,
  ready,
  reasonPattern,
  sleep,
  snapshotRuntime,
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
import type { RoutingTurn } from "./routing-dispatch-delivery.ts";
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

const fallbackSchema = v.strictObject({
  outcome: v.picklist(["notify", "leave", "ignore", "unknown"]),
  category: v.nullable(routingCategorySchema),
  urgent: v.boolean(),
  evidenceCode: v.pipe(v.string(), v.regex(reasonPattern)),
  senderNote: v.optional(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/))),
  spam: v.optional(v.literal(true)),
});

async function routeOne(
  env: RoutingDispatchEnvironment,
  db: D1DatabaseSession,
  config: DispatchConfiguration,
  token: string,
  item: RoutingDispatchSource,
  runtime: RoutingDispatchRuntime,
  budget: { remaining: number },
) {
  const turn: RoutingTurn = { env, db, config, token, runtime, budget };
  const now = runtime.now?.() ?? Date.now();
  const received = receivedTime(item);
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
    const offer = ownerOffer(item, candidate, owner);
    // oxlint-disable-next-line no-await-in-loop -- Only the current exclusive owner may act before fallback.
    const state = await attemptOffer(turn, offer);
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
        turn,
        offer,
        operationId,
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
  const state = await attemptOffer(turn, {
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
    gated: fixed !== FAILURE_RESOLUTION && !legacyOwnerFailure && send.basis !== "frozen",
    ruleId,
  });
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
