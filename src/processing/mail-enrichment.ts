// What a mail gets after it can be read, found and decided on: everything that fetches
// from other hosts, converts attachments or calls AI for more than routing
// (docs/processing-workflows.md#enrichment). Minutes here hold up no notification, and a
// failure here changes nothing that the processing Workflow did. Its modules are heavy, so
// enrichment-workflow.ts imports this file only when an instance runs (#768).
import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { convertMailAttachments } from "../extraction/attachment-conversion.ts";
import { notifyMailLive } from "../mail/mail-live.ts";
import { bimiHasLogo, checkMailBimi } from "../security/bimi.ts";
import { checkMailSmime } from "../security/smime-check.ts";
import type { MailStage } from "../shared/mail-tasks.ts";
import { indexContent } from "./archive-indexing.ts";
import type { EnrichmentParams } from "./enrichment-start.ts";
import { IMAGE_PREFETCH_LIMITS, planImagePrefetch, prefetchImages } from "./mail-image-prefetch.ts";
import { abandonMailLink, downloadMailLink, selectMailLinks } from "./mail-link-downloads.ts";
import { conversionEnvironment, stagesStep } from "./mail-stages.ts";
import { logDeferred, previewRetry, redacted, shown } from "./mail-steps.ts";
import { processingInstanceId } from "./processing-jobs.ts";

// Choice: the BIMI check (ADR 0018) records a temporary failure itself and is tried again by a task
// (mail-stages.ts), so the step retries only briefly.
const bimiRetry: WorkflowStepConfig = {
  retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
  timeout: "1 minute",
};
// Conversion of a mail's attachments (ADR 0022): up to 32 parts, each with provider calls of up
// to 30 s. What a try has converted is kept, so one that is cut off goes on with the next; a busy
// lease or a failed call is retried with backoff, and a task converts what this leaves
// (mail-stages.ts).
// Measured 2027-01-02: at most 16 parts in a mail, and 21 mails took some 3 s on average.
const conversionRetry: WorkflowStepConfig = {
  retries: { limit: 5, delay: "30 seconds", backoff: "exponential" },
  timeout: "10 minutes",
};
// From: one model call of at most 20 s (`LINK_SELECTION_LIMITS.timeoutMs`, ADR 0023). A recorded
// answer is never asked again, so a retry costs a call only when nothing was recorded.
const linkSelectRetry: WorkflowStepConfig = {
  retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};
// From: one link's download of up to 60 s and a 25 MiB write (`LINK_DOWNLOAD_LIMITS`). A retry
// refetches only once the failed attempt's claim is 90 s old; before that it waits and tries
// again.
const linkDownloadRetry: WorkflowStepConfig = {
  retries: { limit: 2, delay: "1 minute", backoff: "constant" },
  timeout: "3 minutes",
};
// From: the S/MIME check (ADR 0024) also records a temporary failure itself, but a path may name
// several CRLs of up to 15 s each and a large list is written in one batch.
const smimeRetry: WorkflowStepConfig = {
  retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
  timeout: "3 minutes",
};

/** Remote images of a new live mail, fetched now so opening it asks no sender (ADR
 * 0019), once routing has decided whether it is spam. Not repaired by Cron: a mail whose
 * steps did not run fetches its images when it is opened. The plan returns image keys, never addresses; each batch
 * fits a step's timeout. */
async function imageSteps(env: Env, step: WorkflowStep, rawKey: string): Promise<void> {
  try {
    const plan = await step.do("plan-remote-images-v1", previewRetry, () =>
      redacted("plan-remote-images-v1", rawKey, () => planImagePrefetch(env, rawKey)),
    );
    for (let at = 0; at < plan.keys.length; at += IMAGE_PREFETCH_LIMITS.batch) {
      const keys = plan.keys.slice(at, at + IMAGE_PREFETCH_LIMITS.batch);
      const batchStep = `fetch-remote-images-v1-${at / IMAGE_PREFETCH_LIMITS.batch}`;
      // oxlint-disable-next-line no-await-in-loop -- Steps run in order, one batch each.
      await step.do(batchStep, previewRetry, () =>
        redacted(batchStep, rawKey, () => prefetchImages(env, rawKey, keys)),
      );
    }
  } catch (error) {
    logDeferred("mail_remote_images", rawKey, error);
  }
}

/** Files the mail links to (ADR 0023): selected by a model once, then each link
 * downloaded in its own step, after routing has decided whether it is spam and before
 * conversion. Not repaired by Cron: links are fetched only moments after receipt. Returns
 * whether a file was stored. */
