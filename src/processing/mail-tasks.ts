/** Does the tasks of the Queue `fumi-mail-tasks` (src/shared/mail-tasks.ts). */
import { settleSend } from "../outbound/outbound-settle.ts";
import { pushFailedSends } from "../push/send-push.ts";
import { logStageError } from "../shared/error-summary.ts";
import { parseMailTask, queueMailTask, type MailTask } from "../shared/mail-tasks.ts";

/** Pushes about what failed. When that fails, it becomes a task of its own with its own tries,
 * so that the work it follows is not done again for it. */
export async function pushFailedSendsOrQueue(env: Env) {
  try {
    return await pushFailedSends(env);
  } catch (error) {
    logStageError("send_failure_push", "deferred", error);
    await queueMailTask(env, { task: "push_failed_sends" }, 60_000);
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
  }
}

/** The pause before a Queue message that failed comes again, so that a short D1 or R2 outage
 * does not use up its tries: 30 seconds, doubling, at most 15 minutes. */
export function retryDelay({ attempts }: Pick<Message, "attempts">): number {
  const attempt = Number.isSafeInteger(attempts) ? Math.max(attempts, 1) : 1;
  return Math.min(30 * 2 ** Math.min(attempt - 1, 5), 900);
}

/** Each message is acknowledged or tried again alone: one that fails holds no other. */
export async function handleMailTasks(batch: MessageBatch, env: Env): Promise<void> {
  await Promise.all(
    batch.messages.map(async (message) => {
      const task = parseMailTask(message.body);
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
        logStageError("mail_task", "deferred", error, { task: task?.task ?? "unknown" });
        message.retry({ delaySeconds: retryDelay(message) });
      }
    }),
  );
}
