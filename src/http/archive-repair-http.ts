import { Hono } from "hono";
import {
  allowMethods,
  type Authenticated,
  emptyBody,
  noQueryParams,
  requireScope,
} from "../shared/http.ts";
import { HttpError } from "../shared/auth.ts";
import { logStageError } from "../shared/error-summary.ts";
import { startArchiveAudit } from "../processing/archive-recovery.ts";
import { repairProcessing } from "../processing/processing-jobs.ts";
import type { AttachmentConversionEnvironment } from "../extraction/attachment-conversion.ts";
import { type MailTaskEnvironment, queueMessageLook } from "../shared/mail-tasks.ts";
import { repairContentSearch } from "../search/content-search.ts";

export interface ArchiveRepairEnvironment
  extends AttachmentConversionEnvironment, MailTaskEnvironment {
  MAIL_PROCESSING: Parameters<typeof repairProcessing>[1];
}
type StageName = "processing" | "attachments" | "content_search";
interface StageResult {
  status: "complete" | "disabled" | "failed";
  counts: Partial<Record<"discovered" | "checked" | "deferred" | "processed" | "indexed", number>>;
  error?: { code: string };
}
const failureCodes: Record<StageName, string> = {
  processing: "archive_processing_repair_failed",
  attachments: "archive_attachment_repair_failed",
  content_search: "archive_content_search_repair_failed",
};
async function stage(name: StageName, run: () => Promise<StageResult>): Promise<StageResult> {
  try {
    return await run();
  } catch {
    return { status: "failed", counts: {}, error: { code: failureCodes[name] } };
  }
}
async function repairArchive(env: ArchiveRepairEnvironment) {
  const processing = await stage("processing", async () => {
    const result = await repairProcessing(
      env.MAIL_CATALOG,
      env.MAIL_PROCESSING,
      Date.now(),
      false,
      (rawKey) => queueMessageLook(env, rawKey),
    );
    return {
      status: "complete",
      counts: { discovered: result.discovered, checked: result.checked, deferred: result.deferred },
    };
  });
  const attachments = await stage("attachments", async () => {
    const [{ repairAttachmentConversions }, { resolveAttachmentPasswords }] = await Promise.all([
      import("../extraction/attachment-conversion.ts"),
      import("../extraction/attachment-passwords.ts"),
    ]);
    const result = await repairAttachmentConversions({
      ...env,
      resolveAttachmentPasswords: (input) => resolveAttachmentPasswords(env, input),
    });
    return {
      status: result.enabled ? "complete" : "disabled",
      counts: { processed: result.processed },
    };
  });
  const contentSearch = await stage("content_search", async () => {
    const result = await repairContentSearch(env);
    return { status: "complete", counts: { indexed: result.indexed, deferred: result.deferred } };
  });
  const stages = {
    processing,
    attachments,
    content_search: contentSearch,
  };
  return {
    status: Object.values(stages).some((result) => result.status === "failed")
      ? "partial"
      : "complete",
    stages,
  };
}

/** `POST /api/admin/archive/audit`: compares the whole archive with the catalog, in tasks
 * (docs/archive-catalog.md#audits). */
export const archiveAuditRoutes = new Hono<Authenticated>();

archiveAuditRoutes.all(
  "/",
  requireScope({ all: ["mail:import"] }),
  allowMethods("POST"),
  noQueryParams,
  emptyBody,
  async (c) => {
    const queued = await startArchiveAudit(c.env).catch((error: unknown) => {
      logStageError("archive_audit_start", "failed", error);
      return false;
    });
    if (!queued) throw new HttpError(503, "archive_audit_unavailable");
    return Response.json({ status: "queued" }, { status: 202 });
  },
);

/** `POST /api/admin/archive/repair` (docs/archive-repair.md). */
export const archiveRepairRoutes = new Hono<Authenticated>();

archiveRepairRoutes.all(
  "/",
  requireScope({ all: ["mail:import"] }),
  allowMethods("POST"),
  noQueryParams,
  emptyBody,
  async (c) => Response.json(await repairArchive(c.env)),
);
