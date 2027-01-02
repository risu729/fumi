import { bindings, defineConfig, exports, triggers } from "cf/config";
import { loadEnv } from "vite";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import {
  ARCHIVE_EVENTS_QUEUE,
  compatibilityDate,
  DAILY_CRON,
  DELIVERY_EVENTS_QUEUE,
  HOURLY_CRON,
  MAIL_TASKS_QUEUE,
  REPAIR_CRON,
} from "./worker-runtime.ts";
import { routingRpcOwners } from "./routing-rpc-options.ts";
import { anthropicFederation } from "./anthropic-federation-options.ts";

const catalogId = loadEnv("production", ".", "FUMI_CATALOG_DATABASE_ID")[
  "FUMI_CATALOG_DATABASE_ID"
];
const optional = loadEnv("production", ".", "FUMI_");
const pdfParser = optional["FUMI_PDF_PARSER_ENABLED"] === "1";
const documents = optional["FUMI_DOCUMENT_CONVERSION_ENABLED"] === "1";
const ocrInstance = optional["FUMI_ATTACHMENT_OCR_INSTANCE"];
const federation = anthropicFederation(optional["FUMI_ANTHROPIC_FEDERATION"]);
const routingRpcOwnerList = routingRpcOwners(optional["FUMI_ROUTING_RPC_OWNERS"]);
if (ocrInstance && !/^[a-z0-9_]+(?:-[a-z0-9_]+)*$/.test(ocrInstance))
  throw new Error("Invalid attachment OCR instance name");

