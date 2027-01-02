// Out-of-band attachment download (ADR 0028), the reverse of attachment-upload.ts.
// create_attachment_download returns a single-use GET target for one stored file, for a
// client that can run a command but holds no Access credential for fumi's own host.
import { HttpError } from "../shared/auth.ts";
import { DOWNLOAD_HEADERS, readAttachmentFile } from "./mail-resources.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import type { MailReadEnvironment } from "../shared/mail-record.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import {
  issueTransfer,
  transferGrant,
  type TransferKind,
  type TransferRequest,
} from "../shared/transfer-target.ts";

export const DOWNLOAD_LIMITS = {
  /** Unused, unexpired downloads per principal. Choice: ADR 0028. */
  pending: 16,
  /** How long a download target stays valid. Choice: ADR 0028; it is used at once or not at all. */
  ttlMs: 5 * 60 * 1000,
} as const;

export const DOWNLOAD: TransferKind = {
  method: "GET",
  path: "/api/downloads/",
  idPrefix: "dl_",
  tokenHeader: "X-Fumi-Download-Token",
  ttlMs: DOWNLOAD_LIMITS.ttlMs,
  notFound: "download_not_found",
};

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
  const issued = await issueTransfer(DOWNLOAD, origin, now);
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
        issued.id,
        principal.id,
        issued.tokenSha256,
        input.message_id,
        input.attachment_id,
        file.sha256,
        issued.expiresAt,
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
    download: issued.target,
  };
}

const unavailable = () => new HttpError(404, "attachment_unavailable");

/**
 * GET /api/downloads/<download_id>, behind `transferRequest(DOWNLOAD)`: the first GET with
 * the right token uses the download up, whatever it answers.
 */
export async function handleAttachmentDownload(
  env: MailReadEnvironment & { MAIL_GRANTS: string },
  { id, tokenSha256 }: TransferRequest,
  now = Date.now(),
): Promise<Response> {
  // Deleting the row is what uses the download up, so of two requests at once only one
  // gets the file. A wrong token deletes nothing.
  const row = await env.MAIL_CATALOG.withSession("first-primary")
    .prepare(
      `DELETE FROM attachment_downloads WHERE download_id = ? AND token_sha256 = ? AND expires_at > ?
      RETURNING principal_id, message_id, attachment_id, sha256`,
    )
    .bind(id, tokenSha256, now)
    .first<PendingDownload>();
  if (!row) throw new HttpError(404, DOWNLOAD.notFound);
  const grant = transferGrant(env, row.principal_id, { all: ["mail:read"] });
  let file;
  try {
    file = await readAttachmentFile(env, grant, row.message_id, row.attachment_id);
  } catch (error) {
    if (error instanceof MailReadError) throw unavailable();
    throw error;
  }
  // A new extraction can give the same part_N to another file.
  if (file.sha256 !== row.sha256) throw unavailable();
  const object = await env.MAIL_ARCHIVE.get(file.key);
  if (!object || object.size !== file.size) {
    void object?.body.cancel().catch(() => undefined);
    throw unavailable();
  }
  return new Response(object.body, {
    headers: {
      ...DOWNLOAD_HEADERS,
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
    },
  });
}
