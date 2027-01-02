import { NonRetryableError } from "cloudflare:workflows";
import type { WorkflowStepConfig } from "cloudflare:workers";
import { notifyMailLive } from "../mail/mail-live.ts";
import type { MailLiveEnvironment } from "../mail/mail-live.ts";
import { formatSafeError, safeErrorSummary, safeRawKeyContext } from "../shared/error-summary.ts";

/** What the steps of the processing and enrichment Workflows share: retries and safe failure logs. */
// Choice: the retries take about five minutes, so a short D1 or R2 outage passes unnoticed.
// Measured 2027-01-02: a week of 548 mails needed one retry, and the slowest took 21 s in all.
export const retry: WorkflowStepConfig = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};
// Choice: a routing pass asks the classifier and the owners one after the other, so it gets three
// times the time of a step that only reads and writes. What it has recorded is not done again.
export const routingRetry: WorkflowStepConfig = { ...retry, timeout: "3 minutes" };
// Choice: the preview step runs before a code push, so it retries briefly; the scheduled fill
// builds what it leaves.
export const previewRetry: WorkflowStepConfig = {
  retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

// Service errors may contain SQL parameters or object metadata. Persist/log only
// safe structured diagnostics (`safeErrorSummary`) in Workflows, while its engine owns
// retries and checkpoints (#816). A NonRetryableError carries only a fixed message and
// marks an outcome that no retry of this attempt can change, so it passes through and
// skips the retries.
export async function redacted<T>(
  step: string,
  rawKey: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof NonRetryableError) throw error;
    const summary = safeErrorSummary(error);
    console.error(
      JSON.stringify({
        event: "mail_processing_step",
        step,
        ...safeRawKeyContext(rawKey),
        ...summary,
      }),
    );
    const safe = new Error(formatSafeError("Mail processing step failed", summary));
    if (summary.errorName !== "Error" && summary.errorName !== "NonRetryableError") {
      safe.name = summary.errorName;
    }
    if (summary.errorCode !== undefined) {
      Object.assign(safe, { code: summary.errorCode });
    }
    if (summary.httpStatus !== undefined) {
      Object.assign(safe, { status: summary.httpStatus });
    }
    throw safe;
  }
}

/** A step that writes what the mail list shows: open lists are told once it is written,
 * inside the step, so a replayed Workflow does not tell them again. They are not told of
 * a stage that answers `changed: false`, most often because the head start at receipt
 * (ADR 0029) did its work. */
export function shown<T>(
  env: MailLiveEnvironment,
  step: string,
  rawKey: string,
  operation: () => Promise<T>,
): Promise<T> {
  return redacted(step, rawKey, async () => {
    const result = await operation();
    const unchanged =
      typeof result === "object" &&
      result !== null &&
      "changed" in result &&
      result.changed === false;
    if (!unchanged) await notifyMailLive(env);
    return result;
  });
}

/** Logs a failed step that does not fail the mail's processing. */
export function logDeferred(
  event: string,
  rawKey: string,
  error: unknown,
  status: "deferred" | "failed" = "deferred",
) {
  console.error(
    JSON.stringify({
      event,
      status,
      ...safeRawKeyContext(rawKey),
      ...safeErrorSummary(error),
    }),
  );
}
