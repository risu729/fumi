// Mail content cannot choose actions; HTTP tools require server-resolved grants.
import { reconcileArchive } from "./catalog/reconcile.ts";
import { repairProcessing } from "./processing/processing-jobs.ts";
import { handleHttp } from "./http/http.ts";
import { applyProviderEvent, reconcileProviderEvents } from "./outbound/outbound-events.ts";
import { repairScheduledSends } from "./outbound/outbound-scheduler.ts";
import { pushFailedSends } from "./push/send-push.ts";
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
import { handleMailTasks, pushFailedSendsOrQueue, retryDelay } from "./processing/mail-tasks.ts";
import { scrubMailSignInLinks } from "./processing/mail-sign-in-link.ts";
import { repairRoutingDispatch } from "./routing/routing-dispatch.ts";
import { repinOwnerManifests } from "./routing/routing-owner-repin.ts";
import { routingRuntime } from "./plugins/routing-runtime.ts";
import { repairMailIdentity } from "./catalog/mail-identity.ts";
import { receiveEmail } from "./ingress/email.ts";
import { logStageError } from "./shared/error-summary.ts";
import {
  DAILY_CRON,
  DELIVERY_EVENTS_QUEUE,
  HOURLY_CRON,
  MAIL_TASKS_QUEUE,
  REPAIR_CRON,
} from "../worker-runtime.ts";

export { MailLive } from "./mail/mail-live.ts";
export { OutboundScheduler } from "./outbound/outbound-scheduler.ts";
export { MailEnrichment } from "./processing/enrichment-workflow.ts";
export { MailProcessing } from "./processing/mail-processing.ts";
export { ReceiptRunner } from "./ingress/receipt-runner.ts";
export { PstImport, TakeoutImport } from "./importers/imports.ts";

/** One stage of a cron run. False when it did not do all of its work. */
type Stage = (env: Env) => Promise<boolean>;

/** A stage that logs its result as `event`. A failure holds no other stage. */
const stage =
  <Result extends object>(
    event: string,
    work: (env: Env) => Promise<Result>,
    incomplete: (result: Result) => boolean = () => false,
  ): Stage =>
  async (env) => {
    try {
      const result = await work(env);
      const failed = incomplete(result);
      const line = JSON.stringify({ event, ...result });
      if (failed) console.error(line);
      else console.log(line);
      return !failed;
    } catch (error) {
      // Storage errors can hold private keys or SQL parameters: only a safe summary is logged
      // (#816).
      logStageError(event, "deferred", error);
      return false;
    }
  };

/**
 * What the crons do, in this order. Nothing is added here because it is easy to find in D1:
 * work that an event starts, and its retries, are tasks or Workflow steps (AGENTS.md).
 * test/cron-stages.test.ts holds the list of what is allowed.
 */