async function linkSteps(env: Env, step: WorkflowStep, rawKey: string): Promise<boolean> {
  let fetchedLinks = false;
  try {
    const links = await step.do("select-links-v1", linkSelectRetry, () =>
      redacted("select-links-v1", rawKey, () => selectMailLinks(env, rawKey)),
    );
    for (const index of links.indexes) {
      const downloadStep = `download-link-v1-${index}`;
      try {
        // oxlint-disable-next-line no-await-in-loop -- One link per step, in order.
        const downloaded = await step.do(downloadStep, linkDownloadRetry, () =>
          redacted(downloadStep, rawKey, () => downloadMailLink(env, rawKey, index)),
        );
        if (downloaded.state === "fetched") fetchedLinks = true;
      } catch (error) {
        logDeferred("mail_link_download", rawKey, error, "failed");
        try {
          // oxlint-disable-next-line no-await-in-loop -- Closes this link before the next.
          await step.do(`abandon-link-v1-${index}`, () => abandonMailLink(env, rawKey, index));
        } catch {
          // The row stays open; nothing else depends on it.
        }
      }
    }
  } catch (error) {
    logDeferred("mail_link_selection", rawKey, error);
  }
  return fetchedLinks;
}

/** The sender's BIMI logo (ADR 0018). */
async function bimiStep(
  env: Env,
  step: WorkflowStep,
  rawKey: string,
  failed: Set<MailStage>,
): Promise<void> {
  try {
    await step.do("check-bimi-v1", bimiRetry, () =>
      shown(env, "check-bimi-v1", rawKey, async () => ({
        changed: bimiHasLogo(await checkMailBimi(env, rawKey)),
      })),
    );
  } catch (error) {
    failed.add("mail_bimi");
    logDeferred("mail_bimi", rawKey, error);
  }
}

/** The S/MIME signature (ADR 0024), only for mail with a PKCS #7 signature part. It may
 * fetch CRLs. */
async function signatureStep(env: Env, step: WorkflowStep, rawKey: string, failed: Set<MailStage>) {
  try {
    await step.do("check-smime-v1", smimeRetry, () =>
      redacted("check-smime-v1", rawKey, async () => {
        // The signature part of a checked mail is not counted as a file (ADR 0024).
        if ((await checkMailSmime(env, rawKey)) !== null) await notifyMailLive(env);
      }),
    );
  } catch (error) {
    failed.add("mail_smime");
    logDeferred("mail_smime", rawKey, error);
  }
}

/** Attachment text for search (ADR 0022). A conversion's change drops the mail's search
 * document, so it is indexed again after a step that converted something. OCR items finish on
 * the provider's side: `stagesStep` queues their collection. */
async function conversionSteps(
  env: Env,
  step: WorkflowStep,
  rawKey: string,
  instanceId: string,
  fetchedLinks: boolean,
  failed: Set<MailStage>,
): Promise<void> {
  try {
    const conversion = await step.do("convert-attachments-v1", conversionRetry, () =>
      redacted("convert-attachments-v1", rawKey, async () =>
        convertMailAttachments(await conversionEnvironment(env), rawKey),
      ),
    );
    if (conversion.processed > 0 || fetchedLinks)
      await indexContent(
        env,
        step,
        rawKey,
        instanceId,
        failed,
        "index-content-search-v1-converted-0",
      );
  } catch (error) {
    failed.add("attachment_conversion");
    logDeferred("attachment_conversion", rawKey, error);
  }
}

/** Runs every stage for one mail. Each catches its own failures. */
export async function enrichMail(
  env: Env,
  step: WorkflowStep,
  { rawKey, attempt, imported }: EnrichmentParams,
): Promise<void> {
  // Every stage also refuses imported mail itself, but for the signature.
  const failed = new Set<MailStage>();
  if (imported) {
    await signatureStep(env, step, rawKey, failed);
    await stagesStep(env, step, rawKey, failed, ["mail_smime"]);
    return;
  }
  // In this order: what the owner sees when opening the mail first, and the conversions,
  // whose OCR can take minutes, last.
  await imageSteps(env, step, rawKey);
  const fetchedLinks = await linkSteps(env, step, rawKey);
  await bimiStep(env, step, rawKey, failed);
  await signatureStep(env, step, rawKey, failed);
  const instanceId = processingInstanceId(rawKey, attempt);
  await conversionSteps(env, step, rawKey, instanceId, fetchedLinks, failed);
  await stagesStep(env, step, rawKey, failed, ["mail_bimi", "mail_smime", "attachment_conversion"]);
}
