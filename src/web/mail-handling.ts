// How fumi handled one mail or SMS, for the web client's page of it (docs/web-client.md,
// "Handling"): the evidence `explain_routing` reads, put in the page's terms. Read only
// under `mail:routing`, because it shows the private rule expressions.
import * as v from "valibot";
import { MailReadError } from "../shared/mail-read-error.ts";
import type { MailReadEnvironment } from "../shared/mail-record.ts";
import { sha256Hex } from "../shared/model-request.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";
import { loadRoutingPolicy, routingPolicyConfigSchema } from "../routing/routing-policy.ts";
import { TAYORI_WEBHOOK_PLUGIN } from "../routing/builtin-plugins.ts";
import { routingEvidence } from "../routing/routing-rules.ts";
import type { MailHandling, MailHandlingLane } from "./web-context.ts";

/** The classifier policy now in force: its SHA-256 and model, or null when unreadable. */
async function currentPolicy(env: MailReadEnvironment) {
  try {
    const loaded = await loadRoutingPolicy(env);
    if (!loaded) return null;
    let model: string | null = null;
    try {
      const config = v.safeParse(routingPolicyConfigSchema, JSON.parse(loaded.input.text));
      if (config.success) model = config.output.model;
    } catch {
      // An invalid policy still has a hash: no answer was given under it.
    }
    return { sha256: await sha256Hex(loaded.input.bytes), model };
  } catch {
    return null;
  }
}

type Evidence = Awaited<ReturnType<typeof routingEvidence>>;
type Delivery = Evidence["explanation"]["dispatch"]["deliveries"][number];

const notificationLane = (delivery: Delivery): MailHandlingLane => ({
  state: delivery.state,
  // All that a webhook's answer says.
  failure: delivery.state === "handled" ? "http_acceptance_only" : delivery.failure_code,
  attempts: delivery.attempts,
  at: delivery.updated_at,
  category: delivery.category,
  urgent: delivery.urgent,
  reason: delivery.evidence_code,
});

/** Exported for its test: the page's view of `explain_routing`'s evidence. */
export function mailHandling(
  { explanation, ruleSet }: Evidence,
  policy: { sha256: string; model: string | null } | null,
): MailHandling | null {
  const { dispatch, classifications } = explanation;
  const job = dispatch.job;
  const notification =
    dispatch.deliveries.find((delivery) => delivery.plugin_id === TAYORI_WEBHOOK_PLUGIN) ?? null;
  const decided = explanation.decided_by;
  const ruleId = decided.kind === "rule" ? decided.rule_id : (job?.rule_id ?? null);
  // The rule as the newest rule set has it now. A decision under another rule set may
  // have used another version of it.
  const rules = ruleSet.config?.rules;
  const rule = ruleId ? rules?.find((item) => item.id === ruleId) : undefined;
  // A later run can keep an earlier notification. Compare the rule with the revision
  // recorded beside its ID, which can then differ from the last run's revision.
  const revision = notification?.rule_id === ruleId ? notification.revision : decided.revision;
  const newest = ruleSet.stored?.id ?? null;
  const handling: MailHandling = {
    job: job && {
      state: job.state,
      outcome: job.outcome,
      reason: job.reason,
      revision: job.revision,
      newestRevision: newest,
      at: job.updated_at,
    },
    rule: ruleId
      ? {
          id: ruleId,
          label: rule?.label ?? null,
          match: rule?.match ?? null,
          outcome: rule?.outcome ?? null,
          category: rule?.category ?? null,
          urgent: rule?.urgent === true,
          // No active configuration at all has no rules either.
          found:
            rule !== undefined
              ? "configured"
              : rules !== undefined || ruleSet.status === "absent"
                ? "removed"
                : "unreadable",
          ruleSets:
            rule !== undefined && revision !== null && newest !== null && revision !== newest
              ? { decided: revision, newest }
              : null,
        }
      : null,
    notification: notification && notificationLane(notification),
    owners: dispatch.offers.map((offer) => ({
      state: offer.state,
      failure: offer.failure_code,
      attempts: offer.attempts,
      at: offer.updated_at,
      category: null,
      urgent: null,
      reason: null,
      id: offer.lane.slice("owner:".length),
      version: offer.manifest_version,
    })),
    classifications: classifications.map((row) => {
      const current = policy === null ? null : row.policy_sha256 === policy.sha256;
      return {
        policy: row.policy_sha256.slice(0, 8),
        current,
        model: current ? (policy?.model ?? null) : null,
        state: row.state,
        outcome: row.outcome,
        category: row.category,
        urgent: row.urgent,
        reason: row.evidence_code,
        hold: row.failure_code,
        at: row.updated_at,
      };
    }),
  };
  // Mail no routing ever looked at, such as an imported one, or an SMS it has yet to reach.
  return handling.job === null &&
    handling.rule === null &&
    handling.owners.length === 0 &&
    handling.notification === null &&
    handling.classifications.length === 0
    ? null
    : handling;
}

/**
 * How fumi handled the mail or SMS `id`, or null without `mail:routing` and for one
 * no routing looked at. Rejects when there is none (`MailReadError`) or the evidence cannot be read.
 */
export async function readHandling(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
): Promise<MailHandling | null> {
  if (!hasScope(principal, "mail:routing")) return null;
  // The policy is read beside the evidence; it is used only when there is an answer.
  const [evidence, current] = await Promise.all([routingEvidence(env, id), currentPolicy(env)]);
  const policy = evidence.explanation.classifications.length ? current : null;
  return mailHandling(evidence, policy);
}

/**
 * The same beside a mail's sender details: null also when the evidence cannot be read,
 * since the rest still shows.
 */
export async function readMailHandling(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
): Promise<MailHandling | null> {
  try {
    return await readHandling(env, principal, id);
  } catch (error) {
    // No such mail: the page says so itself.
    if (error instanceof MailReadError) return null;
    // The page shows without it; the log gets the error's name, never a row or SQL.
    console.error(
      JSON.stringify({
        event: "web_mail_handling_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return null;
  }
}
