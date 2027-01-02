import type { WorkflowStep } from "cloudflare:workers";
import { buildMailCorrespondents } from "../mail/mail-correspondents.ts";
import { buildMailReplyLinks } from "../mail/mail-reply-links.ts";
import { indexContentSearchSource } from "../search/content-search.ts";
import type { MailStage } from "../shared/mail-tasks.ts";
import { logDeferred, previewRetry, redacted, retry } from "./mail-steps.ts";

/**
 * The steps that index an archived mail once its MIME extraction is complete. An imported
 * mail takes only these (docs/processing-workflows.md#imported-mail); a live mail takes
 * them among its own steps in mail-processing.ts. This file never loads routing
 * dispatch, observers, push, previews, image or link fetching, or BIMI:
 * test/module-layout.test.ts checks it.
 */

/** Lexical indexing owns a separate retry checkpoint and cannot fail MIME completion. */
export async function indexContent(
  env: Env,
  step: WorkflowStep,
  rawKey: string,
  instanceId: string,
  /** The stages that failed, for `stagesStep`. */
  failed: Set<MailStage>,
  name = "index-content-search-v1",
) {
  try {
    await step.do(name, retry, () =>
      redacted(name, rawKey, () => indexContentSearchSource(env, rawKey, instanceId)),
    );
  } catch (error) {
    failed.add("content_search");
    logDeferred("content_search_index", rawKey, error);
  }
}

/** Reply links, correspondents and the lexical index. What fails is added to `failed`. */
export async function indexReadings(
  env: Env,
  step: WorkflowStep,
  rawKey: string,
  instanceId: string,
  failed: Set<MailStage>,
) {
  // Reply links for the mail page's conversation.
  try {
    await step.do("link-replies-v1", previewRetry, () =>
      redacted("link-replies-v1", rawKey, () => buildMailReplyLinks(env, rawKey)),
    );
  } catch (error) {
    failed.add("mail_reply_links");
    logDeferred("mail_reply_links", rawKey, error);
  }
  // Senders and To addresses for the web client's filter suggestions.
  try {
    await step.do("list-correspondents-v1", previewRetry, () =>
      redacted("list-correspondents-v1", rawKey, () => buildMailCorrespondents(env, rawKey)),
    );
  } catch (error) {
    failed.add("mail_correspondents");
    logDeferred("mail_correspondents", rawKey, error);
  }
  await indexContent(env, step, rawKey, instanceId, failed);
}
