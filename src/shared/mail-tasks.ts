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

/** What fumi derives from a stored mail and does again when it failed
 * (src/processing/mail-stages.ts). */
export const MAIL_STAGES = [
  "mail_identity",
  "mail_preview",
  "mail_reply_links",
  "mail_correspondents",
  "content_search",
  "attachment_conversion",
  "mail_bimi",
  "mail_smime",
] as const;
export type MailStage = (typeof MAIL_STAGES)[number];

const time = v.pipe(v.number(), v.safeInteger());
const mailTaskSchema = v.variant("task", [
  /** Looks at a send a while after it was handed to Cloudflare (src/outbound/outbound-settle.ts). */
  v.strictObject({
    task: v.literal("settle_send"),
    operationId: v.pipe(v.string(), v.regex(/^send_[0-9a-f-]{36}$/)),
  }),
  /** Pushes about the sends that failed (src/push/send-push.ts). */
  v.strictObject({ task: v.literal("push_failed_sends") }),
  /** Routes a message again and tries its plugin deliveries again, whichever are due
   * (src/processing/message-look.ts). */
  v.strictObject({
    task: v.literal("look_at_message"),
    /** The key of its original in R2. */
    rawKey: v.pipe(
      v.string(),
      v.regex(/^(ingest|sms)\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\/raw\.(eml|json)$/),
    ),
    /** When the first of these looks was queued: they come further apart as it ages. */
    since: time,
  }),
  /** Looks for messages that have something due but no look of their own, and goes on while it
   * finds some (src/processing/message-sweep.ts). */
  v.strictObject({
    task: v.literal("sweep_messages"),
    /** When the next hourly sweep takes over. */
    until: time,
  }),
  /** Does one stage of one mail again (src/processing/mail-stages.ts). */
  v.strictObject({
    task: v.literal("retry_stage"),
    stage: v.picklist(MAIL_STAGES),
    /** The key of the mail's original in R2. */
    rawKey: v.pipe(v.string(), v.regex(/^ingest\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\/raw\.eml$/)),
    /** When the first of these tries was queued: they come further apart as it ages. */
    since: time,
  }),
  /** Goes on with a stage of many mails that one run of the hourly sweep did not finish. */
  v.strictObject({
    task: v.literal("fill_stage"),
    stage: v.picklist(MAIL_STAGES),
    /** When the next sweep takes over. */
    until: time,
  }),
  /** Goes on with the audit of the whole archive, whose place is in D1
   * (src/processing/archive-recovery.ts). */
  v.strictObject({ task: v.literal("audit_archive") }),
]);
export type MailTask = v.InferOutput<typeof mailTaskSchema>;

/** Optional for the callers that tests run without it; the Worker always has it. */
export interface MailTaskEnvironment {
  MAIL_TASKS?: Pick<Queue<MailTask>, "send">;
}

export const MAIL_TASK_LIMITS = {
  /** Platform: the longest delay that Queues takes. */
  delaySeconds: 24 * 60 * 60,
  /** How long a Queue that does not answer may hold up what queues the task.
   * Choice: the hourly sweep finds what a lost message leaves undone. */
  sendMs: 5_000,
  /** The wait before a task takes up what failed in a request or a Workflow.
   * Choice: what failed a moment ago mostly fails again at once. */
  againMs: 60_000,
  /** How long the tasks that go on with a sweep do so.
   * From: they end before the next hourly one. */
  sweepMs: 50 * 60_000,
} as const;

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
  const delaySeconds = Math.min(
    Math.max(Math.ceil(delayMs / 1000), 0),
    MAIL_TASK_LIMITS.delaySeconds,
  );
  try {
    const sent = env.MAIL_TASKS.send(task, { delaySeconds }).then(() => true);
    if (await withFallbackTimeout(sent, MAIL_TASK_LIMITS.sendMs, () => false)) return true;
    throw new Error("The Queue did not answer in time");
  } catch (error) {
    logStageError("mail_task_send", "deferred", error, { task: task.task });
    return false;
  }
}

/** Looks for messages to route or to give to plugins now, after a change that may affect many:
 * a new rule set, or dispatch that is active again. */
export const queueMessageSweep = (env: MailTaskEnvironment): Promise<boolean> =>
  queueMailTask(env, { task: "sweep_messages", until: Date.now() + MAIL_TASK_LIMITS.sweepMs });

/** Looks at one live message now (src/processing/message-look.ts). */
export const queueMessageLook = (
  env: MailTaskEnvironment,
  rawKey: string,
  delayMs = 0,
): Promise<boolean> =>
  queueMailTask(env, { task: "look_at_message", rawKey, since: Date.now() }, delayMs);
