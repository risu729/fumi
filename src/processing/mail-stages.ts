/**
 * What fumi derives from a stored mail, and how it is done again when it failed
 * ([mail tasks](../../docs/mail-tasks.md#a-stage-of-a-mail)). The Workflows do each stage once
 * and queue a try of what failed; the hourly sweep does what no try was queued for.
 */
import { CONVERSION_LIMITS } from "../extraction/attachment-conversion-limits.ts";
import { SENDER_CHECK_LIMITS } from "../security/sender-check-limits.ts";
import type { WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { indexMailIdentity, repairMailIdentity } from "../catalog/mail-identity.ts";
import {
  buildMailCorrespondents,
  CORRESPONDENT_LIMITS,
  repairMailCorrespondents,
} from "../mail/mail-correspondents.ts";
import { notifyMailLive } from "../mail/mail-live.ts";
import {
  buildMailReplyLinks,
  REPLY_LINK_LIMITS,
  repairMailReplyLinks,
} from "../mail/mail-reply-links.ts";
import {
  indexContentSearchSource,
  CONTENT_INDEX_LIMITS,
  repairContentSearch,
} from "../search/content-search.ts";
import {
  queueMailTask,
  MAIL_TASK_LIMITS,
  type MailStage,
  type MailTask,
} from "../shared/mail-tasks.ts";
import { buildMailPreview, PREVIEW_LIMITS, repairMailPreviews } from "./mail-preview.ts";
import { logDeferred, previewRetry, redacted } from "./mail-steps.ts";

const MINUTE = 60_000;

export const STAGE_RETRY_LIMITS = {
  /** The least time between two tries; it grows to a tenth of the time since the first.
   * Choice: an OCR item is ready within some minutes, and a host that was down seldom sooner. */
  gapMs: MINUTE,
  /** What still fails then is left to the hourly sweep.
   * Choice: at a tenth of the age, later tries are more than two hours apart. */
  endMs: 24 * 60 * MINUTE,
  /** Between two runs of a fill that is not finished.
   * Choice: leaves the single-threaded database to others in between. The slowest fill ran
   * 55 s on 2027-01-02. */
  fillGapMs: MINUTE / 4,
} as const;

interface Stage {
  /** Does the stage for one mail, when it is not done. True when a list shows what it wrote;
   * `busy` when it could not begin because another run does the same work. */
  one: (env: Env, rawKey: string) => Promise<boolean | "busy">;
  /** When what `one` recorded as failed for now may be tried again; null when nothing is. A
   * stage without it throws, and Queues tries its message again. */
  retryAt?: (env: Env, rawKey: string) => Promise<number | null>;
  /** Does the stage for some of the mails that lack it. `more` when there are probably others,
   * never when nothing could be done. */
  fill: (env: Env) => Promise<{ result: object; more: boolean }>;
}

// The heavy modules are imported when their stage runs (#768).
const conversion = () => import("../extraction/attachment-conversion.ts");
const bimi = () => import("../security/bimi.ts");
const smime = () => import("../security/smime-check.ts");

/** The environment of a conversion, with the search of related mail for a password. */
export async function conversionEnvironment(env: Env) {
  const { resolveAttachmentPasswords } = await import("../extraction/attachment-passwords.ts");
  return {
    ...env,
    resolveAttachmentPasswords: (input: Parameters<typeof resolveAttachmentPasswords>[1]) =>
      resolveAttachmentPasswords(env, input),
  };
}

const STAGES: Record<MailStage, Stage> = {
  mail_identity: {
    one: async (env, rawKey) => (await indexMailIdentity(env, rawKey)) !== "absent",
    fill: async (env) => {
      const result = await repairMailIdentity(env, undefined, undefined, true);
      return { result, more: result.more && result.indexed + result.blocked > 0 };
    },
  },
  mail_preview: {
    one: async (env, rawKey) => (await buildMailPreview(env, rawKey)).changed,
    fill: async (env) => {
      const result = await repairMailPreviews(env, Date.now(), true);
      const { selected, built, missing, sms } = result;
      return {
        result,
        more:
          sms >= PREVIEW_LIMITS.fill || (selected >= PREVIEW_LIMITS.fill && built + missing > 0),
      };
    },
  },
  mail_reply_links: {
    one: async (env, rawKey) => {
      await buildMailReplyLinks(env, rawKey);
      return false;
    },
    fill: async (env) => {
      const result = await repairMailReplyLinks(env, Date.now(), true);
      return { result, more: result.selected >= REPLY_LINK_LIMITS.fill };
    },
  },
  mail_correspondents: {
    one: async (env, rawKey) => {
      await buildMailCorrespondents(env, rawKey);
      return false;
    },
    fill: async (env) => {
      const result = await repairMailCorrespondents(env, Date.now(), true);
      return { result, more: result.selected >= CORRESPONDENT_LIMITS.fill };
    },
  },
  content_search: {
    one: async (env, rawKey) => {
      await indexContentSearchSource(env, rawKey);
      return false;
    },
    fill: async (env) => {
      const result = await repairContentSearch(env, Date.now(), true);
      const { indexed, deferred } = result;
      return { result, more: indexed > 0 && indexed + deferred >= CONTENT_INDEX_LIMITS.repair };
    },
  },
  attachment_conversion: {
    one: async (env, rawKey) => {
      const { ConversionBusy, convertMailAttachments } = await conversion();
      const converting = await conversionEnvironment(env);
      try {
        await convertMailAttachments(converting, rawKey, Date.now(), CONVERSION_LIMITS.retry);
      } catch (error) {
        if (error instanceof ConversionBusy) return "busy";
        throw error;
      }
      // A conversion drops the mail's search document. One that is current is only read.
      try {
        await indexContentSearchSource(env, rawKey);
      } catch (error) {
        logDeferred("content_search_index", rawKey, error);
        // Reading the same object again would not help.
        if (error instanceof NonRetryableError) return false;
        const since = Date.now();
        await queueMailTask(
          env,
          { task: "retry_stage", stage: "content_search", rawKey, since },
          MAIL_TASK_LIMITS.againMs,
        );
      }
      return false;
    },
    retryAt: async (env, rawKey) => (await conversion()).conversionRetryAt(env, rawKey),
    fill: async (env) => {
      const { repairAttachmentConversions } = await conversion();
      const result = await repairAttachmentConversions(await conversionEnvironment(env));
      // The mails whose search documents that dropped.
      if (result.processed > 0) await repairContentSearch(env, Date.now(), true);
      return { result, more: result.busy === true || result.processed >= CONVERSION_LIMITS.repair };
    },
  },
  mail_bimi: {
    one: async (env, rawKey) => {
      const { bimiHasLogo, checkMailBimi } = await bimi();
      return bimiHasLogo(await checkMailBimi(env, rawKey));
    },
    retryAt: async (env, rawKey) => (await bimi()).bimiRetryAt(env.MAIL_CATALOG, rawKey),
    fill: async (env) => {
      const { repairMailBimi } = await bimi();
      const result = await repairMailBimi(env);
      const { checked, failed, backfilled, late } = result;
      const more =
        late === true || backfilled > 0 || checked + failed >= SENDER_CHECK_LIMITS.repair;
      return { result, more };
    },
  },
  mail_smime: {
    one: async (env, rawKey) => (await (await smime()).checkMailSmime(env, rawKey)) !== null,
    retryAt: async (env, rawKey) => (await smime()).smimeRetryAt(env.MAIL_CATALOG, rawKey),
    fill: async (env) => {
      const { repairMailSmime } = await smime();
      const result = await repairMailSmime(env);
      const { checked, failed, backfilled, late } = result;
      const more =
        late === true || backfilled > 0 || checked + failed >= SENDER_CHECK_LIMITS.repair;
      return { result, more };
    },
  },
};

/** Milliseconds until a try that is due at `due`, or null when that is left to the sweep. */
function waitUntil(due: number, since: number, now: number): number | null {
  const age = now - since;
  return age >= STAGE_RETRY_LIMITS.endMs
    ? null
    : Math.max(due - now, STAGE_RETRY_LIMITS.gapMs, age / 10);
}

/** Milliseconds until the next try of a stage of a mail, or null. */
async function nextTry(
  env: Env,
  stage: MailStage,
  rawKey: string,
  since: number,
  now: number,
): Promise<number | null> {
  const due = (await STAGES[stage].retryAt?.(env, rawKey)) ?? null;
  return due === null ? null : waitUntil(due, since, now);
}

/** The task `retry_stage`. Answers in how many milliseconds it is to be done again, or null. */
export async function retryStage(
  env: Env,
  { stage, rawKey, since }: Extract<MailTask, { task: "retry_stage" }>,
): Promise<number | null> {
  const start = Date.now();
  // A message that came twice, or after the sweep did the stage: a try before the row is due
  // would only use up one of the tries that the row allows.
  const due = (await STAGES[stage].retryAt?.(env, rawKey)) ?? null;
  if (due !== null && due > start) return waitUntil(due, since, start);
  const changed = await STAGES[stage].one(env, rawKey);
  // Not a failed try. Spread out, so that the tasks of many mails do not meet again.
  if (changed === "busy")
    return waitUntil(start + STAGE_RETRY_LIMITS.gapMs * (1 + Math.random()), since, start);
  if (changed) await notifyMailLive(env);
  const again = await nextTry(env, stage, rawKey, since, Date.now());
  console.log(JSON.stringify({ event: "mail_stage_retry", stage, changed, done: again === null }));
  return again;
}

/** One run of a stage of the hourly sweep. What it leaves goes on in tasks until the next. */
export async function fillStage(
  env: Env,
  stage: MailStage,
  until = Date.now() + MAIL_TASK_LIMITS.sweepMs,
): Promise<object> {
  const { result, more } = await STAGES[stage].fill(env);
  if (more && Date.now() + STAGE_RETRY_LIMITS.fillGapMs < until)
    await queueMailTask(env, { task: "fill_stage", stage, until }, STAGE_RETRY_LIMITS.fillGapMs);
  return result;
}

/** The task `fill_stage`. */
export async function fillAgain(
  env: Env,
  { stage, until }: Extract<MailTask, { task: "fill_stage" }>,
): Promise<null> {
  const result = await fillStage(env, stage, until);
  console.log(JSON.stringify({ event: "mail_stage_fill", stage, ...result }));
  return null;
}

/** The last step of a Workflow: queues a try of each stage that `failed`, and of each of
 * `recorded` whose row says that it is to be tried again. Never fails the Workflow: the hourly
 * sweep finds what is missing. */
export async function stagesStep(
  env: Env,
  step: WorkflowStep,
  rawKey: string,
  failed: ReadonlySet<MailStage>,
  recorded: readonly MailStage[] = [],
): Promise<void> {
  if (failed.size + recorded.length === 0) return;
  try {
    await step.do("queue-stages-v1", previewRetry, () =>
      redacted("queue-stages-v1", rawKey, async () => {
        const since = Date.now();
        const queued: MailStage[] = [];
        for (const stage of new Set([...failed, ...recorded])) {
          const wait = failed.has(stage)
            ? MAIL_TASK_LIMITS.againMs
            : // oxlint-disable-next-line no-await-in-loop -- Three at most, one row each.
              await nextTry(env, stage, rawKey, since, since).catch((error: unknown) => {
                // It holds no other stage, and is not worth sending their messages again.
                logDeferred(stage, rawKey, error);
                return null;
              });
          if (wait === null) continue;
          // oxlint-disable-next-line no-await-in-loop -- As above.
          if (!(await queueMailTask(env, { task: "retry_stage", stage, rawKey, since }, wait)))
            throw new Error("The try was not queued");
          queued.push(stage);
        }
        return { queued };
      }),
    );
  } catch (error) {
    logDeferred("mail_stages", rawKey, error);
  }
}
