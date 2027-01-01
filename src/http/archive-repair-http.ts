import { hasScope, type MailPrincipal } from "../shared/principal.ts";
import { isEmptyBody } from "../shared/bounded-io.ts";
import { repairProcessing } from "../processing/processing-jobs.ts";
import {
  repairAttachmentConversions,
  type AttachmentConversionEnvironment,
} from "../extraction/attachment-conversion.ts";
import { resolveAttachmentPasswords } from "../extraction/attachment-passwords.ts";
import { repairContentSearch } from "../search/content-search.ts";

export interface ArchiveRepairEnvironment extends AttachmentConversionEnvironment {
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
/** An HTTP POST can expose a stream containing no bytes instead of a null body. */
async function emptyInput(request: Request): Promise<boolean> {
  if (new URL(request.url).search) return false;
  return isEmptyBody(request, { timeoutMs: 1000, maxReads: 8 });
}
/** Mount only behind the parent's same-origin and Access/JWT authentication. */
export async function handleArchiveRepair(
  request: Request,
  env: ArchiveRepairEnvironment,
  principal: MailPrincipal,
): Promise<Response> {
  const respond = (data: unknown, status = 200) =>
    Response.json(data, {
      status,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    });
  if (!hasScope(principal, "mail:import")) return respond({ error: { code: "forbidden" } }, 403);
  if (new URL(request.url).pathname !== "/api/admin/archive/repair")
    return respond({ error: { code: "not_found" } }, 404);
  if (request.method !== "POST") return respond({ error: { code: "method_not_allowed" } }, 405);
  if (!(await emptyInput(request))) return respond({ error: { code: "invalid_request" } }, 400);

  const processing = await stage("processing", async () => {
    const result = await repairProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING);
    return {
      status: "complete",
      counts: { discovered: result.discovered, checked: result.checked, deferred: result.deferred },
    };
  });
  const attachments = await stage("attachments", async () => {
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
  return respond({
    status: Object.values(stages).some((result) => result.status === "failed")
      ? "partial"
      : "complete",
    stages,
  });
}
