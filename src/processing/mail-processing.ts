import { WorkflowEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  beginProcessing,
  completeProcessing,
  failProcessing,
  parseProcessingParams,
  processingInstanceId,
  readProcessingJob,
} from "./processing-jobs.ts";
import { indexArchiveSourceAgain } from "../catalog/reconcile.ts";
import { extractArchiveMail } from "../extraction/mime-extraction.ts";
import { dispatchRoutingSource } from "../routing/routing-dispatch.ts";
import { routingRuntime } from "../routing/routing-runtime.ts";
import { indexContentSearchSource } from "../search/content-search.ts";
import { convertMailAttachments } from "../extraction/attachment-conversion.ts";
import { resolveAttachmentPasswords } from "../extraction/attachment-passwords.ts";
import { abandonMailLink, downloadMailLink, selectMailLinks } from "./mail-link-downloads.ts";
import { buildMailSignInLink } from "./mail-sign-in-link.ts";
import { buildMailPreview } from "./mail-preview.ts";
import { copyToObservers } from "../routing/mail-observers.ts";
import { MAIL_PUSH, pushMail } from "../push/mail-push.ts";
import { buildMailReplyLinks } from "../mail/mail-reply-links.ts";
import { buildMailCorrespondents } from "../mail/mail-correspondents.ts";
import { IDENTITY_VERSION, indexMailIdentity } from "../catalog/mail-identity.ts";
import { checkMailBimi } from "../security/bimi.ts";
import { checkMailSmime } from "../security/smime-check.ts";
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { notifyMailLive } from "../mail/mail-live.ts";
import { IMAGE_PREFETCH, planImagePrefetch, prefetchImages } from "./mail-image-prefetch.ts";
import type { ProcessingParams } from "./processing-jobs.ts";
import { formatSafeError, safeErrorSummary, safeRawKeyContext } from "../shared/error-summary.ts";

const retry: WorkflowStepConfig = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};
/** Tries of the catalog commit within one attempt of its step: the head start (ADR 0029)
 * may commit the same source at that moment. */
