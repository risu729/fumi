import { bindings, defineConfig, exports, triggers } from "cf/config";
import { loadEnv } from "vite";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { compatibilityDate } from "./worker-runtime.ts";
import { offerAudience, routingRpcOptions, routingRpcOwners } from "./routing-rpc-options.ts";
import { anthropicFederation } from "./anthropic-federation-options.ts";
import { ingressMode } from "./ingress-options.ts";

const catalogId = loadEnv("production", ".", "FUMI_CATALOG_DATABASE_ID")[
  "FUMI_CATALOG_DATABASE_ID"
];
const optional = loadEnv("production", ".", "FUMI_");
const ingress = ingressMode(optional["FUMI_INGRESS_MODE"]);
const pdfParser = optional["FUMI_PDF_PARSER_ENABLED"] === "1";
const documents = optional["FUMI_DOCUMENT_CONVERSION_ENABLED"] === "1";
const ocrInstance = optional["FUMI_ATTACHMENT_OCR_INSTANCE"];
const searchInstance = optional["FUMI_MANAGED_SEARCH_INSTANCE"];
const routingRpc = routingRpcOptions(optional);
const federation = anthropicFederation(optional["FUMI_ANTHROPIC_FEDERATION"]);
const routingRpcOwnerList = routingRpcOwners(optional["FUMI_ROUTING_RPC_OWNERS"]);
for (const name of [ocrInstance, searchInstance]) {
  if (name && !/^[a-z0-9_]+(?:-[a-z0-9_]+)*$/.test(name))
    throw new Error("Invalid managed search instance name");
}

export default defineConfig({
  worker: {
    name: "fumi",
    entrypoint,
    compatibilityDate,
    // The hostname fumi.takuk.me is managed in risu729/infra. cf turns workers.dev on for a
    // Worker that declares no hostname here, unless this is false.
    workersDev: false,
    // The web client's files (ADR 0013). The Worker runs first for every path, so a file
    // is served only after the Access JWT check in src/http.ts.
    assets: { runWorkerFirst: true },
    exports: {
      // The open mail lists' WebSockets (ADR 0026). It stores nothing but its alarm.
      MailLive: exports.durableObject({ storage: "sqlite" }),
      // The first steps of a new live mail (ADR 0029). It stores nothing.
      ReceiptRunner: exports.durableObject({ storage: "sqlite" }),
      MailProcessing: exports.workflow({
        name: "fumi-mail-processing",
        concurrency: { limit: 25 },
        defaultRetention: { successRetention: "3 days", errorRetention: "3 days" },
      }),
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
      ...(routingRpc
        ? {
            ROUTING_DISPATCH_RPC: bindings.worker(routingRpc),
            ROUTING_DISPATCH_RPC_IDENTITY: bindings.text(
              JSON.stringify([routingRpc.worker, routingRpc.exportName]),
            ),
            ROUTING_DISPATCH_RPC_TOKEN: bindings.oidcToken({
              audience: offerAudience(routingRpc.worker),
            }),
          }
        : {}),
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
      ...Object.fromEntries(
        routingRpcOwnerList.map(({ worker }, index) => [
          `ROUTING_OWNER_RPC_TOKEN_${index}`,
          bindings.oidcToken({ audience: offerAudience(worker) }),
        ]),
      ),
      // The relay that receives the notification webhook (docs/routing-dispatch.md).
      TAYORI: bindings.worker({ worker: "tayori" }),
      ...(pdfParser ? { PDF_LOADER: bindings.workerLoader() } : {}),
      ...(documents ? { AI: bindings.ai() } : {}),
      ...(ocrInstance ? { ATTACHMENT_OCR: bindings.aiSearch({ name: ocrInstance }) } : {}),
      ...(searchInstance
        ? { MANAGED_MAIL_SEARCH: bindings.aiSearch({ name: searchInstance }) }
        : {}),
      // Claude without a stored key (docs/anthropic-federation.md). CLAUDE_CREDENTIAL
      // names what real mail uses: "key" while only the administrator's check uses the
      // binding, "binding" once that has passed. It is set in every build, so that one
      // without the federation cannot fall back to the key.
      CLAUDE_CREDENTIAL: bindings.text("key"),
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
      INGRESS_MODE: bindings.text(ingress),
      // Forwarding retirement requires an explicit build choice. The archive-only
      // build has no forwarding credential requirement.
      ...(ingress === "forward" ? { FORWARD_TO: bindings.secret() } : {}),
      EMAIL: bindings.sendEmail(),
      ACCESS_ISSUER: bindings.secret(),
      ACCESS_AUDIENCE: bindings.secret(),
      API_ORIGIN: bindings.secret(),
      MAIL_GRANTS: bindings.secret(),
      WEBHOOK_ORIGINS: bindings.secret(),
      // GMAIL_IMPORT_CONFIG/GMAIL_IMPORT_ACCESS_TOKEN remain optional runtime secrets.
      // cf secret declarations mark credentials required; optional Env types live
      // in gmail-import-http.ts so deployment does not require import activation.
      MAIL_LIVE: bindings.durableObject({ worker: "fumi", exportName: "MailLive" }),
      RECEIPT_RUNNER: bindings.durableObject({ worker: "fumi", exportName: "ReceiptRunner" }),
      MAIL_PROCESSING: bindings.workflow({
        name: "fumi-mail-processing",
        worker: "fumi",
        exportName: "MailProcessing",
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
      triggers.scheduled({ schedule: "*/5 * * * *" }),
      triggers.queue({
        name: "fumi-delivery-events",
        deadLetterQueue: "fumi-delivery-events-dlq",
        maxBatchSize: 10,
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
