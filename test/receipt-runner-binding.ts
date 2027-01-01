import { startProcessingAtReceipt } from "../src/processing/processing-jobs.ts";
import { runReceipt, type StoredMail } from "../src/ingress/receipt-runner.ts";

/**
 * `bindings` with a RECEIPT_RUNNER that runs a mail's head start (ADR 0029) with those same
 * bindings, in the background work of `ctx`: a real object would have the Worker's own
 * bindings, and would go on after the test. The object itself is tested in
 * receipt-runner.test.ts.
 */
export function withReceiptRunner(bindings: Env, ctx: ExecutionContext): Env {
  const whole: Env = {
    ...bindings,
    RECEIPT_RUNNER: {
      getByName: () => ({
        prepare: async () => undefined,
        accept: async (mail: StoredMail) => {
          const started = startProcessingAtReceipt(whole.MAIL_CATALOG, mail.rawKey);
          ctx.waitUntil(
            runReceipt(
              whole,
              mail,
              started.catch(() => null),
            ),
          );
          await started;
        },
      }),
    } as unknown as Env["RECEIPT_RUNNER"],
  };
  return whole;
}
