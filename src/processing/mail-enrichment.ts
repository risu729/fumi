// What a mail gets after it can be read, found and decided on: everything that fetches
// from other hosts, converts attachments or calls AI for more than routing
// (docs/processing-workflows.md#enrichment). Minutes here hold up no notification, and a
// failure here changes nothing that the processing Workflow did.
import { WorkflowEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { convertMailAttachments } from "../extraction/attachment-conversion.ts";
import { resolveAttachmentPasswords } from "../extraction/attachment-passwords.ts";
import { notifyMailLive } from "../mail/mail-live.ts";
import { checkMailBimi } from "../security/bimi.ts";
import { checkMailSmime } from "../security/smime-check.ts";
import { indexContent } from "./archive-indexing.ts";
import { enrichmentInstanceId, parseEnrichmentParams } from "./enrichment-start.ts";
import type { EnrichmentParams } from "./enrichment-start.ts";
import { IMAGE_PREFETCH, planImagePrefetch, prefetchImages } from "./mail-image-prefetch.ts";
import { abandonMailLink, downloadMailLink, selectMailLinks } from "./mail-link-downloads.ts";
import { logDeferred, previewRetry, redacted, shown } from "./mail-steps.ts";
import { processingInstanceId } from "./processing-jobs.ts";

// The BIMI check (ADR 0018) records a temporary failure itself and the scheduled pass
// retries it, so the step retries only briefly.
const bimiRetry: WorkflowStepConfig = {
  retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
  timeout: "1 minute",
};
// Conversion of a mail's attachments (ADR 0022): up to 32 parts, each with provider calls
// of up to 30 s, so a long timeout; a busy lease or a failed call is retried with backoff,
// and the scheduled repair converts what this leaves.
const conversionRetry: WorkflowStepConfig = {
  retries: { limit: 5, delay: "30 seconds", backoff: "exponential" },
  timeout: "10 minutes",
};
// Link selection (ADR 0023): one model call of at most 20 s; a recorded answer is never
// asked again, so a retry costs a call only when nothing was recorded.
const linkSelectRetry: WorkflowStepConfig = {
  retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};
// One link's download: a fetch of up to 60 s and a 25 MiB write. A retry refetches only
// once the failed attempt's claim is 90 s old; before that it waits and tries again.
const linkDownloadRetry: WorkflowStepConfig = {
  retries: { limit: 2, delay: "1 minute", backoff: "constant" },
  timeout: "3 minutes",
};
/** Collections of an OCR item still processing, one minute apart. */
const OCR_COLLECTIONS = 10;
// The S/MIME check (ADR 0024) also records a temporary failure itself, but a path may name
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
    for (let at = 0; at < plan.keys.length; at += IMAGE_PREFETCH.batch) {
      const keys = plan.keys.slice(at, at + IMAGE_PREFETCH.batch);
      const batchStep = `fetch-remote-images-v1-${at / IMAGE_PREFETCH.batch}`;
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

/** The sender's BIMI logo (ADR 0018). A failure is retried by Cron. */
async function bimiStep(env: Env, step: WorkflowStep, rawKey: string): Promise<void> {
  try {
    await step.do("check-bimi-v1", bimiRetry, () =>
      shown(env, "check-bimi-v1", rawKey, async () => ({
        changed: (await checkMailBimi(env, rawKey)) !== null,
      })),
    );
  } catch (error) {
    logDeferred("mail_bimi", rawKey, error);
  }
}

/** The S/MIME signature (ADR 0024), only for mail with a PKCS #7 signature part. It may
 * fetch CRLs. A failure is retried by Cron. */
async function signatureStep(env: Env, step: WorkflowStep, rawKey: string) {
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

/** Attachment text for search, converted now rather than by the scheduled repair (ADR
 * 0022). A conversion's change drops the mail's search document, so it is indexed again after
 * each step that converted something. OCR items finish on the provider's side and are
 * collected once a minute for a while; the repair collects what is still processing. */
async function conversionSteps(
  env: Env,
  step: WorkflowStep,
  rawKey: string,
  instanceId: string,
  fetchedLinks: boolean,
): Promise<void> {
  // The related-mail password search, as the scheduled repair supplies it.
  const conversionEnv = {
    ...env,
    resolveAttachmentPasswords: (input: Parameters<typeof resolveAttachmentPasswords>[1]) =>
      resolveAttachmentPasswords(env, input),
  };
  const reindex = (name: string) => indexContent(env, step, rawKey, instanceId, name);
  try {
    let conversion = await step.do("convert-attachments-v1", conversionRetry, () =>
      redacted("convert-attachments-v1", rawKey, () =>
        convertMailAttachments(conversionEnv, rawKey),
      ),
    );
    if (conversion.processed > 0 || fetchedLinks)
      await reindex("index-content-search-v1-converted-0");
    for (let round = 1; round <= OCR_COLLECTIONS && conversion.submitted > 0; round++) {
      // oxlint-disable-next-line no-await-in-loop -- Collections are sequential by design.
      await step.sleep(`wait-attachment-ocr-v1-${round}`, "1 minute");
      const collectStep = `collect-attachments-v1-${round}`;
      // oxlint-disable-next-line no-await-in-loop -- See above.
      conversion = await step.do(collectStep, conversionRetry, () =>
        redacted(collectStep, rawKey, () => convertMailAttachments(conversionEnv, rawKey)),
      );
      if (conversion.processed > 0)
        // oxlint-disable-next-line no-await-in-loop -- See above.
        await reindex(`index-content-search-v1-converted-${round}`);
    }
  } catch (error) {
    logDeferred("attachment_conversion", rawKey, error);
  }
}

export class MailEnrichment extends WorkflowEntrypoint<Env, EnrichmentParams> {
  override async run(event: WorkflowEvent<EnrichmentParams>, step: WorkflowStep) {
    const params = parseEnrichmentParams(event.payload);
    if (!params || event.instanceId !== enrichmentInstanceId(params.rawKey, params.attempt))
      throw new NonRetryableError("Invalid mail enrichment identity");
    const { rawKey, attempt, imported } = params;
    // Every stage also refuses imported mail itself, but for the signature.
    if (imported) {
      await signatureStep(this.env, step, rawKey);
      return { status: "enriched" };
    }
    // In this order: what the owner sees when opening the mail first, and the conversions,
    // whose OCR can take minutes, last. Each catches its own failures.
    await imageSteps(this.env, step, rawKey);
    const fetchedLinks = await linkSteps(this.env, step, rawKey);
    await bimiStep(this.env, step, rawKey);
    await signatureStep(this.env, step, rawKey);
    await conversionSteps(
      this.env,
      step,
      rawKey,
      processingInstanceId(rawKey, attempt),
      fetchedLinks,
    );
    return { status: "enriched" };
  }
}
