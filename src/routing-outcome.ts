/**
 * The four routing outcomes (ADR 0017 item 7) and how records written before them read.
 *
 * - `notify`: the bot is woken now (was `review`).
 * - `leave`: nobody is woken; the inbox sweep reads it.
 * - `ignore`: nothing is owed; routing closes the mail.
 * - `unknown`: no decision yet (was `hold`/`held`); retried.
 */
export type RoutingOutcome = "notify" | "leave" | "ignore" | "unknown";
export const ROUTING_OUTCOMES = ["notify", "leave", "ignore", "unknown"] as const;

/** The evidence code prefix of a classifier `ignore` a sender note allowed (item 12). */
export const NOTE_IGNORE_PREFIX = "model_note_";
/** The evidence code of the classifier's spam answer, left or closed (ADR 0021). */
export const SPAM_EVIDENCE = "model_spam";
/** The evidence code of a notification for mail the classifier could not judge. */
export const CLASSIFICATION_FAILED_EVIDENCE = "classification_failed";
/** The evidence code of a mail whose copy an owner handled, and of one whose copy notified
 * (docs/routing-dispatch.md, "Copies of one message"). */
export const COPY_HANDLED_EVIDENCE = "copy_handled";
export const COPY_NOTIFIED_EVIDENCE = "copy_notified";
/** The `manifest_key` of a failure notification's outbox row: there is no manifest. */
export const FAILED_MANIFEST = "mime-v1:failed";
/**
 * A classifier answer by its ADR 0017 name. Answers saved before it say `review` for
 * `notify` and `hold` for `unknown`; their `ignore`, which always carried
 * `policy_exclusion`, means `leave`, as no sender note allowed closing then. Only an
 * `ignore` whose evidence code names a sender note's reason, or spam (ADR 0021), is
 * `ignore`.
 */
export function classifierOutcome(outcome: string, evidenceCode: string): RoutingOutcome {
  if (outcome === "review" || outcome === "notify") return "notify";
  if (
    outcome === "ignore" &&
    (evidenceCode.startsWith(NOTE_IGNORE_PREFIX) || evidenceCode === SPAM_EVIDENCE)
  )
    return "ignore";
  if (outcome === "ignore" || outcome === "leave") return "leave";
  return "unknown";
}

/**
 * The outcome of a dispatch job that decided without a notification, from
 * `routing_dispatch_jobs.outcome`, or, for a job written before that column, from its
 * state and code: an `ignored` job was closed only by a rule (`static_rule`); the
 * cutoff, the classifier and the notification gate left it.
 */
export function jobOutcome(
  state: string,
  code: string | null,
  stored: string | null,
): RoutingOutcome | null {
  if (stored !== null && (ROUTING_OUTCOMES as readonly string[]).includes(stored))
    return stored as RoutingOutcome;
  if (state === "ignored") return code === "static_rule" ? "ignore" : "leave";
  if (state === "held") return "unknown";
  return null;
}
