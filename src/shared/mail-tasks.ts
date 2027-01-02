/**
 * The messages of the Queue `fumi-mail-tasks` ([mail tasks](../../docs/mail-tasks.md)): fumi's
 * own work that is done later or tried again. A message names what to look at, never what to
 * write: the rows in D1 say what is still to be done, so a message that arrives twice, late or
 * not at all changes only when it happens. Cloudflare's delivery events have a Queue of their
 * own (src/outbound/outbound-events.ts), and nothing from outside fumi is sent here.
 */
import * as v from "valibot";
import { withFallbackTimeout } from "./bounded-io.ts";
import { logStageError } from "./error-summary.ts";

const mailTaskSchema = v.variant("task", [
  /** Looks at a send a while after it was handed to Cloudflare (src/outbound/outbound-settle.ts). */
  v.strictObject({
    task: v.literal("settle_send"),
    operationId: v.pipe(v.string(), v.regex(/^send_[0-9a-f-]{36}$/)),
  }),
  /** Pushes about the sends that failed (src/push/send-push.ts). */
  v.strictObject({ task: v.literal("push_failed_sends") }),
]);
export type MailTask = v.InferOutput<typeof mailTaskSchema>;

/** Optional for the callers that tests run without it; the Worker always has it. */
export interface MailTaskEnvironment {
  MAIL_TASKS?: Pick<Queue<MailTask>, "send">;
}

/** The longest delay that Queues takes. */
const MOST_DELAY_SECONDS = 24 * 60 * 60;
/** How long a Queue that does not answer may hold up what queues the task. */
const SEND_TIMEOUT_MS = 5000;

export function parseMailTask(value: unknown): MailTask | null {
  const task = v.safeParse(mailTaskSchema, value);
  return task.success ? task.output : null;
}

/**
 * Has a task done after `delayMs`. Never throws and takes a few seconds at most: D1 and the
 * Queue share no transaction, so what a lost message leaves undone is found by the hourly sweep
 * in any case. False when it is not known to be sent.
 */
export async function queueMailTask(
  env: MailTaskEnvironment,
  task: MailTask,
  delayMs = 0,
): Promise<boolean> {
  if (!env.MAIL_TASKS) return false;
  // Rounded up: a task that comes before its row is due finds nothing to do.
  const delaySeconds = Math.min(Math.max(Math.ceil(delayMs / 1000), 0), MOST_DELAY_SECONDS);
  try {
    const sent = env.MAIL_TASKS.send(task, { delaySeconds }).then(() => true);
    if (await withFallbackTimeout(sent, SEND_TIMEOUT_MS, () => false)) return true;
    throw new Error("The Queue did not answer in time");
  } catch (error) {
    logStageError("mail_task_send", "deferred", error, { task: task.task });
    return false;
  }
}
