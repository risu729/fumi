/**
 * The four routing outcomes (ADR 0017 item 7).
 *
 * - `notify`: the bot is woken now.
 * - `leave`: nobody is woken; the inbox sweep reads it.
 * - `ignore`: nothing is owed; routing closes the mail.
 * - `unknown`: no decision yet; retried.
 */
export type RoutingOutcome = "notify" | "leave" | "ignore" | "unknown";
export const ROUTING_OUTCOMES = ["notify", "leave", "ignore", "unknown"] as const;

/** The evidence code prefix of a classifier `ignore` a sender note allowed (item 12). */
export const NOTE_IGNORE_PREFIX = "model_note_";
/** The evidence code of the classifier's spam answer, left or closed (ADR 0021). */
export const SPAM_EVIDENCE = "model_spam";
/** The evidence code of a notification for mail the classifier could not judge. */
export const CLASSIFICATION_FAILED_EVIDENCE = "classification_failed";
/** The evidence code of a notification for mail whose MIME processing failed (ADR 0007). */
export const EXTRACTION_FAILED_EVIDENCE = "extraction_failed";
/** The evidence code of a mail whose copy an owner handled, and of one whose copy notified
 * (docs/routing-dispatch.md, "Copies of one message"). */
export const COPY_HANDLED_EVIDENCE = "copy_handled";
export const COPY_NOTIFIED_EVIDENCE = "copy_notified";
/** The `manifest_key` of a source whose MIME processing failed: there is no manifest. */
export const FAILED_MANIFEST = "mime-v1:failed";

/** `routing_dispatch_jobs.outcome` as an outcome; null for a job that has none, as one an
 * owner ended or one that died before any decision. */
export const jobOutcome = (stored: string | null): RoutingOutcome | null =>
  ROUTING_OUTCOMES.find((outcome) => outcome === stored) ?? null;
