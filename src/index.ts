// Mail content cannot choose actions; HTTP tools require server-resolved grants.
import { reconcileArchive } from "./catalog/reconcile.ts";
import { repairProcessing } from "./processing/processing-jobs.ts";
import { handleHttp } from "./http/http.ts";
import { applyProviderEvent, reconcileProviderEvents } from "./outbound/outbound-events.ts";
import { repairScheduledSends } from "./outbound/outbound-scheduler.ts";
import { pushFailedSends } from "./push/send-push.ts";
import { projectSentReplyParents, projectSentSearch } from "./outbound/outbound-sent.ts";
import { repairMailReplyLinks } from "./mail/mail-reply-links.ts";
import { repairMailListItems } from "./mail/mail-list-items.ts";
import { repairMailCorrespondents } from "./mail/mail-correspondents.ts";
import { indexSentBodies } from "./search/sent-body-search.ts";
import { cleanupAttachmentUploads } from "./outbound/attachment-upload.ts";
import { reconcileSms } from "./sms/sms-ingest.ts";
import { startSmsProcessing } from "./processing/sms-processing.ts";
import { repairContentSearch } from "./search/content-search.ts";
import { repairPluginDeliveries } from "./plugins/post-routing.ts";
import { repairMailPreviews } from "./processing/mail-preview.ts";
import { scrubMailSignInLinks } from "./processing/mail-sign-in-link.ts";
import { repairRoutingDispatch } from "./routing/routing-dispatch.ts";
import { repinOwnerManifests } from "./routing/routing-owner-repin.ts";
import { routingRuntime } from "./plugins/routing-runtime.ts";
import { repairMailIdentity } from "./catalog/mail-identity.ts";
import { receiveEmail } from "./ingress/email.ts";
import { logStageError } from "./shared/error-summary.ts";
import { DAILY_CRON } from "../worker-runtime.ts";

export { MailLive } from "./mail/mail-live.ts";
export { OutboundScheduler } from "./outbound/outbound-scheduler.ts";
export { MailEnrichment } from "./processing/enrichment-workflow.ts";
export { MailProcessing } from "./processing/mail-processing.ts";
export { ReceiptRunner } from "./ingress/receipt-runner.ts";
export { PstImport, TakeoutImport } from "./importers/imports.ts";

/** What only needs to run once a day. */
async function sweepDaily(env: Env): Promise<void> {
  try {
    // A new upload clears the expired ones too; this covers the last ones before a pause.
    const uploads = await cleanupAttachmentUploads(env);
    console.log(JSON.stringify({ event: "attachment_upload_cleanup", ...uploads }));
  } catch (error) {
    logStageError("attachment_upload_cleanup", "deferred", error);
    throw new Error("The daily sweep did not complete", { cause: error });
  }
}

