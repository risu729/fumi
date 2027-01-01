// Out-of-band attachment download (ADR 0028), the reverse of attachment-upload.ts.
// create_attachment_download returns a single-use GET target for one stored file, for a
// client that can run a command but holds no Access credential for fumi's own host.
import { resolveGrant } from "../shared/auth.ts";
import { DOWNLOAD_HEADERS, readAttachmentFile } from "./mail-resources.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import type { MailReadEnvironment } from "../shared/mail-record.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";

export const DOWNLOAD_LIMITS = {
  /** Unused, unexpired downloads per principal. */
  pending: 16,
  /** How long a download target stays valid. */
  ttlMs: 5 * 60 * 1000,
} as const;

export const DOWNLOAD_PATH_PREFIX = "/api/downloads/";
export const DOWNLOAD_TOKEN_HEADER = "X-Fumi-Download-Token";
const pathPattern =
  /^\/api\/downloads\/(dl_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

interface PendingDownload {
  principal_id: string;
  message_id: string;
  attachment_id: string;
  sha256: string;
}

/** Return a target that serves one attachment, or one downloaded link_N file, once. */
export async function createAttachmentDownload(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  origin: string,
  input: { message_id: string; attachment_id: string },
  now = Date.now(),
) {
  // Refuses a principal without mail:read and a mail whose extraction is not current.
  const file = await readAttachmentFile(env, principal, input.message_id, input.attachment_id);
  const downloadId = `dl_${crypto.randomUUID()}`;
  const token = crypto.getRandomValues(new Uint8Array(32)).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
  const expiresAt = now + DOWNLOAD_LIMITS.ttlMs;
  const catalog = env.MAIL_CATALOG.withSession("first-primary");
  // One statement checks the count and inserts, so concurrent calls cannot pass the limit
  // together.
  const [, inserted] = await catalog.batch([
    catalog.prepare("DELETE FROM attachment_downloads WHERE expires_at <= ?").bind(now),
    catalog
      .prepare(
        `INSERT INTO attachment_downloads (download_id, principal_id, token_sha256, message_id, attachment_id, sha256, expires_at)
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM attachment_downloads WHERE principal_id = ?) < ?`,
      )
      .bind(
        downloadId,
        principal.id,
        await sha256Hex(token),
        input.message_id,
        input.attachment_id,
        file.sha256,
        expiresAt,
        principal.id,
        DOWNLOAD_LIMITS.pending,
      ),
  ]);
  if (!inserted?.meta.changes) throw new MailReadError("download_limit");
  return {
    message_id: input.message_id,
    attachment_id: input.attachment_id,
    filename: file.filename,
    mime_type: file.mimeType,
    size: file.size,
    sha256: file.sha256,
    download: {
      url: new URL(`${DOWNLOAD_PATH_PREFIX}${downloadId}`, origin).href,
      method: "GET",
      headers: { [DOWNLOAD_TOKEN_HEADER]: token },
      expires_at: new Date(expiresAt).toISOString(),
    },
  };
}

const refuse = (status: number, code: string, headers: Record<string, string> = {}) =>
  Response.json({ error: { code } }, { status, headers });

/**
 * GET /api/downloads/<download_id>. Access does not front this path (ADR 0028): the
 * single-use token is the credential, so every check that needs no storage runs first,
 * and an unknown, expired or used download and a wrong token look the same (404).
 */
export async function handleAttachmentDownload(
  request: Request,
  env: MailReadEnvironment & { MAIL_GRANTS: string },
  now = Date.now(),
): Promise<Response> {
  void request.body?.cancel().catch(() => undefined);
  const url = new URL(request.url);
  const match = pathPattern.exec(url.pathname);
  if (!match || url.search) return refuse(404, "not_found");
  // Not HEAD either: a download answers once, and that answer is the file.
  if (request.method !== "GET") return refuse(405, "method_not_allowed", { Allow: "GET" });
  const token = request.headers.get(DOWNLOAD_TOKEN_HEADER);
  if (!token || !tokenPattern.test(token)) return refuse(404, "download_not_found");

  // Deleting the row is what uses the download up, so of two requests at once only one
  // gets the file. A wrong token deletes nothing.
  const row = await env.MAIL_CATALOG.withSession("first-primary")
    .prepare(
      `DELETE FROM attachment_downloads WHERE download_id = ? AND token_sha256 = ? AND expires_at > ?
      RETURNING principal_id, message_id, attachment_id, sha256`,
    )
    .bind(match[1]!, await sha256Hex(token), now)
    .first<PendingDownload>();
  if (!row) return refuse(404, "download_not_found");
  // Re-resolve the grant: one revoked after the download was created takes effect.
  const grant = resolveGrant(env.MAIL_GRANTS, row.principal_id);
  if (!grant || !hasScope(grant, "mail:read")) return refuse(403, "grant_required");
  let file;
  try {
    file = await readAttachmentFile(env, grant, row.message_id, row.attachment_id);
  } catch (error) {
    if (error instanceof MailReadError) return refuse(404, "attachment_unavailable");
    throw error;
  }
  // A new extraction can give the same part_N to another file.
  if (file.sha256 !== row.sha256) return refuse(404, "attachment_unavailable");
  const object = await env.MAIL_ARCHIVE.get(file.key);
  if (!object || object.size !== file.size) {
    void object?.body.cancel().catch(() => undefined);
    return refuse(404, "attachment_unavailable");
  }
  return new Response(object.body, {
    headers: {
      ...DOWNLOAD_HEADERS,
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
    },
  });
}
