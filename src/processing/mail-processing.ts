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
import { catalogued, indexArchiveSourceAgain } from "../catalog/reconcile.ts";
import { extractArchiveMail } from "../extraction/mime-extraction.ts";
import { dispatchRoutingSource } from "../routing/routing-dispatch.ts";
import { routingRuntime } from "../plugins/routing-runtime.ts";
import { indexContentSearchSource } from "../search/content-search.ts";
import { buildMailSignInLink } from "./mail-sign-in-link.ts";
import { buildMailPreview } from "./mail-preview.ts";
import { givePostRouting } from "../plugins/post-routing.ts";
import { MAIL_PUSH, pushMail } from "../plugins/web-push.ts";
import { buildMailReplyLinks } from "../mail/mail-reply-links.ts";
import { buildMailCorrespondents } from "../mail/mail-correspondents.ts";
import { IDENTITY_VERSION, indexMailIdentity } from "../catalog/mail-identity.ts";
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import type { ProcessingParams } from "./processing-jobs.ts";
import { indexReadings } from "./archive-indexing.ts";
import { startEnrichment } from "./enrichment-start.ts";
import { lookStep } from "./message-look.ts";
import { stagesStep } from "./mail-stages.ts";
import { logDeferred, previewRetry, redacted, retry, shown } from "./mail-steps.ts";
import { parseSmsParams, processSms, smsInstanceId } from "./sms-processing.ts";
import type { SmsProcessingParams } from "./sms-processing.ts";
import { formatSafeError, safeErrorSummary, safeRawKeyContext } from "../shared/error-summary.ts";
import type { MailStage } from "../shared/mail-tasks.ts";

/** Tries of the catalog commit within one attempt of its step: the head start (ADR 0029)
 * may commit the same source at that moment. */
const INDEX_TRIES = 3;
/** What the catalog step answers for a source the head start has catalogued. */
const CATALOGUED = {
  indexed: 0,
  /** None found now; the head start recorded its own. */
  issues: 0,
  rawState: "present",
  receiptState: "valid",
} as const;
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

/** What decides which steps this attempt runs: whether it is an operator re-extraction,
 * which keeps the mail's routing (docs/processing-workflows.md#operator-re-extraction),
 * and whether the mail was imported (docs/processing-workflows.md#imported-mail). */
async function readAttempt(db: D1DatabaseSession, rawKey: string, instanceId: string) {
  const row = await db
    .prepare(`SELECT j.keep_routing,s.source_kind
      FROM processing_jobs j LEFT JOIN archive_sources s ON s.raw_key=j.raw_key
      WHERE j.raw_key = ? AND j.pipeline_version = 'mime-v1' AND j.instance_id = ?`)
    .bind(rawKey, instanceId)
    .first<{ keep_routing: number; source_kind: string | null }>();
  return {
    keepRouting: row?.keep_routing === 1,
    // A source that is not in the catalog yet is live: an import writes its row first.
    imported: (row?.source_kind ?? "email_routing") !== "email_routing",
  };
}

/**
 * What a mail needs before it can be read, found and decided on, in seconds
 * (docs/processing-workflows.md). Whatever fetches from other hosts, converts attachments
 * or calls AI for more than routing belongs in MailEnrichment, which this starts last:
 * test/module-layout.test.ts keeps it out. An SMS takes only the steps of sms-processing.ts.
 */
export class MailProcessing extends WorkflowEntrypoint<
  Env,
  ProcessingParams | SmsProcessingParams