export default defineConfig({
  worker: {
    name: "fumi",
    entrypoint,
    compatibilityDate,
    // The hostname fumi.takuk.me is managed in risu729/infra. cf turns workers.dev on for a
    // Worker that declares no hostname here, unless this is false.
    workersDev: false,
    // The web client's files (ADR 0013). The Worker runs first for every path, so a file
    // is served only after the Access JWT check in src/http/http.ts.
    assets: { runWorkerFirst: true },
    exports: {
      // The open mail lists' WebSockets (ADR 0026). It stores nothing but its alarm.
      MailLive: exports.durableObject({ storage: "sqlite" }),
      // The first steps of a new live mail (ADR 0029). It stores nothing.
      ReceiptRunner: exports.durableObject({ storage: "sqlite" }),
      // Submits scheduled sends at their time (ADR 0025). It stores nothing but its alarm.
      OutboundScheduler: exports.durableObject({ storage: "sqlite" }),
      // Mail and SMS as they come, and every imported mail.
      // Measured 2027-01-02: live mail needs about three instances at once.
      // Choice: the rest is for an import beside it. More would compete for the one catalog.
      // Retention: a second start of a mail does nothing only while its instance is kept, so it
      // has to outlast `PROCESSING_LIMITS.dispatchWindowMs`, a day.
      MailProcessing: exports.workflow({
        name: "fumi-mail-processing",
        concurrency: { limit: 25 },
        defaultRetention: { successRetention: "3 days", errorRetention: "3 days" },
      }),
      // Images, links, logos, signatures and attachment text, after MailProcessing (#773).
      // From: the limits there, as one enrichment follows each mail at most.
      MailEnrichment: exports.workflow({
        name: "fumi-mail-enrichment",
        concurrency: { limit: 25 },
        defaultRetention: { successRetention: "3 days", errorRetention: "3 days" },
      }),
      // Choice: an import is one long run over one file, and two would compete for the catalog.
      // Platform: 30 days is the longest retention. A run is looked into days after it ended.
      TakeoutImport: exports.workflow({
        name: "fumi-gmail-takeout",
        concurrency: { limit: 1 },
        defaultRetention: { successRetention: "30 days", errorRetention: "30 days" },
      }),
      PstImport: exports.workflow({
        name: "fumi-pst-import",
        concurrency: { limit: 1 },
        defaultRetention: { successRetention: "30 days", errorRetention: "30 days" },
      }),
    },
    env: {
      // Named RPC owners (ADR 0014): the owner at index i is ROUTING_OWNER_RPC_<i>, and
      // ROUTING_RPC_OWNERS maps each adoption serviceRef to its index and identity.
      ...(routingRpcOwnerList.length > 0
        ? {
            ROUTING_RPC_OWNERS: bindings.text(
              JSON.stringify(
                routingRpcOwnerList.map(({ ref, worker, exportName }) => ({
                  ref,
                  identity: JSON.stringify([worker, exportName]),
                })),
              ),
            ),
          }
        : {}),
      ...Object.fromEntries(
        routingRpcOwnerList.map(({ worker, exportName }, index) => [
          `ROUTING_OWNER_RPC_${index}`,
          bindings.worker({ worker, exportName }),
        ]),
      ),
      // The relay that receives the notifications (docs/routing-dispatch.md).
      TAYORI: bindings.worker({ worker: "tayori", exportName: "FumiNotification" }),
      ...(pdfParser ? { PDF_LOADER: bindings.workerLoader() } : {}),
      ...(documents ? { AI: bindings.ai() } : {}),
      ...(ocrInstance ? { ATTACHMENT_OCR: bindings.aiSearch({ name: ocrInstance }) } : {}),
      // Claude without a stored key (docs/anthropic-federation.md).
      ...(federation
        ? { CLAUDE: bindings.federatedCredential({ provider: "anthropic", ...federation }) }
        : {}),
      ASSETS: bindings.assets(),
      MAIL_ARCHIVE: bindings.r2({ name: "fumi-mail" }),
      // Google Takeout mbox files for the Gmail backfill (ADR 0004) and converted Outlook
      // PST exports (ADR 0006). Only the TakeoutImport and PstImport Workflows read it;
      // nothing writes it.
      TAKEOUT_ARCHIVE: bindings.r2({ name: "fumi-takeout" }),
      MAIL_CATALOG: bindings.d1({
        name: "fumi-catalog",
        ...(catalogId ? { id: catalogId } : {}),
      }),
      FORWARD_TO: bindings.secret(),
      EMAIL: bindings.sendEmail(),
      ACCESS_ISSUER: bindings.secret(),
      ACCESS_AUDIENCE: bindings.secret(),
      API_ORIGIN: bindings.secret(),
      MAIL_GRANTS: bindings.secret(),
      MAIL_LIVE: bindings.durableObject({ worker: "fumi", exportName: "MailLive" }),
      RECEIPT_RUNNER: bindings.durableObject({ worker: "fumi", exportName: "ReceiptRunner" }),
      OUTBOUND_SCHEDULER: bindings.durableObject({
        worker: "fumi",
        exportName: "OutboundScheduler",
      }),
      // fumi's own tasks, done later or again (docs/mail-tasks.md). risu729/infra makes it.
      MAIL_TASKS: bindings.queue({ name: MAIL_TASKS_QUEUE }),
      MAIL_PROCESSING: bindings.workflow({
        name: "fumi-mail-processing",
        worker: "fumi",
        exportName: "MailProcessing",
      }),
      MAIL_ENRICHMENT: bindings.workflow({
        name: "fumi-mail-enrichment",
        worker: "fumi",
        exportName: "MailEnrichment",
      }),
      GMAIL_TAKEOUT: bindings.workflow({
        name: "fumi-gmail-takeout",
        worker: "fumi",
        exportName: "TakeoutImport",
      }),
      PST_IMPORT: bindings.workflow({
        name: "fumi-pst-import",
        worker: "fumi",
        exportName: "PstImport",
      }),
    },
    // Set explicitly: for an unset value cf sends no preview setting at deploy
    // (getSubdomainValues) and leaves it to the API.
    previewUrls: false,
    triggers: [
      triggers.scheduled({ schedule: REPAIR_CRON }),
      triggers.scheduled({ schedule: HOURLY_CRON }),
      triggers.scheduled({ schedule: DAILY_CRON }),
      triggers.queue({
        name: DELIVERY_EVENTS_QUEUE,
        deadLetterQueue: `${DELIVERY_EVENTS_QUEUE}-dlq`,
        // Measured 2027-01-02: 468 sends in all, to 4 recipients at most, so a batch is rare.
        maxBatchSize: 10,
        maxRetries: 5,
      }),
      // R2's notifications (docs/archive-catalog.md#archive-events). risu729/infra makes the
      // Queue and the rules. The wait gives a mail's own request the time to finish.
      // Platform: 100 messages is the largest batch.
      // Measured 2027-01-02: 20 s is longer than an `email()` event takes (17 s at the 99.9th
      // percentile).
      triggers.queue({
        name: ARCHIVE_EVENTS_QUEUE,
        deadLetterQueue: `${ARCHIVE_EVENTS_QUEUE}-dlq`,
        maxBatchSize: 100,
        maxBatchTimeout: 20,
        maxConcurrency: 1,
        maxRetries: 5,
      }),
      // A small batch, because its tasks run at once and each may hold a mail in memory.
      // Measured 2027-01-02: 3 of 4,401 live mails are over 10 MiB. Reading one of the largest
      // size takes some 80 MB of the isolate's 128 (docs/mime-extraction.md).
      triggers.queue({
        name: MAIL_TASKS_QUEUE,
        deadLetterQueue: `${MAIL_TASKS_QUEUE}-dlq`,
        maxBatchSize: 5,
        maxRetries: 5,
      }),
    ],
    observability: {
      enabled: true,
      // Set explicitly: cf omits an unset rate, and its default is set by the API.
      headSamplingRate: 1,
      issues: { enabled: true },
      traces: { enabled: true, headSamplingRate: 0.01 },
    },
  },
});
