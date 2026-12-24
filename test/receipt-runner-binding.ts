import { runReceipt, type StoredMail } from "../src/receipt-runner.ts";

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
        accept: async (mail: StoredMail) => ctx.waitUntil(runReceipt(whole, mail)),
      }),
    } as unknown as Env["RECEIPT_RUNNER"],
  };
  return whole;
}
