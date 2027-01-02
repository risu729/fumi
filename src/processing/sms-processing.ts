// An SMS in the processing Workflow (#788, docs/processing-workflows.md#sms): routed and
// notified at once, as a mail is, without what only mail has. Its row is complete when it is
// stored, so it needs no job in the processing ledger: the scheduled routing pass takes an
// SMS whose Workflow never ran.
import type { WorkflowStep } from "cloudflare:workers";
import * as v from "valibot";
import { givePostRouting } from "../plugins/post-routing.ts";
import { routingRuntime } from "../plugins/routing-runtime.ts";
import { dispatchRoutingSource } from "../routing/routing-dispatch.ts";
import { logStageError } from "../shared/error-summary.ts";
import { logDeferred, redacted, retry, shown } from "./mail-steps.ts";
import { lookStep } from "./message-look.ts";
import { createInstances } from "./processing-jobs.ts";
import {
  MAIL_TASK_LIMITS,
  type MailTaskEnvironment,
  queueMessageLook,
} from "../shared/mail-tasks.ts";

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
 * failed. False when that look could not be queued either. */
export async function startSmsProcessing(
  env: SmsProcessingEnvironment,
  rawKey: string,
): Promise<boolean> {
  try {
    const batch = await createInstances(env.MAIL_PROCESSING, [
      { id: smsInstanceId(rawKey), params: { rawKey, pipelineVersion: SMS_PIPELINE_VERSION } },
    ]);
    // 10405: an earlier start created it.
    if (batch.created.length === 0 && !batch.errors.some((error) => error.code === 10405))
      throw Object.assign(new Error("SMS processing creation was not acknowledged"), {
        code: batch.errors[0]?.code,
      });
    return true;
  } catch (error) {
    logStageError("sms_processing_dispatch", "deferred", error);
    return queueMessageLook(env, rawKey, MAIL_TASK_LIMITS.againMs);
  }
}

/** Answers whether every observer that wants the SMS has it. */
async function giveToObservers(env: Env, step: WorkflowStep, rawKey: string): Promise<boolean> {
  try {
    const { status } = await step.do("copy-observers-v1", { ...retry, timeout: "1 minute" }, () =>
      redacted("copy-observers-v1", rawKey, () => givePostRouting(env, rawKey)),
    );
    return status !== "owner_pending";
  } catch (error) {
    logDeferred("mail_observers", rawKey, error);
    return false;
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
  // Once, after its owners: a look goes on with an SMS whose owner has not answered.
  const given = await giveToObservers(env, step, rawKey);
  await lookStep(env, step, rawKey, given ? routed : null);
  return { status: routed === null ? "deferred" : "routed" };
}
