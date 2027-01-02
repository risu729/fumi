import { NOTE_IGNORE_PREFIX } from "../src/routing/routing-outcome.ts";
import type { MailHandling, MailHandlingLane } from "../src/web/web-context.ts";

type Job = NonNullable<MailHandling["job"]>;
type Answer = MailHandling["classifications"][number];

const actions = new Map([
  ["notify", "Notify the bot now"],
  ["leave", "Leave for routine review"],
  ["ignore", "Skip routine review"],
  ["unresolved", "Ask the classifier"],
  ["unknown", "No decision yet"],
]);

export function ruleAction(outcome: string | null) {
  // A configured rule with no outcome only requests a Web Push.
  return outcome === null ? "Request Web Push only" : (actions.get(outcome) ?? outcome);
}

export function classifierAnswer(row: Answer) {
  if (row.state === "pending") return "Waiting for an answer";
  if (row.state === "held") return "No decision yet";
  return row.outcome ? (actions.get(row.outcome) ?? row.outcome) : "No answer recorded";
}

const jobStates = new Map([
  ["complete", "Routing finished"],
  ["waiting", "Routing in progress"],
  ["held", "Routing on hold"],
  // Only before migration 0086: its notification was given up.
  ["dead", "Routing stopped after a failure"],
  ["ignored", "No bot alert"],
]);

/** The dispatch result does not tell us whether the message is marked Done. */
export function routingResult(job: Job) {
  if (job.outcome === "leave") return "Left for routine review";
  if (job.outcome === "ignore") return "Skipped routine review";
  if (job.outcome === "unknown") return "No decision yet";
  // Even a notify decision can still be waiting, held or have failed.
  return jobStates.get(job.state) ?? job.state;
}

/** The job revision belongs to the last pass, which can be a retry. */
export function rulesUsed(job: Job) {
  const used = `Last run used version ${job.revision} of the routing rules.`;
  if (job.newestRevision === job.revision) return `${used} This is the latest version.`;
  if (job.newestRevision == null) return `${used} Latest version unknown.`;
  return `${used} The latest version is ${job.newestRevision}.`;
}

const notificationStates = new Map([
  ["handled", "Request accepted"],
  ["not_applicable", "Request withdrawn"],
  ["dead", "No more attempts"],
]);

const ownerStates = new Map([
  ["ready", "Queued to send"],
  ["sending", "Sending"],
  ["retry", "Waiting to retry"],
  ["uncertain", "Result unknown"],
  ["handled", "Plugin handled the message"],
  ["not_applicable", "Declined by owner"],
  ["rejected", "Request rejected"],
  ["revoked", "Request withdrawn"],
  ["dead", "No more attempts"],
]);

export function offerState(lane: MailHandlingLane, owner: boolean) {
  if (!owner) {
    if (lane.state !== "pending") return notificationStates.get(lane.state) ?? lane.state;
    if (lane.attempts === 0) return "Queued to send";
    // A try under way has no failure yet.
    return lane.failure === null ? "Sending" : "Waiting to retry";
  }
  // fumi can decline locally without ever asking the plugin.
  if (
    lane.failure === "no_sign_in" ||
    lane.failure === "input_unavailable" ||
    lane.failure === "owner_unavailable_timeout"
  )
    return "Not sent";
  if (lane.failure === "other_owner_handled" || lane.failure === "other_owner_uncertain")
    return "Not asked again";
  return ownerStates.get(lane.state) ?? lane.state;
}