const CRON_STAGES: Record<string, readonly Stage[]> = {
  [DAILY_CRON]: [
    // A new upload clears the expired ones too; this covers the last ones before a pause.
    stage("attachment_upload_cleanup", cleanupAttachmentUploads),
  ],
  // What a lost or given up task left undone (docs/mail-tasks.md#the-hourly-sweep).
  [HOURLY_CRON]: [
    stage("outbound_reconcile", reconcileProviderEvents),
    stage("send_failure_push", pushFailedSends),
    stage(
      "sent_body_search",
      (env) => indexSentBodies(env),
      ({ deferred }) => deferred > 0,
    ),
    // Only while an import is configured (docs/bulk-imports.md).
    resumeBulkImports,
  ],
  [REPAIR_CRON]: [
    // First: a send whose alarm was lost has 15 minutes, and the other stages take their time.
    stage(
      "scheduled_sends",
      async (env) => ({ by: "repair", ...(await repairScheduledSends(env)) }),
      ({ deferred, armed }) => deferred > 0 || armed === false,
    ),
    stage("archive_reconcile", (env) => reconcileArchive(env.MAIL_ARCHIVE, env.MAIL_CATALOG)),
    stage("processing_repair", (env) =>
      repairProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, Date.now(), true),
    ),
    stage("mail_identity", (env) => repairMailIdentity(env, undefined, undefined, true)),
    // A stage imports its heavy modules itself, so that a cold start for mail or a request
    // evaluates none of them (#768).
    stage("attachment_conversion_repair", async (env) => {
      const [{ repairAttachmentConversions }, { resolveAttachmentPasswords }] = await Promise.all([
        import("./extraction/attachment-conversion.ts"),
        import("./extraction/attachment-passwords.ts"),
      ]);
      return repairAttachmentConversions({
        ...env,
        resolveAttachmentPasswords: (input) => resolveAttachmentPasswords(env, input),
      });
    }),
    stage("mail_preview_repair", (env) => repairMailPreviews(env, Date.now(), true)),
    stage("mail_sign_in_links", (env) => scrubMailSignInLinks(env)),
    stage("mail_reply_links", (env) => repairMailReplyLinks(env, Date.now(), true)),
    stage("mail_correspondents", (env) => repairMailCorrespondents(env, Date.now(), true)),
    stage("content_search_repair", (env) => repairContentSearch(env, Date.now(), true)),
    // Before the dispatch repair, so a newly pinned revision is taken up in the same pass.
    repinOwners,
    stage(
      "routing_dispatch",
      (env) => repairRoutingDispatch(env, routingRuntime(env), undefined, true),
      ({ status }) => status === "invalid_config" || status === "stale",
    ),
    // After the repairs above, whose writes mark items. A reader refreshes them too.
    stage(
      "mail_list_items",
      (env) => repairMailListItems(env),
      ({ failed }) => Boolean(failed),
    ),
    // A raw SMS object without trustworthy metadata needs an operator; it is never turned
    // into a row.
    stage(
      "sms_reconcile",
      (env) => reconcileSms(env, Date.now(), (key) => startSmsProcessing(env, key)),
      ({ invalid }) => Boolean(invalid),
    ),
    // After the dispatch repair and everything else but the senders' checks: a plugin that
    // does not answer holds nothing up (ADR 0031).
    stage("plugin_deliveries", (env) => repairPluginDeliveries(env)),
    // Last: it fetches from senders' hosts and draws logos, the slowest stage here.
    stage("mail_bimi", async (env) => {
      const { repairMailBimi } = await import("./security/bimi.ts");
      return repairMailBimi(env);
    }),
    // S/MIME signatures (ADR 0024): retries and mail archived before the check started.
    stage("mail_smime", async (env) => {
      const { repairMailSmime } = await import("./security/smime-check.ts");
      return repairMailSmime(env);
    }),
  ],
};

/** Logs each configured import itself. */
async function resumeBulkImports(env: Env): Promise<boolean> {
  try {
    const { resumeImports } = await import("./importers/resume-imports.ts");
    return await resumeImports(env);
  } catch (error) {
    logStageError("bulk_imports", "deferred", error);
    return false;
  }
}

/** A refused publication stays refused until the owner fixes it: an error log, but not a
 * failed run every five minutes. The dispatch repair reports a bad rule set. */
async function repinOwners(env: Env): Promise<boolean> {
  try {
    const repin = await repinOwnerManifests(env);
    const refused = repin.owners.some((owner) => owner.outcome.startsWith("refused_"));
    const line = JSON.stringify({ event: "owner_manifest_repin", ...repin });
    if (repin.status === "invalid_config" || refused) console.error(line);
    else console.log(line);
    return true;
  } catch (error) {
    logStageError("owner_manifest_repin", "deferred", error);
    return false;
  }
}

export default {
  fetch: handleHttp,
  async queue(batch, env): Promise<void> {
    // Each Queue has one sender: what Cloudflare says about a delivery is never mixed with
    // what fumi asks of itself.
    if (batch.queue === MAIL_TASKS_QUEUE) return handleMailTasks(batch, env);
    if (batch.queue !== DELIVERY_EVENTS_QUEUE) throw new Error("Unexpected queue");
    let stored = 0;
    for (const message of batch.messages) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Bound receipt processing and ack only persisted events.
        await applyProviderEvent(env, message.body);
        message.ack();
        stored += 1;
      } catch (error) {
        message.retry({ delaySeconds: retryDelay(message) });
        logStageError("delivery_event", "deferred", error);
      }
    }
    if (!stored) return;
    const failures = await pushFailedSendsOrQueue(env);
    if (failures?.failed) console.log(JSON.stringify({ event: "send_failure_push", ...failures }));
  },
  async scheduled(controller, env): Promise<void> {
    const stages = CRON_STAGES[controller.cron];
    if (!stages) throw new Error("Unexpected cron");
    let complete = true;
    for (const run of stages) {
      // oxlint-disable-next-line no-await-in-loop -- In order, and one at a time.
      if (!(await run(env))) complete = false;
    }
    if (!complete) throw new Error(`The cron ${controller.cron} did not complete`);
  },
  email: receiveEmail,
} satisfies ExportedHandler<Env>;
