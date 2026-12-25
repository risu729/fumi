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
import { indexArchiveSourceAgain } from "./reconcile.ts";
import { extractArchiveMail } from "./mime-extraction.ts";
import { dispatchRoutingSource } from "./routing-dispatch.ts";
import { routingRuntime } from "./routing-runtime.ts";
import { indexContentSearchSource } from "./content-search.ts";
import { convertMailAttachments } from "./attachment-conversion.ts";
import { resolveAttachmentPasswords } from "./attachment-passwords.ts";
import { indexManagedMail } from "./managed-mail-corpus.ts";
import { abandonMailLink, downloadMailLink, selectMailLinks } from "./mail-link-downloads.ts";
import { buildMailSignInLink } from "./mail-sign-in-link.ts";
import { buildMailPreview } from "./mail-preview.ts";
import { copyToObservers } from "./mail-observers.ts";
import { MAIL_PUSH, pushMail } from "./mail-push.ts";
import { buildMailReplyLinks } from "./mail-reply-links.ts";
import { buildMailCorrespondents } from "./mail-correspondents.ts";
import { IDENTITY_VERSION, indexMailIdentity } from "./mail-identity.ts";
import { checkMailBimi } from "./bimi.ts";
import { checkMailSmime } from "./smime-check.ts";
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { notifyMailLive } from "./mail-live.ts";
import { IMAGE_PREFETCH, planImagePrefetch, prefetchImages } from "./mail-image-prefetch.ts";
import type { ProcessingParams } from "./processing-jobs.ts";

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
// Managed corpus uploads (ADR 0022 A-3): up to five parts with 5-second reads and
// uploads each, so a longer timeout; few retries, because a broken configuration fails
// every attempt and the scheduled repair uploads what this leaves.
const corpusRetry: WorkflowStepConfig = {
  retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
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
// fixed diagnostics in Workflows, while its engine owns retries and checkpoints.
// A NonRetryableError carries only a fixed message and marks an outcome that no
// retry of this attempt can change, so it passes through and skips the retries.
async function redacted<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof NonRetryableError) throw error;
    // oxlint-disable-next-line preserve-caught-error -- Causes can contain mail and SQL parameters.
    throw new Error("Mail processing step failed");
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
  private shown<T>(operation: () => Promise<T>): Promise<T> {
    return redacted(async () => {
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
      // oxlint-disable-next-line no-await-in-loop -- Each round follows the previous wait.
      const result = await step.do(`push-mail-v1-${round}`, pushRetry, () =>
        redacted(async () => ({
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
      // oxlint-disable-next-line no-await-in-loop -- Each round follows the previous wait.
      const { status } = await step.do(`copy-observers-v1-${round}`, observerRetry, () =>
        redacted(() => copyToObservers(this.env, rawKey)),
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
          this.shown(async () => (await build()) as Rpc.Serializable<unknown>),
        );
      } catch {
        console.error(
          JSON.stringify({ event: "mail_reextraction", step: name, status: "deferred" }),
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
    let extracted: { status: string; attachmentCount: number } | undefined;
    // An operator re-extraction (docs/processing-workflows.md#operator-re-extraction).
    let keepRouting = false;
    try {
      const active = await step.do(`begin-${params.pipelineVersion}`, retry, () =>
        redacted(() => beginProcessing(session, params)),
      );
      if (!active) return { status: "skipped" };
      const result = await step.do(`index-${params.pipelineVersion}`, retry, () =>
        this.shown(async () => {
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
      if (params.pipelineVersion === "mime-v1") {
        // Read once, as the attempt was accepted: an attempt's mark never changes.
        keepRouting = await step.do("read-attempt-v1", retry, () =>
          redacted(() => keepsRouting(session, params.rawKey, event.instanceId)),
        );
        const extraction = await step.do("extract-mime-v1", retry, () =>
          this.shown(() =>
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
          redacted(() => completeProcessing(session, params)),
        );
        extracted = {
          status: keepRouting ? "reextracted" : "extracted",
          ...result,
          attachmentCount: extraction.attachmentCount,
        };
      } else {
        await step.do("complete-catalog-v1", retry, () =>
          redacted(() => completeProcessing(session, params)),
        );
        return { status: "cataloged", ...result };
      }
    } catch {
      const failureStep =
        params.pipelineVersion === "catalog-v1"
          ? "record-catalog-failure-v1"
          : "record-mime-failure-v1";
      const failed = await step.do(failureStep, retry, () =>
        redacted(() => failProcessing(session, params)),
      );
      // A failed outcome is notified too (ADR 0007). Routing reads the failed job itself,
      // so this step only spares the wait for the next scheduled pass. A failed
      // re-extraction left the complete extraction in place: nothing to notify.
      if (failed && params.pipelineVersion === "mime-v1" && !keepRouting) {
        try {
          await step.do("dispatch-routing-failure-v1", { ...retry, timeout: "3 minutes" }, () =>
            this.shown(async () =>
              // Read here too: a re-extraction can fail before its mark was read.
              (await keepsRouting(session, params.rawKey, event.instanceId))
                ? { status: "kept" }
                : dispatchRoutingSource(this.env, params.rawKey, routingRuntime(this.env)),
            ),
          );
        } catch {
          console.error(JSON.stringify({ event: "routing_dispatch", status: "deferred" }));
        }
      }
      throw new NonRetryableError("Mail processing failed");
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
        this.shown(() => buildMailPreview(this.env, params.rawKey)),
      )
      .catch(() => {
        console.error(JSON.stringify({ event: "mail_preview", status: "deferred" }));
      });
    // The sign-in link the web client shows (docs/sign-in-links.md#in-the-web-client).
    // Not repaired by Cron: a link is shown for minutes, so a failed step leaves none.
    const signIn = step
      .do("sign-in-link-v1", signInRetry, () =>
        this.shown(() => buildMailSignInLink(this.env, params.rawKey)),
      )
      .catch(() => {
        console.error(JSON.stringify({ event: "mail_sign_in_link", status: "deferred" }));
      });
    // The code or sign-in link, or the mail of a rule with `push`, pushed to the owner's
    // devices (ADR 0017 items 15 and 16), once
    // both are stored, beside routing and the steps below: it waits for an exclusive
    // owner's answer, never for the classifier, and nothing else waits for it until the
    // end. Not repaired by Cron: a push is worth only minutes.
    const pushing = Promise.all([preview, signIn]).then(() =>
      this.pushSteps(step, params.rawKey).catch(() => {
        console.error(JSON.stringify({ event: "mail_push", status: "deferred" }));
      }),
    );
    const routing = step
      .do("dispatch-routing-v1", { ...retry, timeout: "3 minutes" }, () =>
        this.shown(() => dispatchRoutingSource(this.env, params.rawKey, routingRuntime(this.env))),
      )
      .catch(() => {
        console.error(JSON.stringify({ event: "routing_dispatch", status: "deferred" }));
      });
    // Copies for observers (ADR 0031), beside routing: no other step reads or waits for
    // what this does, and it ends no later than the push above when an owner is slow.
    const observing = this.observerSteps(step, params.rawKey).catch(() => {
      console.error(JSON.stringify({ event: "mail_observers", status: "deferred" }));
    });
    // The header identity and copy group (ADR 0004), now rather than at the next
    // scheduled pass (ADR 0022), so the list groups a new copy at once. Beside routing:
    // neither reads what the other writes. A failure is repaired by Cron.
    const identity = step
      .do(`index-${IDENTITY_VERSION}`, previewRetry, () =>
        this.shown(() => indexMailIdentity(this.env, params.rawKey)),
      )
      .catch(() => {
        console.error(JSON.stringify({ event: "mail_identity", status: "deferred" }));
      });
    await Promise.all([routing, preview, signIn, identity]);
    // Reply links for the mail page's conversation; a failure is repaired by Cron.
    try {
      await step.do("link-replies-v1", previewRetry, () =>
        redacted(() => buildMailReplyLinks(this.env, params.rawKey)),
      );
    } catch {
      console.error(JSON.stringify({ event: "mail_reply_links", status: "deferred" }));
    }
    // Senders and To addresses for the web client's filter suggestions; repaired by Cron.
    try {
      await step.do("list-correspondents-v1", previewRetry, () =>
        redacted(() => buildMailCorrespondents(this.env, params.rawKey)),
      );
    } catch {
      console.error(JSON.stringify({ event: "mail_correspondents", status: "deferred" }));
    }
    // Lexical indexing owns a separate retry checkpoint and cannot fail MIME completion.
    const indexContent = async (name: string) => {
      try {
        await step.do(name, retry, () =>
          redacted(() => indexContentSearchSource(this.env, params.rawKey, event.instanceId)),
        );
      } catch {
        console.error(JSON.stringify({ event: "content_search_index", status: "deferred" }));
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
        redacted(() => planImagePrefetch(this.env, params.rawKey)),
      );
      for (let at = 0; at < plan.keys.length; at += IMAGE_PREFETCH.batch) {
        const keys = plan.keys.slice(at, at + IMAGE_PREFETCH.batch);
        // oxlint-disable-next-line no-await-in-loop -- Steps run in order, one batch each.
        await step.do(`fetch-remote-images-v1-${at / IMAGE_PREFETCH.batch}`, previewRetry, () =>
          redacted(() => prefetchImages(this.env, params.rawKey, keys)),
        );
      }
    } catch {
      console.error(JSON.stringify({ event: "mail_remote_images", status: "deferred" }));
    }
    // Files the mail links to (ADR 0023): selected by a model once, then each link
    // downloaded in its own step, after routing has decided whether it is spam and before
    // conversion. Not repaired by Cron: links are fetched only moments after receipt.
    try {
      const links = await step.do("select-links-v1", linkSelectRetry, () =>
        redacted(() => selectMailLinks(this.env, params.rawKey)),
      );
      for (const index of links.indexes) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- One link per step, in order.
          await step.do(`download-link-v1-${index}`, linkDownloadRetry, () =>
            redacted(() => downloadMailLink(this.env, params.rawKey, index)),
          );
        } catch {
          console.error(JSON.stringify({ event: "mail_link_download", status: "failed" }));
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
    } catch {
      console.error(JSON.stringify({ event: "mail_link_selection", status: "deferred" }));
    }
    // The sender's BIMI logo (ADR 0018), after the remote images: nothing above waits on
    // its DNS lookups and fetches. A failure is retried by Cron.
    try {
      await step.do("check-bimi-v1", bimiRetry, () =>
        this.shown(async () => {
          await checkMailBimi(this.env, params.rawKey);
        }),
      );
    } catch {
      console.error(JSON.stringify({ event: "mail_bimi", status: "deferred" }));
    }
    // The S/MIME signature (ADR 0024), only for mail with a PKCS #7 signature part; it
    // fetches CRLs, so nothing above waits on it. A failure is retried by Cron.
    try {
      await step.do("check-smime-v1", smimeRetry, () =>
        redacted(async () => {
          // The signature part of a checked mail is not counted as a file (ADR 0024).
          if ((await checkMailSmime(this.env, params.rawKey)) !== null)
            await notifyMailLive(this.env);
        }),
      );
    } catch {
      console.error(JSON.stringify({ event: "mail_smime", status: "deferred" }));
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
        redacted(() => convertMailAttachments(conversionEnv, params.rawKey)),
      );
      if (conversion.processed > 0) await indexContent("index-content-search-v1-converted-0");
      for (let round = 1; round <= OCR_COLLECTIONS && conversion.submitted > 0; round++) {
        // oxlint-disable-next-line no-await-in-loop -- Collections are sequential by design.
        await step.sleep(`wait-attachment-ocr-v1-${round}`, "1 minute");
        // oxlint-disable-next-line no-await-in-loop -- See above.
        conversion = await step.do(`collect-attachments-v1-${round}`, conversionRetry, () =>
          redacted(() => convertMailAttachments(conversionEnv, params.rawKey)),
        );
        if (conversion.processed > 0)
          // oxlint-disable-next-line no-await-in-loop -- See above.
          await indexContent(`index-content-search-v1-converted-${round}`);
      }
    } catch {
      console.error(JSON.stringify({ event: "attachment_conversion", status: "deferred" }));
    }
    // Semantic search uploads of the body and converted attachment text (ADR 0022 A-3),
    // after conversion. Off unless MANAGED_MAIL_SEARCH_CONFIG opts in; the scheduled
    // repair polls submitted items and uploads what this leaves.
    try {
      await step.do("index-managed-corpus-v1", corpusRetry, () =>
        redacted(() => indexManagedMail(this.env, params.rawKey)),
      );
    } catch {
      console.error(JSON.stringify({ event: "managed_mail_corpus", status: "deferred" }));
    }
    await Promise.all([pushing, observing]);
    return extracted;
  }
}