// Explanations of the recorded codes, never guesses about the message or model text.
const reasons = new Map([
  ["static_rule", "A routing rule or default applied."],
  ["model_action_required", "The classifier found something to act on."],
  ["model_valuable_notice", "The classifier flagged an important notice."],
  ["model_policy_exclusion", "The classifier found this outside the alert policy."],
  ["model_security_alert", "The classifier flagged a security alert."],
  ["model_spam", "The classifier flagged possible spam."],
  ["model_uncertain", "The classifier was unsure."],
  ["model_close_unconfirmed", "A second model did not agree to close the message."],
  ["model_close_check_failed", "The second model gave no usable answer about closing the message."],
  ["model_budget_exhausted", "The daily limit for model calls was reached."],
  ["model_http_error", "The model service returned an error."],
  ["model_invalid_or_unavailable", "The model gave no usable answer."],
  ["model_anthropic_exchange_denied", "Claude refused fumi's sign-in."],
  ["model_anthropic_config_invalid", "fumi's sign-in to Claude is set up wrongly."],
  ["model_anthropic_scope_not_allowed", "fumi's sign-in to Claude has a scope it may not use."],
  ["model_anthropic_unavailable", "Claude's sign-in service was unavailable."],
  ["model_unavailable", "The model service was unavailable."],
  ["model_not_configured", "The model connection was not set up."],
  ["model_lease_changed", "The classification attempt was no longer valid."],
  ["model_attempt_held", "No new classification attempt was available."],
  ["classification_failed", "The classifier could not judge the message."],
  ["policy_unavailable", "The classifier policy could not be read."],
  ["policy_disabled", "The classifier was turned off."],
  ["policy_not_configured", "No classifier policy was set."],
  ["invalid_policy", "The classifier policy was invalid."],
  ["policy_or_source_changed", "The policy or message changed during classification."],
  ["body_not_supported", "No supported message body was available."],
  ["body_exceeds_bound", "The text was too large or could not be read."],
  ["html_exceeds_bound", "The HTML or its text was too large or could not be read."],
  ["html_conversion_failed", "The HTML could not be converted to text."],
  ["body_unavailable", "The stored body was unavailable."],
  ["body_changed", "The stored body failed its integrity check."],
  ["auth_domain_unavailable", "Sender authentication could not be checked."],
  ["invalid_metadata", "The message headers could not be used for routing."],
  ["invalid_source", "The stored message could not be verified."],
  ["source_changed", "The message changed during routing."],
  ["processing_unavailable", "fumi could not finish processing this message."],
  ["extraction_failed", "fumi could not extract the message."],
  ["received_before_cutoff", "The receipt time was missing or before the alert cutoff."],
  ["notification_not_configured", "Notifications were turned off."],
  ["notification_pending", "fumi has no confirmation that the request was accepted."],
  ["http_acceptance_only", "HTTP acceptance does not confirm delivery to the bot."],
  ["retryable_error", "The notification service did not confirm acceptance."],
  ["adapter_rejected", "The receiver refused the request."],
  ["sign_in_expired", "The time limit for sending sign-in details expired."],
  ["retry_exhausted", "The retry limit was reached."],
  ["reconciliation_exhausted", "The limit for checking the result was reached."],
  ["outcome_uncertain", "The receiver's result could not be confirmed."],
  ["configuration_revoked", "The routing configuration changed."],
  ["destination_changed", "The notification destination changed."],
  ["credentials_changed", "The receiver's credentials changed."],
  ["interrupted_attempt", "The last attempt was interrupted."],
  ["no_sign_in", "No fresh code or sign-in link was available for this plugin."],
  ["input_unavailable", "fumi could not prepare the input this plugin needs."],
  ["owner_failed", "A plugin failed or did not respond in time."],
  ["owner_settle_timeout", "A plugin did not settle the message within the time limit."],
  ["owner_unavailable_timeout", "A plugin could not be reached within the time limit."],
  ["owner_pending", "Waiting for a plugin to handle the message."],
  ["owner_uncertain", "A plugin's result could not be confirmed."],
  ["owner_handled", "A plugin handled the message before the alert was accepted."],
  ["other_owner_handled", "Another plugin handled the message."],
  ["other_owner_uncertain", "Another plugin may have handled the message."],
  ["owner_declined", "The plugin did not take this message on arrival."],
  ["owner_revoked", "The plugin is no longer enabled."],
  ["prior_owner_claim", "An earlier plugin request took priority."],
  ["prior_routing_outcome", "fumi kept an earlier routing result."],
  ["copy_handled", "A plugin handled another copy of this message."],
  ["copy_notified", "Another copy of this message already notified the bot."],
  ["copy_pending", "Waiting for the result of another copy of this message."],
  ["ingress_held", "Routing paused when the message arrived."],
]);

export function reasonText(code: string | null) {
  if (!code) return null;
  if (code.startsWith(NOTE_IGNORE_PREFIX))
    return `A sender note allowed skipping review for "${code.slice(NOTE_IGNORE_PREFIX.length).replaceAll("_", " ")}".`;
  return reasons.get(code) ?? `Recorded reason code "${code}".`;
}