export default {
  fetch: handleHttp,
  async queue(batch, env): Promise<void> {
    if (batch.queue !== "fumi-delivery-events") throw new Error("Unexpected delivery queue");
    let stored = 0;
    for (const message of batch.messages) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Bound receipt processing and ack only persisted events.
        await applyProviderEvent(env, message.body);
        message.ack();
        stored += 1;
      } catch (error) {
        // Back off so a short D1 or R2 outage cannot spend every Queue retry
        // before the event is stored: 30 s doubling per attempt, at most 15 min.
        const attempt = Number.isSafeInteger(message.attempts) ? Math.max(message.attempts, 1) : 1;
        message.retry({ delaySeconds: Math.min(30 * 2 ** Math.min(attempt - 1, 5), 900) });
        logStageError("delivery_event", "deferred", error);
      }
    }
    if (!stored) return;
    try {
      const failures = await pushFailedSends(env);
      if (failures.failed) console.log(JSON.stringify({ event: "send_failure_push", ...failures }));
    } catch (error) {
      // The events are stored: the scheduled handler finds the failure again.
      logStageError("send_failure_push", "deferred", error);
    }
  },
  async scheduled(controller, env): Promise<void> {
    if (controller.cron === DAILY_CRON) return sweepDaily(env);
    let failed = false;
    // First: a send whose alarm was lost has 15 minutes, and the other stages take their time.
    try {
      const schedules = await repairScheduledSends(env);
      console.log(JSON.stringify({ event: "scheduled_sends", by: "repair", ...schedules }));
      if (schedules.deferred || schedules.armed === false) failed = true;
    } catch (error) {
      logStageError("scheduled_sends", "deferred", error);
      failed = true;
    }
    try {
      const result = await reconcileArchive(env.MAIL_ARCHIVE, env.MAIL_CATALOG);
      console.log(JSON.stringify({ event: "archive_reconcile", ...result }));
    } catch (error) {
      // Storage errors can include private keys or SQL parameters; log only sanitized diagnostics (#816).
      logStageError("archive_reconcile", "failed", error);
      failed = true;
    }
    try {
      const processing = await repairProcessing(
        env.MAIL_CATALOG,
        env.MAIL_PROCESSING,
        Date.now(),
        true,
      );
      console.log(JSON.stringify({ event: "processing_repair", ...processing }));
    } catch (error) {
      logStageError("processing_repair", "failed", error);
      failed = true;
    }
    try {
      const identity = await repairMailIdentity(env, undefined, undefined, true);
      console.log(JSON.stringify({ event: "mail_identity", ...identity }));
    } catch (error) {
      logStageError("mail_identity", "deferred", error);
      failed = true;
    }
    // A stage of this pass imports its heavy modules itself, so that a cold start for mail
    // or a request evaluates none of them (#768).
    try {
      const [{ repairAttachmentConversions }, { resolveAttachmentPasswords }] = await Promise.all([
        import("./extraction/attachment-conversion.ts"),
        import("./extraction/attachment-passwords.ts"),
      ]);
      const conversions = await repairAttachmentConversions({
        ...env,
        resolveAttachmentPasswords: (input) => resolveAttachmentPasswords(env, input),
      });
      console.log(JSON.stringify({ event: "attachment_conversion_repair", ...conversions }));
    } catch (error) {
      logStageError("attachment_conversion_repair", "deferred", error);
      failed = true;
    }
    try {
      const previews = await repairMailPreviews(env, Date.now(), true);
      console.log(JSON.stringify({ event: "mail_preview_repair", ...previews }));
    } catch (error) {
      logStageError("mail_preview_repair", "deferred", error);
      failed = true;
    }
    try {
      const signIn = await scrubMailSignInLinks(env);
      console.log(JSON.stringify({ event: "mail_sign_in_links", ...signIn }));
    } catch (error) {
      logStageError("mail_sign_in_links", "deferred", error);
      failed = true;
    }
    try {
      const links = await repairMailReplyLinks(env, Date.now(), true);
      console.log(JSON.stringify({ event: "mail_reply_links", ...links }));
    } catch (error) {
      logStageError("mail_reply_links", "deferred", error);
      failed = true;
    }
    try {
      const correspondents = await repairMailCorrespondents(env, Date.now(), true);
      console.log(JSON.stringify({ event: "mail_correspondents", ...correspondents }));
    } catch (error) {
      logStageError("mail_correspondents", "deferred", error);
      failed = true;
    }
    try {
      const search = await repairContentSearch(env, Date.now(), true);
      console.log(JSON.stringify({ event: "content_search_repair", ...search }));
    } catch (error) {
      logStageError("content_search_repair", "deferred", error);
      failed = true;
    }
    try {
      const { resumeImports } = await import("./importers/resume-imports.ts");
      if (!(await resumeImports(env))) failed = true;
    } catch (error) {
      logStageError("bulk_imports", "deferred", error);
      failed = true;
    }
    try {
      // Before the dispatch repair, so a newly pinned revision is taken up in the same pass.
      const repin = await repinOwnerManifests(env);
      const refused = repin.owners.some((owner) => owner.outcome.startsWith("refused_"));
      // A refused publication stays refused until the owner fixes it: an error log, but not
      // a failed pass every five minutes. The dispatch repair below reports a bad rule set.
      if (repin.status === "invalid_config" || refused) {
        console.error(JSON.stringify({ event: "owner_manifest_repin", ...repin }));
      } else {
        console.log(JSON.stringify({ event: "owner_manifest_repin", ...repin }));
      }
    } catch (error) {
      logStageError("owner_manifest_repin", "deferred", error);
      failed = true;
    }
    try {
      const routing = await repairRoutingDispatch(env, routingRuntime(env), undefined, true);
      if (["invalid_config", "stale"].includes(routing.status)) failed = true;
      console.log(JSON.stringify({ event: "routing_dispatch", ...routing }));
    } catch (error) {
      logStageError("routing_dispatch", "deferred", error);
      failed = true;
    }
    try {
      // After the repairs above, whose writes mark items. A reader refreshes them too.
      const items = await repairMailListItems(env);
      console.log(JSON.stringify({ event: "mail_list_items", ...items }));
      if (items.failed) failed = true;
    } catch (error) {
      logStageError("mail_list_items", "deferred", error);
      failed = true;
    }
    try {
      const outbound = await reconcileProviderEvents(env);
      console.log(JSON.stringify({ event: "outbound_reconcile", ...outbound }));
    } catch (error) {
      logStageError("outbound_reconcile", "deferred", error);
      failed = true;
    }
    try {
      const sent = await projectSentSearch(env);
      console.log(JSON.stringify({ event: "sent_search_projection", ...sent }));
    } catch (error) {
      logStageError("sent_search_projection", "deferred", error);
      failed = true;
    }
    try {
      const sent = await projectSentReplyParents(env);
      console.log(JSON.stringify({ event: "sent_reply_projection", ...sent }));
    } catch (error) {
      logStageError("sent_reply_projection", "deferred", error);
      failed = true;
    }
    try {
      const failures = await pushFailedSends(env);
      console.log(JSON.stringify({ event: "send_failure_push", ...failures }));
    } catch (error) {
      logStageError("send_failure_push", "deferred", error);
      failed = true;
    }
    try {
      const sms = await reconcileSms(env, Date.now(), (key) => startSmsProcessing(env, key));
      if (sms.invalid) {
        // A raw SMS object without trustworthy metadata needs an operator; it is never
        // turned into a row.
        console.error(JSON.stringify({ event: "sms_reconcile", ...sms }));
        failed = true;
      } else console.log(JSON.stringify({ event: "sms_reconcile", ...sms }));
    } catch (error) {
      logStageError("sms_reconcile", "deferred", error);
      failed = true;
    }
    try {
      const bodies = await indexSentBodies(env);
      // A row whose input could not be read or published stays for the next run, and
      // marks this run failed so that repeated request failures are visible.
      if (bodies.deferred > 0) {
        console.error(JSON.stringify({ event: "sent_body_search", ...bodies }));
        failed = true;
      } else console.log(JSON.stringify({ event: "sent_body_search", ...bodies }));
    } catch (error) {
      logStageError("sent_body_search", "deferred", error);
      failed = true;
    }
    // After the dispatch repair and everything else but the senders' checks: a plugin
    // that does not answer holds nothing up (ADR 0031).
    try {
      const plugins = await repairPluginDeliveries(env);
      console.log(JSON.stringify({ event: "plugin_deliveries", ...plugins }));
    } catch (error) {
      logStageError("plugin_deliveries", "deferred", error);
      failed = true;
    }
    // Last: it fetches from senders' hosts and draws logos, the slowest pass here.
    try {
      const { repairMailBimi } = await import("./security/bimi.ts");
      const bimi = await repairMailBimi(env);
      console.log(JSON.stringify({ event: "mail_bimi", ...bimi }));
    } catch (error) {
      logStageError("mail_bimi", "deferred", error);
      failed = true;
    }
    // S/MIME signatures (ADR 0024): retries and mail archived before the check started.
    try {
      const { repairMailSmime } = await import("./security/smime-check.ts");
      const smime = await repairMailSmime(env);
      console.log(JSON.stringify({ event: "mail_smime", ...smime }));
    } catch (error) {
      logStageError("mail_smime", "deferred", error);
      failed = true;
    }
    if (failed) throw new Error("Archive reconciliation did not complete");
  },
  email: receiveEmail,
} satisfies ExportedHandler<Env>;
