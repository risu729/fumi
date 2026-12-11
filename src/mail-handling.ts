// How fumi handled one mail, for the web client's mail page (docs/web-client.md,
// "Handling"): the evidence `explain_routing` reads, put in the page's terms. Read only
// under `mail:routing`, because it shows the private rule expressions.
import * as v from "valibot";
import { MailReadError, type MailReadEnvironment } from "./mail-read.ts";
import { boundedObjectText, sha256Hex } from "./model-request.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";
import { ROUTING_POLICY_KEY, routingPolicyConfigSchema } from "./routing-policy.ts";
import { routingEvidence } from "./routing-rules.ts";
import type { MailHandling, MailHandlingLane } from "./web-context.ts";

/** The policy object is read whole to hash it, as the classifier does. */
const POLICY_BYTES = 64 * 1024;

/** The classifier policy now in force: its SHA-256 and model, or null when unreadable. */
async function currentPolicy(env: MailReadEnvironment) {
  try {
    const loaded = await boundedObjectText(env.MAIL_ARCHIVE, ROUTING_POLICY_KEY, POLICY_BYTES);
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
type Offer = Evidence["explanation"]["dispatch"]["offers"][number];

function lane(offer: Offer): MailHandlingLane {
  return {
    state: offer.state,
    failure: offer.failure_code,
    attempts: offer.attempts,
    at: offer.updated_at,
    category: offer.category,
    urgent: offer.urgent,
    reason: offer.evidence_code,
  };
}

/** Exported for its test: the page's view of `explain_routing`'s evidence. */
export function mailHandling(
  { explanation, sets }: Evidence,
  policy: { sha256: string; model: string | null } | null,
): MailHandling | null {
  const { dispatch, classifications, shadow } = explanation;
  const job = dispatch.job;
  const action = dispatch.offers.find((offer) => offer.lane === "action") ?? null;
  const decided = explanation.decided_by;
  // A rule dispatch decided by, or else one the shadow attributed under the active
  // configuration itself (mail dispatch never handled). A shadow row of another
  // configuration names a rule of that one, not of the active rules.
  const ruleId =
    decided.kind === "rule" &&
    (decided.source === "dispatch" ||
      (decided.configuration_sha256 !== null &&
        decided.configuration_sha256 === sets.active.configurationSha256))
      ? decided.rule_id
      : (job?.rule_id ?? null);
  // The rule as the active configuration has it now. Rules are edited in place, so a
  // decision under another revision may have used another version of it.
  const rules = sets.active.config?.rules;
  const rule = ruleId ? rules?.find((item) => item.id === ruleId) : undefined;
  // A shadow decision under the active configuration's SHA-256 used these very rules.
  const sameRules =
    decided.source === "shadow" ||
    (decided.revision !== null &&
      sets.active.revision !== null &&
      decided.revision === sets.active.revision);
  // What the candidate rules would do, when they are not the active ones.
  const candidate =
    sets.candidate.configurationSha256 !== null &&
    sets.candidate.configurationSha256 !== sets.active.configurationSha256
      ? shadow.find(
          (row) => row.configuration === "candidate" && row.current && row.state === "complete",
        )
      : undefined;
  const handling: MailHandling = {
    job: job && {
      state: job.state,
      reason: job.reason,
      revision: job.revision,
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
              : rules !== undefined || sets.active.status === "absent"
                ? "removed"
                : "unreadable",
          changed: rule !== undefined && !sameRules,
        }
      : null,
    notification: action && lane(action),
    owners: dispatch.offers
      .filter((offer) => offer.lane.startsWith("owner:"))
      .map((offer) => ({
        ...lane(offer),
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
    candidate: candidate
      ? {
          rule: candidate.rule_id,
          outcome: candidate.outcome,
          category: candidate.category,
          owner:
            candidate.plugin_candidates.find((item) => item.mode === "exclusive")?.plugin_id ??
            null,
        }
      : null,
  };
  // Mail no routing ever looked at, such as an imported one.
  return handling.job === null &&
    handling.rule === null &&
    handling.owners.length === 0 &&
    handling.notification === null &&
    handling.classifications.length === 0 &&
    handling.candidate === null
    ? null
    : handling;
}

/**
 * How fumi handled the mail `id`, or null without `mail:routing`, for mail no routing
 * looked at, and when the evidence cannot be read (the rest of the page still shows).
 */
export async function readMailHandling(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
): Promise<MailHandling | null> {
  if (!hasScope(principal, "mail:routing")) return null;
  try {
    // The policy is read beside the evidence; it is used only when the mail has an answer.
    const [evidence, current] = await Promise.all([routingEvidence(env, id), currentPolicy(env)]);
    const policy = evidence.explanation.classifications.length ? current : null;
    return mailHandling(evidence, policy);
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