const INDEX_TRIES = 3;
// The BIMI check (ADR 0018) records a temporary failure itself and the scheduled pass
// retries it, so the step retries only briefly.
const bimiRetry: WorkflowStepConfig = {
  retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
  timeout: "1 minute",
};
// The S/MIME check (ADR 0024) also records a temporary failure itself, but a path may name
// several CRLs of up to 15 s each and a large list is written in one batch.
const smimeRetry: WorkflowStepConfig = {
  retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
  timeout: "3 minutes",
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
// The preview step runs before a code push, so it retries briefly; the scheduled fill
// builds what it leaves.
const previewRetry: WorkflowStepConfig = {
  retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
  timeout: "1 minute",
};
// A read of the mail that failed is tried again for about two and a half minutes: a
// sign-in link is shown for minutes, and Cron does not build it later.
const signInRetry: WorkflowStepConfig = {
  retries: { limit: 4, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};
// A push is claimed before it is sent, so a retry never sends it twice; one that
// failed is not worth more than a brief retry.
const pushRetry: WorkflowStepConfig = {
  retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
  timeout: "1 minute",
};
// A copy for an observer (ADR 0031) keeps its own row and retries; the step is retried
// only when the mail or D1 could not be read.
const observerRetry: WorkflowStepConfig = {
  retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

// Service errors may contain SQL parameters or object metadata. Persist/log only
// safe structured diagnostics (`safeErrorSummary`) in Workflows, while its engine owns
// retries and checkpoints (#816). A NonRetryableError carries only a fixed message and
// marks an outcome that no retry of this attempt can change, so it passes through and
// skips the retries.
async function redacted<T>(step: string, rawKey: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof NonRetryableError) throw error;
    const summary = safeErrorSummary(error);
    console.error(
      JSON.stringify({
        event: "mail_processing_step",
        step,
        ...safeRawKeyContext(rawKey),
        ...summary,
      }),
    );
    const safe = new Error(formatSafeError("Mail processing step failed", summary));
    if (summary.errorName !== "Error" && summary.errorName !== "NonRetryableError") {
      safe.name = summary.errorName;
    }
    if (summary.errorCode !== undefined) {
      Object.assign(safe, { code: summary.errorCode });
    }
    if (summary.httpStatus !== undefined) {
      Object.assign(safe, { status: summary.httpStatus });
    }
    throw safe;
  }
}

/** Whether this attempt is an operator re-extraction, which keeps the mail's routing
 * (docs/processing-workflows.md#operator-re-extraction). */
async function keepsRouting(db: D1DatabaseSession, rawKey: string, instanceId: string) {
  return (
    (await db
      .prepare(`SELECT keep_routing FROM processing_jobs
      WHERE raw_key = ? AND pipeline_version = 'mime-v1' AND instance_id = ?`)
      .bind(rawKey, instanceId)
      .first<number>("keep_routing")) === 1
  );
}

export class MailProcessing extends WorkflowEntrypoint<Env, ProcessingParams> {
  /** A step that writes what the mail list shows: open lists are told once it is written,
   * inside the step, so a replayed Workflow does not tell them again. */
  private shown<T>(step: string, rawKey: string, operation: () => Promise<T>): Promise<T> {
    return redacted(step, rawKey, async () => {
      const result = await operation();
      await notifyMailLive(this.env);
      return result;
    });
  }

  /** Asks again after each wait while an exclusive owner has not answered; the last
   * round pushes anyway. Each round returns only a status. */
  private async pushSteps(step: WorkflowStep, rawKey: string) {
    for (let round = 0; ; round++) {
      const final = round === MAIL_PUSH.ownerWaitsMs.length;
      const stepName = `push-mail-v1-${round}`;
      // oxlint-disable-next-line no-await-in-loop -- Each round follows the previous wait.
      const result = await step.do(stepName, pushRetry, () =>
        redacted(stepName, rawKey, async () => ({
          status: (await pushMail(this.env, rawKey, { final })).status,
        })),
      );
      if (result.status !== "owner_pending" || final) return;
      // oxlint-disable-next-line no-await-in-loop -- The wait is the point of the loop.
      await step.sleep(`push-wait-v1-${round}`, MAIL_PUSH.ownerWaitsMs[round]!);
    }
  }

  /** Asks again after each wait while an exclusive owner may still take the mail; the
   * scheduled pass looks at one that is unsettled after the last. */
  private async observerSteps(step: WorkflowStep, rawKey: string) {
    for (let round = 0; ; round++) {
      const stepName = `copy-observers-v1-${round}`;
      // oxlint-disable-next-line no-await-in-loop -- Each round follows the previous wait.
      const { status } = await step.do(stepName, observerRetry, () =>
        redacted(stepName, rawKey, () => copyToObservers(this.env, rawKey)),
      );
      const wait = MAIL_PUSH.ownerWaitsMs[round];
      if (status !== "owner_pending" || wait === undefined) return;
      // oxlint-disable-next-line no-await-in-loop -- The wait is the point of the loop.
      await step.sleep(`observer-wait-v1-${round}`, wait);
    }
  }

  /**
   * What a re-extraction rebuilds from the new extraction, as the steps of a new mail do:
   * the preview and code, reply links, correspondents and the lexical index. Each failure
   * is repaired by Cron, as for a new mail. Nothing that routes, offers, pushes or fetches
   * runs: the mail is not new.
   */
  private async rebuildReadings(step: WorkflowStep, rawKey: string, instanceId: string) {
    const steps: [string, WorkflowStepConfig, () => Promise<unknown>][] = [
      ["extract-preview-v1", previewRetry, () => buildMailPreview(this.env, rawKey)],
      ["link-replies-v1", previewRetry, () => buildMailReplyLinks(this.env, rawKey)],
      ["list-correspondents-v1", previewRetry, () => buildMailCorrespondents(this.env, rawKey)],
      [
        "index-content-search-v1",
        retry,
        () => indexContentSearchSource(this.env, rawKey, instanceId),
      ],
    ];
    for (const [name, config, build] of steps) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Steps run in order, as for a new mail.
        await step.do(name, config, () =>
          this.shown(name, rawKey, async () => (await build()) as Rpc.Serializable<unknown>),
        );
      } catch (error) {
        console.error(
          JSON.stringify({
            event: "mail_reextraction",
            step: name,
            status: "deferred",
            ...safeRawKeyContext(rawKey),
            ...safeErrorSummary(error),
          }),
        );
      }
    }
  }

  override async run(event: WorkflowEvent<ProcessingParams>, step: WorkflowStep) {
    const params = parseProcessingParams(event.payload);
    if (
      !params ||
      event.instanceId !==
        processingInstanceId(params.rawKey, params.attempt, params.pipelineVersion)
    ) {
      throw new NonRetryableError("Invalid mail processing identity");
    }
    const session = this.env.MAIL_CATALOG.withSession("first-primary");
    const keyContext = safeRawKeyContext(params.rawKey);
    const logDeferred = (
      eventName: string,
      error: unknown,
      status: "deferred" | "failed" = "deferred",
    ) => {
      console.error(
        JSON.stringify({
          event: eventName,
          status,
          ...keyContext,
          ...safeErrorSummary(error),
        }),
      );
    };
    let extracted: { status: string; attachmentCount: number } | undefined;
    // An operator re-extraction (docs/processing-workflows.md#operator-re-extraction).
    let keepRouting = false;
    try {
      const beginStep = `begin-${params.pipelineVersion}`;
      const active = await step.do(beginStep, retry, () =>
        redacted(beginStep, params.rawKey, () => beginProcessing(session, params)),
      );
      if (!active) return { status: "skipped" };
      const indexStep = `index-${params.pipelineVersion}`;
      const result = await step.do(indexStep, retry, () =>
        this.shown(indexStep, params.rawKey, async () => {
          const current = await readProcessingJob(
            this.env.MAIL_CATALOG.withSession("first-primary"),
            params.rawKey,
            params.pipelineVersion,
          );
          if (current?.instance_id !== event.instanceId || current.state !== "running") {
            // Another attempt took over, or the job is already terminal. Only a new
            // attempt with its own identity can make progress, never a retry of this one.
            throw new NonRetryableError("Processing attempt is no longer active");
          }
          return indexArchiveSourceAgain(
            this.env.MAIL_ARCHIVE,
            this.env.MAIL_CATALOG,
            params.rawKey,
            { instanceId: event.instanceId, tries: INDEX_TRIES },
          );
        }),
      );
      // Read once, as the attempt was accepted: an attempt's mark never changes.
      keepRouting = await step.do("read-attempt-v1", retry, () =>
        redacted("read-attempt-v1", params.rawKey, () =>
          keepsRouting(session, params.rawKey, event.instanceId),
        ),
      );
      const extraction = await step.do("extract-mime-v1", retry, () =>
        this.shown("extract-mime-v1", params.rawKey, () =>
          extractArchiveMail(
            this.env.MAIL_ARCHIVE,
            this.env.MAIL_CATALOG,
            params.rawKey,
            event.instanceId,
          ),
        ),
      );
      if (extraction.status !== "complete") {
        // A durable blocked result needs investigation, not retries of the same input.
        throw new NonRetryableError("Mail extraction is blocked");
      }
      await step.do("complete-mime-v1", retry, () =>
        redacted("complete-mime-v1", params.rawKey, () => completeProcessing(session, params)),
      );
      extracted = {
        status: keepRouting ? "reextracted" : "extracted",
        ...result,
        attachmentCount: extraction.attachmentCount,
      };
    } catch (error) {
      logDeferred("mail_processing", error, "failed");
      const failed = await step.do("record-mime-failure-v1", retry, () =>
        redacted("record-mime-failure-v1", params.rawKey, () => failProcessing(session, params)),
      );
      // A failed outcome is notified too (ADR 0007). Routing reads the failed job itself,
      // so this step only spares the wait for the next scheduled pass. A failed
      // re-extraction left the complete extraction in place: nothing to notify.
      if (failed && !keepRouting) {
        try {
          await step.do("dispatch-routing-failure-v1", { ...retry, timeout: "3 minutes" }, () =>
            this.shown("dispatch-routing-failure-v1", params.rawKey, async () =>
              // Read here too: a re-extraction can fail before its mark was read.
              (await keepsRouting(session, params.rawKey, event.instanceId))
                ? { status: "kept" }
                : dispatchRoutingSource(this.env, params.rawKey, routingRuntime(this.env)),
            ),
          );
        } catch (routingError) {
          logDeferred("routing_dispatch", routingError);
        }
      }
      throw new NonRetryableError(
        formatSafeError("Mail processing failed", safeErrorSummary(error)),
      );
    }
    if (keepRouting) {
      await this.rebuildReadings(step, params.rawKey, event.instanceId);
      return extracted;
    }
    // Routing cannot turn a successfully archived/extracted message into a MIME failure.
    // The durable routing ledger and Cron recover any failed delivery step independently.
    // The list preview and verification code (ADR 0011) are built at the same time: neither
    // reads what the other writes, so the code shows without waiting for the classifier
    // and the notification webhook, and each step's failure stays its own. Both return
    // only a status.
    const preview = step
      .do("extract-preview-v1", previewRetry, () =>
        this.shown("extract-preview-v1", params.rawKey, () =>
          buildMailPreview(this.env, params.rawKey),
        ),
      )
      .catch((error) => {
        logDeferred("mail_preview", error);
      });
    // The sign-in link the web client shows (docs/sign-in-links.md#in-the-web-client).
    // Not repaired by Cron: a link is shown for minutes, so a failed step leaves none.
    const signIn = step
      .do("sign-in-link-v1", signInRetry, () =>
        this.shown("sign-in-link-v1", params.rawKey, () =>
          buildMailSignInLink(this.env, params.rawKey),
        ),
      )
      .catch((error) => {
        logDeferred("mail_sign_in_link", error);
      });
    // The code or sign-in link, or the mail of a rule with `push`, pushed to the owner's
    // devices (ADR 0017 items 15 and 16), once
    // both are stored, beside routing and the steps below: it waits for an exclusive
    // owner's answer, never for the classifier, and nothing else waits for it until the
    // end. Not repaired by Cron: a push is worth only minutes.
    const pushing = Promise.all([preview, signIn]).then(() =>
      this.pushSteps(step, params.rawKey).catch((error) => {
        logDeferred("mail_push", error);
      }),
    );
    const routing = step
      .do("dispatch-routing-v1", { ...retry, timeout: "3 minutes" }, () =>
        this.shown("dispatch-routing-v1", params.rawKey, () =>
          dispatchRoutingSource(this.env, params.rawKey, routingRuntime(this.env)),
        ),
      )
      .catch((error) => {
        logDeferred("routing_dispatch", error);
      });
    // Copies for observers (ADR 0031), beside routing: no other step reads or waits for
    // what this does, and it ends no later than the push above when an owner is slow.
    const observing = this.observerSteps(step, params.rawKey).catch((error) => {
      logDeferred("mail_observers", error);
    });
    // The header identity and copy group (ADR 0004), now rather than at the next
    // scheduled pass (ADR 0022), so the list groups a new copy at once. Beside routing,
    // which writes the same row itself when it needs it first. A failure is repaired by
    // Cron.
    const identityStep = `index-${IDENTITY_VERSION}`;
    const identity = step
      .do(identityStep, previewRetry, () =>
        this.shown(identityStep, params.rawKey, () => indexMailIdentity(this.env, params.rawKey)),
      )
      .catch((error) => {
        logDeferred("mail_identity", error);
      });
    await Promise.all([routing, preview, signIn, identity]);
    // Reply links for the mail page's conversation; a failure is repaired by Cron.
    try {
      await step.do("link-replies-v1", previewRetry, () =>
        redacted("link-replies-v1", params.rawKey, () =>
          buildMailReplyLinks(this.env, params.rawKey),
        ),
      );
    } catch (error) {
      logDeferred("mail_reply_links", error);
    }
    // Senders and To addresses for the web client's filter suggestions; repaired by Cron.
    try {
      await step.do("list-correspondents-v1", previewRetry, () =>
        redacted("list-correspondents-v1", params.rawKey, () =>
          buildMailCorrespondents(this.env, params.rawKey),
        ),
      );
    } catch (error) {
      logDeferred("mail_correspondents", error);
    }
    // Lexical indexing owns a separate retry checkpoint and cannot fail MIME completion.
    const indexContent = async (name: string) => {
      try {
        await step.do(name, retry, () =>
          redacted(name, params.rawKey, () =>
            indexContentSearchSource(this.env, params.rawKey, event.instanceId),
          ),
        );
      } catch (error) {
        logDeferred("content_search_index", error);
      }
    };
    await indexContent("index-content-search-v1");
    // Remote images of a new live mail, fetched now so opening it asks no sender (ADR
    // 0019): after routing has decided whether it is spam, and last, so no step above
    // waits for senders. Not repaired by Cron: a mail whose steps did not run fetches its
    // images when it is opened. The plan returns image keys, never addresses; each batch
    // fits a step's timeout.
    try {
      const plan = await step.do("plan-remote-images-v1", previewRetry, () =>
        redacted("plan-remote-images-v1", params.rawKey, () =>
          planImagePrefetch(this.env, params.rawKey),
        ),
      );
      for (let at = 0; at < plan.keys.length; at += IMAGE_PREFETCH.batch) {
        const keys = plan.keys.slice(at, at + IMAGE_PREFETCH.batch);
        const batchStep = `fetch-remote-images-v1-${at / IMAGE_PREFETCH.batch}`;
        // oxlint-disable-next-line no-await-in-loop -- Steps run in order, one batch each.
        await step.do(batchStep, previewRetry, () =>
          redacted(batchStep, params.rawKey, () => prefetchImages(this.env, params.rawKey, keys)),
        );
      }
    } catch (error) {
      logDeferred("mail_remote_images", error);
    }
    // Files the mail links to (ADR 0023): selected by a model once, then each link
    // downloaded in its own step, after routing has decided whether it is spam and before
    // conversion. Not repaired by Cron: links are fetched only moments after receipt.
    let fetchedLinks = false;
    try {
      const links = await step.do("select-links-v1", linkSelectRetry, () =>
        redacted("select-links-v1", params.rawKey, () => selectMailLinks(this.env, params.rawKey)),
      );
      for (const index of links.indexes) {
        const downloadStep = `download-link-v1-${index}`;
        try {
          // oxlint-disable-next-line no-await-in-loop -- One link per step, in order.
          const downloaded = await step.do(downloadStep, linkDownloadRetry, () =>
            redacted(downloadStep, params.rawKey, () =>
              downloadMailLink(this.env, params.rawKey, index),
            ),
          );
          if (downloaded.state === "fetched") fetchedLinks = true;
        } catch (error) {
          logDeferred("mail_link_download", error, "failed");
          try {
            // oxlint-disable-next-line no-await-in-loop -- Closes this link before the next.
            await step.do(`abandon-link-v1-${index}`, () =>
              abandonMailLink(this.env, params.rawKey, index),
            );
          } catch {
            // The row stays open; nothing else depends on it.
          }
        }
      }
    } catch (error) {
      logDeferred("mail_link_selection", error);
    }
    // The sender's BIMI logo (ADR 0018), after the remote images: nothing above waits on
    // its DNS lookups and fetches. A failure is retried by Cron.
    try {
      await step.do("check-bimi-v1", bimiRetry, () =>
        this.shown("check-bimi-v1", params.rawKey, async () => {
          await checkMailBimi(this.env, params.rawKey);
        }),
      );
    } catch (error) {
      logDeferred("mail_bimi", error);
    }
    // The S/MIME signature (ADR 0024), only for mail with a PKCS #7 signature part; it
    // fetches CRLs, so nothing above waits on it. A failure is retried by Cron.
    try {
      await step.do("check-smime-v1", smimeRetry, () =>
        redacted("check-smime-v1", params.rawKey, async () => {
          // The signature part of a checked mail is not counted as a file (ADR 0024).
          if ((await checkMailSmime(this.env, params.rawKey)) !== null)
            await notifyMailLive(this.env);
        }),
      );
    } catch (error) {
      logDeferred("mail_smime", error);
    }
    // Attachment text for search, converted now rather than by the scheduled repair (ADR
    // 0022), last: OCR collections can take minutes and nothing above waits for them. A
    // conversion's change drops the mail's search document, so it is indexed again after
    // each step that converted something. OCR items finish on the provider's side and are
    // collected once a minute for a while; the repair collects what is still processing.
    // The related-mail password search, as the scheduled repair supplies it.
    const conversionEnv = {
      ...this.env,
      resolveAttachmentPasswords: (input: Parameters<typeof resolveAttachmentPasswords>[1]) =>
        resolveAttachmentPasswords(this.env, input),
    };
    try {
      let conversion = await step.do("convert-attachments-v1", conversionRetry, () =>
        redacted("convert-attachments-v1", params.rawKey, () =>
          convertMailAttachments(conversionEnv, params.rawKey),
        ),
      );
      if (conversion.processed > 0 || fetchedLinks)
        await indexContent("index-content-search-v1-converted-0");
      for (let round = 1; round <= OCR_COLLECTIONS && conversion.submitted > 0; round++) {
        // oxlint-disable-next-line no-await-in-loop -- Collections are sequential by design.
        await step.sleep(`wait-attachment-ocr-v1-${round}`, "1 minute");
        const collectStep = `collect-attachments-v1-${round}`;
        // oxlint-disable-next-line no-await-in-loop -- See above.
        conversion = await step.do(collectStep, conversionRetry, () =>
          redacted(collectStep, params.rawKey, () =>
            convertMailAttachments(conversionEnv, params.rawKey),
          ),
        );
        if (conversion.processed > 0)
          // oxlint-disable-next-line no-await-in-loop -- See above.
          await indexContent(`index-content-search-v1-converted-${round}`);
      }
    } catch (error) {
      logDeferred("attachment_conversion", error);
    }
    await Promise.all([pushing, observing]);
    return extracted;
  }
}
