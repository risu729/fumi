import { NonRetryableError } from "cloudflare:workflows";
import type { WorkflowStepConfig } from "cloudflare:workers";
import { formatSafeError, safeErrorSummary, safeRawKeyContext } from "../shared/error-summary.ts";

/** What the steps of the mail processing Workflow share: retries and safe failure logs. */
export const retry: WorkflowStepConfig = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};
// The preview step runs before a code push, so it retries briefly; the scheduled fill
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
