/** Does the tasks of the Queue `fumi-mail-tasks` (src/shared/mail-tasks.ts). */
import { settleSend } from "../outbound/outbound-settle.ts";
import { pushFailedSends } from "../push/send-push.ts";
import { auditWholeArchive } from "./archive-recovery.ts";
import { fillAgain, retryStage } from "./mail-stages.ts";
import { logStageError } from "../shared/error-summary.ts";
import { lookAtMessage } from "./message-look.ts";
import { sweepMessages } from "./message-sweep.ts";
import {
  MAIL_TASK_LIMITS,
  parseMailTask,
  queueMailTask,
  type MailTask,
} from "../shared/mail-tasks.ts";

const TASK_LIMITS = {
  /** The pause before a Queue message that failed comes again. It doubles with each try, so that
   * a short D1 or R2 outage does not use up the tries.
   * From: with the 5 retries of `cloudflare.config.ts`, 15 minutes in all. */
  retrySeconds: 30,
  /** The longest of these pauses. From: 30 s doubled five times, rounded down. */
  retryMostSeconds: 15 * 60,
  /** A batch starts no further stage after this long, and queues the rest again.
   * Platform: a consumer is stopped after 15 minutes, and a conversion may take ten. */
  stagesMs: 5 * 60_000,
} as const;

/** Pushes about what failed. When that fails, it becomes a task of its own with its own tries,
 * so that the work it follows is not done again for it. */
export async function pushFailedSendsOrQueue(env: Env) {
  try {
    return await pushFailedSends(env);
  } catch (error) {
    logStageError("send_failure_push", "deferred", error);
    await queueMailTask(env, { task: "push_failed_sends" }, MAIL_TASK_LIMITS.againMs);
    return null;
  }
}

/** Does one task, and answers in how many milliseconds it is to be done again, or null. It
 * throws when it could not be done: Queues then brings the message again. */
async function runMailTask(env: Env, task: MailTask): Promise<number | null> {
  switch (task.task) {
    case "settle_send": {
      const again = await settleSend(env, task.operationId);
      // One that was refused, which no delivery event tells of.
      await pushFailedSendsOrQueue(env);
      return again;
    }
    case "push_failed_sends":
      await pushFailedSends(env);
      return null;
    case "look_at_message":
      return lookAtMessage(env, task.rawKey, task.since);
    case "sweep_messages": {
      const swept = await sweepMessages(env, task.until);
      console.log(JSON.stringify({ event: "message_sweep", ...swept }));
      // Nothing was read or done, so the message of the Queue is tried again.
      if (swept.routing === "invalid_config" || swept.plugins === "invalid_config")
        throw new Error("The routing configuration could not be read");
      return null;
    }
    case "retry_stage":
      return retryStage(env, task);
    case "fill_stage":
      return fillAgain(env, task);
    case "audit_archive":
      await auditWholeArchive(env);
      return null;
  }
}

/** The pause before a Queue message that failed comes again. */
export function retryDelay({ attempts }: Pick<Message, "attempts">): number {
  const attempt = Number.isSafeInteger(attempts) ? Math.max(attempts, 1) : 1;
  return Math.min(TASK_LIMITS.retrySeconds * 2 ** (attempt - 1), TASK_LIMITS.retryMostSeconds);
}

async function handleMailTask(message: Message, task: MailTask | null, env: Env): Promise<void> {
  try {
    // A Worker older than the message may not know it. After its tries it is in the
    // dead letter queue.
    if (!task) throw new Error("Unknown mail task");
    const again = await runMailTask(env, task);
    // A new message: a wait is not a failed try.
    if (again !== null && !(await queueMailTask(env, task, again)))
      throw new Error("The next look was not queued");
    message.ack();
  } catch (error) {
    logStageError("mail_task", "deferred", error, {
      task: task?.task ?? "unknown",
      ...(task && "stage" in task && { stage: task.stage }),
    });
    message.retry({ delaySeconds: retryDelay(message) });
  }
}

/** Each message is acknowledged or tried again alone: one that fails holds no other. */
export async function handleMailTasks(batch: MessageBatch, env: Env): Promise<void> {
  const tasks = batch.messages.map((message) => ({ message, task: parseMailTask(message.body) }));
  const stages = tasks.filter(
    ({ task }) =>
      task && ("stage" in task || task.task === "sweep_messages" || task.task === "audit_archive"),
  );
  await Promise.all([
    ...tasks
      .filter((one) => !stages.includes(one))
      .map(({ message, task }) => handleMailTask(message, task, env)),
    // One after the other: each may hold a whole mail or attachment in memory.
    (async () => {
      const start = Date.now();
      for (const { message, task } of stages)
        // oxlint-disable-next-line no-await-in-loop -- See above.
        if (Date.now() - start < TASK_LIMITS.stagesMs) await handleMailTask(message, task, env);
        // oxlint-disable-next-line no-await-in-loop -- See above.
        else if (task && (await queueMailTask(env, task))) message.ack();
        else message.retry();
    })(),
  ]);
}
