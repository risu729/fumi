// An SMS in the processing Workflow (#788, docs/processing-workflows.md#sms): routed and
// notified at once, as a mail is, without what only mail has. Its row is complete when it is
// stored, so it needs no job in the processing ledger: the scheduled routing pass takes an
// SMS whose Workflow never ran.
import type { WorkflowStep } from "cloudflare:workers";
import * as v from "valibot";
import { routingRuntime } from "../plugins/routing-runtime.ts";
import { dispatchRoutingSource } from "../routing/routing-dispatch.ts";
import { logStageError } from "../shared/error-summary.ts";
import { logDeferred, retry, shown } from "./mail-steps.ts";
import { lookStep } from "./message-look.ts";
import { createInstances } from "./processing-jobs.ts";
import { type MailTaskEnvironment, queueMessageLook } from "../shared/mail-tasks.ts";

const SMS_PIPELINE_VERSION = "sms-v1";
const SMS_KEY =
  /^sms\/(\d{4}-\d{2}-\d{2})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/raw\.json$/;

const smsParamsSchema = v.object({
  rawKey: v.pipe(v.string(), v.regex(SMS_KEY)),
  pipelineVersion: v.literal(SMS_PIPELINE_VERSION),
});
export type SmsProcessingParams = v.InferOutput<typeof smsParamsSchema>;

/** One instance for each SMS, so that a second start of it does nothing. */
export function smsInstanceId(rawKey: string): string {
  const [, day, uuid] = SMS_KEY.exec(rawKey) ?? [];
  if (!day || !uuid) throw new Error("Invalid SMS key");
  return `${SMS_PIPELINE_VERSION}-${day}-${uuid}`;
}

export function parseSmsParams(value: unknown): SmsProcessingParams | null {
  const params = v.safeParse(smsParamsSchema, value);
  return params.success ? params.output : null;
}

interface SmsProcessingEnvironment extends MailTaskEnvironment {
  MAIL_PROCESSING: Pick<Workflow<SmsProcessingParams>, "createBatch">;
}

/** Starts the Workflow of a stored SMS. Never rejects: a look routes an SMS whose start
 * failed. */
export async function startSmsProcessing(
  env: SmsProcessingEnvironment,
  rawKey: string,
): Promise<void> {
  try {
    const batch = await createInstances(env.MAIL_PROCESSING, [
      { id: smsInstanceId(rawKey), params: { rawKey, pipelineVersion: SMS_PIPELINE_VERSION } },
    ]);
    // 10405: an earlier start created it.
    if (batch.created.length === 0 && !batch.errors.some((error) => error.code === 10405))
      throw Object.assign(new Error("SMS processing creation was not acknowledged"), {
        code: batch.errors[0]?.code,
      });
  } catch (error) {
    logStageError("sms_processing_dispatch", "deferred", error);
    await queueMessageLook(env, rawKey, 60_000);
  }
}

/** The steps of one SMS. What is left undone is looked at again, as for a mail. */
export async function processSms(env: Env, step: WorkflowStep, rawKey: string) {
  let routed: Awaited<ReturnType<typeof dispatchRoutingSource>>["status"] | null = null;
  try {
    ({ status: routed } = await step.do(
      "dispatch-routing-v1",
      { ...retry, timeout: "3 minutes" },
      () =>
        shown(env, "dispatch-routing-v1", rawKey, () =>
          dispatchRoutingSource(env, rawKey, routingRuntime(env)),
        ),
    ));
  } catch (error) {
    logDeferred("routing_dispatch", rawKey, error);
  }
  await lookStep(env, step, rawKey, routed);
  return { status: routed === null ? "deferred" : "routed" };
}
