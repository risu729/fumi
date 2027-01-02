// Mail content cannot choose actions; HTTP tools require server-resolved grants.
import { repairProcessing } from "./processing/processing-jobs.ts";
import { handleHttp } from "./http/http.ts";
import { applyProviderEvent, reconcileProviderEvents } from "./outbound/outbound-events.ts";
import { repairScheduledSends } from "./outbound/outbound-scheduler.ts";
import { pushFailedSends } from "./push/send-push.ts";
import { repairMailListItems } from "./mail/mail-list-items.ts";
import { cleanupAttachmentUploads } from "./outbound/attachment-upload.ts";
import { handleArchiveEvents } from "./processing/archive-events.ts";
import { auditRecentArchive } from "./processing/archive-recovery.ts";
import { fillStage } from "./processing/mail-stages.ts";
import { handleMailTasks, pushFailedSendsOrQueue, retryDelay } from "./processing/mail-tasks.ts";
import { sweepMessages } from "./processing/message-sweep.ts";
import { scrubMailSignInLinks } from "./processing/mail-sign-in-link.ts";
import { expireSignInDeliveries } from "./plugins/deliveries.ts";
import { expireSignInRows } from "./routing/routing-dispatch-outbox.ts";
import { repinOwnerManifests } from "./routing/routing-owner-repin.ts";
import { receiveEmail } from "./ingress/email.ts";
import { logStageError } from "./shared/error-summary.ts";
import { queueMessageLook } from "./shared/mail-tasks.ts";
import {
  ARCHIVE_EVENTS_QUEUE,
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

/** One stage of a cron run, which was due at `now`. False when it did not do all of its work. */
type Stage = (env: Env, now: number) => Promise<boolean>;

/** A stage that logs its result as `event`. A failure holds no other stage. */
const stage =
  <Result extends object>(
    event: string,
    work: (env: Env, now: number) => Promise<Result>,
    /** Whether the result is an error: the log line is one, and the run fails. */
    incomplete: (result: Result) => boolean = () => false,
    /** Whether the log line is an error although the run did its work. */
    refused: (result: Result) => boolean = () => false,
  ): Stage =>
  async (env, now) => {
    const started = Date.now();
    try {
      const result = await work(env, now);
      const failed = incomplete(result);
      const line = JSON.stringify({ event, ...result, durationMs: Date.now() - started });
      if (failed || refused(result)) console.error(line);
      else console.log(line);
      return !failed;
    } catch (error) {
      // Storage errors can hold private keys or SQL parameters: only a safe summary is logged
      // (#816).
      logStageError(event, "deferred", error, { durationMs: Date.now() - started });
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
    stage("attachment_upload_cleanup", (env) => cleanupAttachmentUploads(env)),
  ],
  // What a lost or given up task left undone (docs/mail-tasks.md#the-hourly-sweep).
  [HOURLY_CRON]: [
    // First, as it is short. Codes and links leave D1 after 15 minutes through a look at their
    // message (ADR 0014 decision 9); this is for a look that was lost.
    stage("sign_in_offers", async (env) => {
      const db = env.MAIL_CATALOG.withSession("first-primary");
      await Promise.all([expireSignInRows(db, Date.now()), expireSignInDeliveries(db, Date.now())]);
      return {};
    }),
    // Before the sweep: what it finds is routed by its own Workflow.
    stage("archive_audit", auditRecentArchive, ({ failed }) => failed > 0),
    stage("processing_repair", (env) =>
      repairProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, Date.now(), true, (rawKey) =>
        queueMessageLook(env, rawKey),
      ),
    ),
    stage(
      "message_sweep",
      (env) => sweepMessages(env),
      ({ routing }) => routing === "invalid_config" || routing === "stale",
    ),
    // A refused manifest stays refused until the owner fixes it: an error log, but not a failed
    // run every hour. The sweep above reports a bad rule set.
    stage(
      "owner_manifest_repin",
      (env) => repinOwnerManifests(env),
      undefined,
      ({ status, owners }) =>
        status === "invalid_config" || owners.some(({ outcome }) => outcome.startsWith("refused_")),
    ),
    stage("outbound_reconcile", (env) => reconcileProviderEvents(env)),
    stage("send_failure_push", (env) => pushFailedSends(env)),
    // Only while an import is configured (docs/bulk-imports.md).
    resumeBulkImports,
    // Each goes on in tasks when it leaves work (src/processing/mail-stages.ts).
    stage("mail_identity", (env) => fillStage(env, "mail_identity")),
    stage("mail_preview", (env) => fillStage(env, "mail_preview")),
    stage("mail_sign_in_links", (env) => scrubMailSignInLinks(env)),
    stage("mail_reply_links", (env) => fillStage(env, "mail_reply_links")),
    stage("mail_correspondents", (env) => fillStage(env, "mail_correspondents")),
    stage("attachment_conversion", (env) => fillStage(env, "attachment_conversion")),
    // After the conversions, which change what is searched.
    stage("content_search", (env) => fillStage(env, "content_search")),
    // These two fetch from other hosts.
    stage("mail_bimi", (env) => fillStage(env, "mail_bimi")),
    stage("mail_smime", (env) => fillStage(env, "mail_smime")),
    // Last: after the stages above, whose writes mark items. A reader refreshes them too.
    stage(
      "mail_list_items",
      (env) => repairMailListItems(env),
      ({ failed }) => Boolean(failed),
    ),
  ],
  [REPAIR_CRON]: [
    // Alone: a send whose alarm was lost has 15 minutes (ADR 0025).
    stage(
      "scheduled_sends",
      async (env) => ({ by: "repair", ...(await repairScheduledSends(env)) }),
      ({ deferred, armed }) => deferred > 0 || armed === false,
    ),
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

export default {
  fetch: handleHttp,
  async queue(batch, env): Promise<void> {
    // Each Queue has one sender: what Cloudflare says about a delivery is never mixed with
    // what fumi asks of itself.
    if (batch.queue === MAIL_TASKS_QUEUE) return handleMailTasks(batch, env);
    if (batch.queue === ARCHIVE_EVENTS_QUEUE) return handleArchiveEvents(batch, env);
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
      if (!(await run(env, controller.scheduledTime))) complete = false;
    }
    if (!complete) throw new Error(`The cron ${controller.cron} did not complete`);
  },
  email: receiveEmail,
} satisfies ExportedHandler<Env>;
