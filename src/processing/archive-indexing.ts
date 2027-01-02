import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { buildMailCorrespondents } from "../mail/mail-correspondents.ts";
import { notifyMailLive } from "../mail/mail-live.ts";
import { buildMailReplyLinks } from "../mail/mail-reply-links.ts";
import { indexContentSearchSource } from "../search/content-search.ts";
import { checkMailSmime } from "../security/smime-check.ts";
import { logDeferred, previewRetry, redacted, retry } from "./mail-steps.ts";

/**
 * The steps that index an archived mail once its MIME extraction is complete. An imported
 * mail takes only these (docs/processing-workflows.md#imported-mail); a live mail takes
 * them among its own steps in mail-processing.ts. This file never loads routing
 * dispatch, observers, push, previews, image or link fetching, or BIMI:
 * test/module-layout.test.ts checks it.
 */
// The S/MIME check (ADR 0024) also records a temporary failure itself, but a path may name
// several CRLs of up to 15 s each and a large list is written in one batch.
const smimeRetry: WorkflowStepConfig = {
  retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
  timeout: "3 minutes",
};

/** Lexical indexing owns a separate retry checkpoint and cannot fail MIME completion. */
export async function indexContent(
  env: Env,
  step: WorkflowStep,
  rawKey: string,
  instanceId: string,
  name = "index-content-search-v1",
) {
  try {
    await step.do(name, retry, () =>
      redacted(name, rawKey, () => indexContentSearchSource(env, rawKey, instanceId)),
    );
  } catch (error) {
    logDeferred("content_search_index", rawKey, error);
  }
}

/** Reply links, correspondents and the lexical index. Each failure is repaired by Cron. */
export async function indexReadings(
  env: Env,
  step: WorkflowStep,
  rawKey: string,
  instanceId: string,
) {
  // Reply links for the mail page's conversation.
  try {
    await step.do("link-replies-v1", previewRetry, () =>
      redacted("link-replies-v1", rawKey, () => buildMailReplyLinks(env, rawKey)),
    );
  } catch (error) {
    logDeferred("mail_reply_links", rawKey, error);
  }
  // Senders and To addresses for the web client's filter suggestions.
  try {
    await step.do("list-correspondents-v1", previewRetry, () =>
      redacted("list-correspondents-v1", rawKey, () => buildMailCorrespondents(env, rawKey)),
    );
  } catch (error) {
    logDeferred("mail_correspondents", rawKey, error);
  }
  await indexContent(env, step, rawKey, instanceId);
}

/** The S/MIME signature (ADR 0024), only for mail with a PKCS #7 signature part. It may
 * fetch CRLs, so run it after what should not wait. A failure is retried by Cron. */
export async function checkSignature(env: Env, step: WorkflowStep, rawKey: string) {
  try {
    await step.do("check-smime-v1", smimeRetry, () =>
      redacted("check-smime-v1", rawKey, async () => {
        // The signature part of a checked mail is not counted as a file (ADR 0024).
        if ((await checkMailSmime(env, rawKey)) !== null) await notifyMailLive(env);
      }),
    );
  } catch (error) {
    logDeferred("mail_smime", rawKey, error);
  }
}

/**
 * Everything an imported mail gets after its MIME extraction. Its header identity is left
 * to the scheduled repair's ordered batches, and its attachments are not converted (both
 * ADR 0022).
 */
export async function indexImportedMail(
  env: Env,
  step: WorkflowStep,
  rawKey: string,
  instanceId: string,
) {
  await indexReadings(env, step, rawKey, instanceId);
  await checkSignature(env, step, rawKey);
}