> {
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
   * looks go on with one that is unsettled after the last. Answers whether it was settled. */
  private async observerSteps(step: WorkflowStep, rawKey: string): Promise<boolean> {
    for (let round = 0; ; round++) {
      const stepName = `copy-observers-v1-${round}`;
      // oxlint-disable-next-line no-await-in-loop -- Each round follows the previous wait.
      const { status } = await step.do(stepName, observerRetry, () =>
        redacted(stepName, rawKey, () => givePostRouting(this.env, rawKey)),
      );
      const wait = MAIL_PUSH.ownerWaitsMs[round];
      if (status !== "owner_pending") return true;
      if (wait === undefined) return false;
      // oxlint-disable-next-line no-await-in-loop -- The wait is the point of the loop.
      await step.sleep(`observer-wait-v1-${round}`, wait);
    }
  }

  /** Hands the mail to the enrichment Workflow, which this one does not wait for. What a
   * failure leaves undone is listed in docs/processing-workflows.md#enrichment. */
  private async enrichSteps(
    step: WorkflowStep,
    params: ProcessingParams,
    imported: boolean,
    failed: Set<MailStage>,
  ) {
    const { rawKey, attempt } = params;
    try {
      await step.do("start-enrichment-v1", retry, () =>
        redacted("start-enrichment-v1", rawKey, () =>
          startEnrichment(this.env, { rawKey, attempt, imported }),
        ),
      );
    } catch (error) {
      logDeferred("mail_enrichment", rawKey, error);
      failed.add("mail_smime");
      if (!imported) failed.add("mail_bimi").add("attachment_conversion");
    }
  }

  /**
   * What a re-extraction rebuilds from the new extraction, as the steps of a new mail do:
   * the preview and code, reply links, correspondents and the lexical index. Each failure
   * is tried again by a task, as for a new mail. Nothing that routes, offers, pushes or fetches
   * runs: the mail is not new.
   */
  private async rebuildReadings(
    step: WorkflowStep,
    rawKey: string,
    instanceId: string,
    imported: boolean,
  ) {
    // A new extraction drops the conversions, which a task makes again.
    const failed = new Set<MailStage>(imported ? [] : ["attachment_conversion"]);
    const steps: [MailStage, string, WorkflowStepConfig, () => Promise<unknown>][] = [
      [
        "mail_preview",
        "extract-preview-v1",
        previewRetry,
        () => buildMailPreview(this.env, rawKey),
      ],
      [
        "mail_reply_links",
        "link-replies-v1",
        previewRetry,
        () => buildMailReplyLinks(this.env, rawKey),
      ],
      [
        "mail_correspondents",
        "list-correspondents-v1",
        previewRetry,
        () => buildMailCorrespondents(this.env, rawKey),
      ],
      [
        "content_search",
        "index-content-search-v1",
        retry,
        () => indexContentSearchSource(this.env, rawKey, instanceId),
      ],
    ];
    for (const [stage, name, config, build] of steps) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Steps run in order, as for a new mail.
        await step.do(name, config, () =>
          shown(this.env, name, rawKey, async () => (await build()) as Rpc.Serializable<unknown>),
        );
      } catch (error) {
        failed.add(stage);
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
    await stagesStep(this.env, step, rawKey, failed);
  }

  /** Routes a mail whose processing failed. */
  private async failureSteps(
    step: WorkflowStep,
    session: D1DatabaseSession,
    rawKey: string,
    instanceId: string,
  ) {
    try {
      const { status } = await step.do(
        "dispatch-routing-failure-v1",
        { ...retry, timeout: "3 minutes" },
        () =>
          shown(this.env, "dispatch-routing-failure-v1", rawKey, async () => {
            // Read here too: the attempt can fail before it was read above.
            const { keepRouting, imported } = await readAttempt(session, rawKey, instanceId);
            return keepRouting || imported
              ? { status: "kept" as const }
              : dispatchRoutingSource(this.env, rawKey, routingRuntime(this.env));
          }),
      );
      if (status !== "kept") await lookStep(this.env, step, rawKey, status);
    } catch (routingError) {
      logDeferred("routing_dispatch", rawKey, routingError);
      await lookStep(this.env, step, rawKey, null);
    }
  }

  override async run(
    event: WorkflowEvent<ProcessingParams | SmsProcessingParams>,
    step: WorkflowStep,
  ) {
    const sms = parseSmsParams(event.payload);
    if (sms && event.instanceId === smsInstanceId(sms.rawKey))
      return processSms(this.env, step, sms.rawKey);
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
    let attempt = { keepRouting: false, imported: false };
    try {
      const beginStep = `begin-${params.pipelineVersion}`;
      const active = await step.do(beginStep, retry, () =>
        redacted(beginStep, params.rawKey, () => beginProcessing(session, params)),
      );
      if (!active) return { status: "skipped" };
      const indexStep = `index-${params.pipelineVersion}`;
      const result = await step.do(indexStep, retry, () =>
        shown(this.env, indexStep, params.rawKey, async () => {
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
          // The head start at receipt has catalogued most live mail. A retry of a failed
          // mail looks at R2 again: what is there may have been repaired.
          if (params.attempt === 0 && (await catalogued(this.env.MAIL_CATALOG, params.rawKey)))
            return { ...CATALOGUED, changed: false };
          const observed = await indexArchiveSourceAgain(
            this.env.MAIL_ARCHIVE,
            this.env.MAIL_CATALOG,
            params.rawKey,
            { instanceId: event.instanceId, tries: INDEX_TRIES },
          );
          return { ...observed, changed: true };
        }),
      );
      // Read once, as the attempt was accepted: an attempt's mark never changes.
      attempt = await step.do("read-attempt-v2", retry, () =>
        redacted("read-attempt-v2", params.rawKey, () =>
          readAttempt(session, params.rawKey, event.instanceId),
        ),
      );
      const extraction = await step.do("extract-mime-v1", retry, () =>
        shown(this.env, "extract-mime-v1", params.rawKey, () =>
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
      const { indexed, issues, rawState, receiptState } = result;
      const catalog = { indexed, issues, rawState, receiptState };
      extracted = {
        status: attempt.keepRouting ? "reextracted" : "extracted",
        ...catalog,
        attachmentCount: extraction.attachmentCount,
      };
    } catch (error) {
      logDeferred("mail_processing", params.rawKey, error, "failed");
      const failed = await step.do("record-mime-failure-v1", retry, () =>
        redacted("record-mime-failure-v1", params.rawKey, () => failProcessing(session, params)),
      );
      // A failed outcome is notified too (ADR 0007). Routing reads the failed job itself,
      // so this step only spares the wait for the next scheduled pass. A failed
      // re-extraction left the complete extraction in place, and an imported mail is never
      // routed: nothing to notify.
      if (failed && !attempt.keepRouting && !attempt.imported) {
        await this.failureSteps(step, session, params.rawKey, event.instanceId);
      }
      throw new NonRetryableError(
        formatSafeError("Mail processing failed", safeErrorSummary(error)),
      );
    }
    if (attempt.keepRouting) {
      await this.rebuildReadings(step, params.rawKey, event.instanceId, attempt.imported);
      return extracted;
    }
    const failed = new Set<MailStage>();
    if (attempt.imported) {
      // Its header identity is left to the import, in ordered batches (ADR 0022).
      await indexReadings(this.env, step, params.rawKey, event.instanceId, failed);
      await this.enrichSteps(step, params, true, failed);
      await stagesStep(this.env, step, params.rawKey, failed);
      return extracted;
    }
    // Everything below this is for mail that has just arrived.
    // Routing cannot turn a successfully archived/extracted message into a MIME failure.
    // The last step has what it left undone looked at again (message-look.ts).
    // The list preview and verification code (ADR 0011) are built at the same time: neither
    // reads what the other writes, so the code shows without waiting for the classifier
    // and the notification webhook, and each step's failure stays its own. Both return
    // only a status.
    const preview = step
      .do("extract-preview-v1", previewRetry, () =>
        shown(this.env, "extract-preview-v1", params.rawKey, () =>
          buildMailPreview(this.env, params.rawKey),
        ),
      )
      .catch((error) => {
        failed.add("mail_preview");
        logDeferred("mail_preview", params.rawKey, error);
      });
    // The sign-in link the web client shows (docs/sign-in-links.md#in-the-web-client).
    // Not repaired by Cron: a link is shown for minutes, so a failed step leaves none.
    const signIn = step
      .do("sign-in-link-v1", signInRetry, () =>
        shown(this.env, "sign-in-link-v1", params.rawKey, () =>
          buildMailSignInLink(this.env, params.rawKey),
        ),
      )
      .catch((error) => {
        logDeferred("mail_sign_in_link", params.rawKey, error);
      });
    // The code or sign-in link, or the mail of a rule with `push`, pushed to the owner's
    // devices (ADR 0017 items 15 and 16), once
    // both are stored, beside routing and the steps below: it waits for an exclusive
    // owner's answer, never for the classifier, and nothing else waits for it until the
    // end. Not repaired by Cron: a push is worth only minutes.
    const pushing = Promise.all([preview, signIn]).then(() =>
      this.pushSteps(step, params.rawKey).catch((error) => {
        logDeferred("mail_push", params.rawKey, error);
      }),
    );
    const routing = step
      .do("dispatch-routing-v1", { ...retry, timeout: "3 minutes" }, () =>
        shown(this.env, "dispatch-routing-v1", params.rawKey, () =>
          dispatchRoutingSource(this.env, params.rawKey, routingRuntime(this.env)),
        ),
      )
      .then(
        ({ status }) => status,
        (error) => {
          logDeferred("routing_dispatch", params.rawKey, error);
          return null;
        },
      );
    // Copies for observers (ADR 0031), beside routing: no other step reads or waits for
    // what this does, and it ends no later than the push above when an owner is slow.
    const observing = this.observerSteps(step, params.rawKey).catch((error) => {
      logDeferred("mail_observers", params.rawKey, error);
      return false;
    });
    // The header identity and copy group (ADR 0004), now rather than at the next
    // scheduled pass (ADR 0022), so the list groups a new copy at once. Beside routing,
    // which writes the same row itself when it needs it first.
    const identityStep = `index-${IDENTITY_VERSION}`;
    const identity = step
      .do(identityStep, previewRetry, () =>
        shown(this.env, identityStep, params.rawKey, async () => {
          const status = await indexMailIdentity(this.env, params.rawKey);
          return { status, changed: status !== "absent" };
        }),
      )
      .catch((error) => {
        failed.add("mail_identity");
        logDeferred("mail_identity", params.rawKey, error);
      });
    await Promise.all([routing, preview, signIn, identity]);
    await indexReadings(this.env, step, params.rawKey, event.instanceId, failed);
    // After routing, whose decision the images and links need, and the lexical index, which
    // a converted attachment writes again.
    await this.enrichSteps(step, params, false, failed);
    await stagesStep(this.env, step, params.rawKey, failed);
    await pushing;
    await lookStep(this.env, step, params.rawKey, (await observing) ? await routing : null);
    return extracted;
  }
}
