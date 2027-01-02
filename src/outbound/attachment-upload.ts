// Out-of-band attachment upload (ADR 0009). create_attachment_upload declares a file's
// name, type, size and SHA-256 and returns a single-use PUT target; the PUT handler
// streams the bytes to R2, which refuses a body with another digest, and only then
// turns the pending row into an ordinary staged attachment.
import { OUTBOUND_LIMITS } from "./outbound-limits.ts";
import { HttpError } from "../shared/auth.ts";
import { logStageError } from "../shared/error-summary.ts";
import { attachmentName } from "./outbound-attachments.ts";
import { COMPOSE_SCOPES } from "./outbound-input.ts";
import { OutboundError } from "./outbound-error.ts";
import { type MailPrincipal, meetsPolicy } from "../shared/principal.ts";
import {
  issueTransfer,
  transferGrant,
  type TransferKind,
  type TransferRequest,
} from "../shared/transfer-target.ts";

export const UPLOAD_LIMITS = {
  /** Unexpired pending uploads per principal. Choice: ADR 0009. */
  pending: 16,
  /** How long an upload target stays valid. Choice: ADR 0009. */
  ttlMs: 15 * 60 * 1000,
  /** Rejected PUTs (wrong token, size or bytes) before the target stops answering.
   * Choice: ADR 0009. */
  failures: 5,
  /** Cleanup waits this long after expiry, so it never races a PUT still in flight.
   * Choice: 10 MiB arrive within it at 100 kbit/s. */
  cleanupGraceMs: 15 * 60 * 1000,
  /** Expired uploads deleted per cleanup.
   * From: more than `pending` of each of a few principals; the daily one goes on. */
  cleanupBatch: 100,
} as const;

export const UPLOAD: TransferKind = {
  method: "PUT",
  path: "/api/uploads/",
  idPrefix: "att_",
  tokenHeader: "X-Fumi-Upload-Token",
  ttlMs: UPLOAD_LIMITS.ttlMs,
  notFound: "upload_not_found",
};
const digestPattern = /^[a-f0-9]{64}$/;

export interface UploadContext {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
}
export interface UploadEnvironment extends UploadContext {
  MAIL_GRANTS: string;
}

interface PendingUpload {
  attachment_id: string;
  principal_id: string;
  object_key: string;
  token_sha256: string;
  sha256: string;
  size: number;
  filename: string;
  content_type: string;
  failures: number;
  expires_at: number;
}

function db(ctx: UploadContext) {
  return ctx.MAIL_CATALOG.withSession("first-primary");
}

/** Declare one attachment and return the target its bytes are PUT to. */
export async function createAttachmentUpload(
  ctx: UploadContext,
  principal: MailPrincipal,
  origin: string,
  input: { filename: string; content_type: string; size: number; sha256: string },
  now = Date.now(),
) {
  if (!principal.id || !meetsPolicy(principal, COMPOSE_SCOPES))
    throw new OutboundError("forbidden");
  const { filename, contentType } = attachmentName(input.filename, input.content_type);
  if (!digestPattern.test(input.sha256)) throw new OutboundError("invalid_attachment");
  if (
    !Number.isSafeInteger(input.size) ||
    input.size < 1 ||
    input.size > OUTBOUND_LIMITS.attachmentBytes
  )
    throw new OutboundError("attachment_limit");
  try {
    const issued = await issueTransfer(UPLOAD, origin, now);
    // One statement checks the pending count and inserts, so concurrent calls cannot
    // pass the limit together.
    const inserted = await db(ctx)
      .prepare(
        `INSERT INTO outbound_uploads (attachment_id, principal_id, object_key, token_sha256, sha256, size, filename, content_type, created_at, expires_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM outbound_uploads WHERE principal_id = ? AND expires_at > ?) < ?`,
      )
      .bind(
        issued.id,
        principal.id,
        `outbound/attachments/${issued.id}`,
        issued.tokenSha256,
        input.sha256,
        input.size,
        filename,
        contentType,
        now,
        issued.expiresAt,
        principal.id,
        now,
        UPLOAD_LIMITS.pending,
      )
      .run();
    if (!inserted.meta.changes) throw new OutboundError("upload_limit");
    // A failure here does not stop the new upload: the next one, or the daily sweep, tries again.
    await cleanupAttachmentUploads(ctx, now).catch((error: unknown) =>
      logStageError("attachment_upload_cleanup", "deferred", error),
    );
    return {
      attachment_id: issued.id,
      sha256: input.sha256,
      size: input.size,
      filename,
      content_type: contentType,
      status: "pending_upload",
      upload: issued.target,
    };
  } catch (error) {
    if (error instanceof OutboundError) throw error;
    throw new OutboundError("storage_unavailable");
  }
}

function hex(buffer: ArrayBuffer | undefined) {
  return buffer ? new Uint8Array(buffer).toHex() : undefined;
}

/**
 * PUT /api/uploads/<attachment_id>, behind `transferRequest(UPLOAD)`. An unknown, expired,
 * exhausted or wrong-token upload looks the same (404). A refused PUT leaves the token
 * usable, but the last of `UPLOAD_LIMITS.failures` counted ones ends the upload.
 */
export async function handleAttachmentUpload(
  request: Request,
  env: UploadEnvironment,
  { id, tokenSha256 }: TransferRequest,
  now = () => Date.now(),
): Promise<Response> {
  if (request.headers.has("content-encoding"))
    throw new HttpError(415, "content_encoding_not_allowed");
  const length = request.headers.get("content-length");
  if (length === null || !/^\d{1,9}$/.test(length)) throw new HttpError(411, "length_required");
  const size = Number(length);
  if (size < 1 || size > OUTBOUND_LIMITS.attachmentBytes || !request.body)
    throw new HttpError(413, "attachment_limit");

  const catalog = db(env);
  const row = await catalog
    .prepare("SELECT * FROM outbound_uploads WHERE attachment_id = ?")
    .bind(id)
    .first<PendingUpload>();
  if (!row || row.expires_at <= now() || row.failures >= UPLOAD_LIMITS.failures)
    throw new HttpError(404, UPLOAD.notFound);
  const failed = async (status: number, code: string) => {
    await catalog
      .prepare("UPDATE outbound_uploads SET failures = failures + 1 WHERE attachment_id = ?")
      .bind(id)
      .run();
    return new HttpError(status, code);
  };
  if (tokenSha256 !== row.token_sha256) throw await failed(404, UPLOAD.notFound);
  if (size !== row.size) throw await failed(409, "size_mismatch");
  // The scopes that creating the target needed.
  transferGrant(env, row.principal_id, COMPOSE_SCOPES);

  const expected = row.sha256;
  const verified = (object: R2Object | null) =>
    !!object && object.size === row.size && hex(object.checksums.sha256) === expected;
  let written: R2Object | null;
  try {
    // FixedLengthStream gives R2 the declared length and fails on any other byte count;
    // R2 refuses a body whose SHA-256 differs; onlyIf never overwrites an object.
    written = await env.MAIL_ARCHIVE.put(
      row.object_key,
      request.body.pipeThrough(new FixedLengthStream(row.size)),
      {
        sha256: expected,
        customMetadata: { sha256: expected },
        onlyIf: { etagDoesNotMatch: "*" },
      },
    );
  } catch (error) {
    // Only R2's digest refusal (BadDigest, 10037) is the client's fault and counts as a
    // failure. A storage error or a dropped connection is retried without counting.
    if (
      error instanceof Error &&
      /\(10037\)|checksum you specified did not match/i.test(error.message)
    )
      throw await failed(422, "content_mismatch");
    throw error;
  }
  if (written === null) {
    // An earlier PUT wrote the object, then failed before D1: finalize it if it matches.
    if (!verified(await env.MAIL_ARCHIVE.head(row.object_key)))
      throw await failed(409, "upload_conflict");
  } else if (!verified(written)) {
    await env.MAIL_ARCHIVE.delete(row.object_key);
    throw await failed(422, "content_mismatch");
  }

  const current = now();
  const condition = "attachment_id = ? AND token_sha256 = ? AND expires_at > ? AND failures < ?";
  const bind = [id, row.token_sha256, current, UPLOAD_LIMITS.failures];
  const [inserted] = await catalog.batch([
    catalog
      .prepare(
        `INSERT INTO outbound_attachments (attachment_id, principal_id, object_key, sha256, size, filename, content_type, created_at)
        SELECT attachment_id, principal_id, object_key, sha256, size, filename, content_type, ? FROM outbound_uploads WHERE ${condition}`,
      )
      .bind(current, ...bind),
    catalog.prepare(`DELETE FROM outbound_uploads WHERE ${condition}`).bind(...bind),
  ]);
  if (!inserted?.meta.changes) {
    const done = await catalog
      .prepare("SELECT 1 FROM outbound_attachments WHERE attachment_id = ?")
      .bind(id)
      .first();
    // A concurrent PUT finalized the same bytes; otherwise the upload expired meanwhile.
    if (!done) {
      await env.MAIL_ARCHIVE.delete(row.object_key);
      throw new HttpError(404, UPLOAD.notFound);
    }
  }
  return Response.json({
    attachment_id: id,
    sha256: expected,
    size: row.size,
    filename: row.filename,
    content_type: row.content_type,
    status: "stored",
  });
}

/** Delete uploads that expired more than the grace period ago, and their R2 objects. */
export async function cleanupAttachmentUploads(ctx: UploadContext, now = Date.now()) {
  const catalog = db(ctx);
  const { results } = await catalog
    .prepare(
      "SELECT attachment_id, object_key FROM outbound_uploads WHERE expires_at <= ? ORDER BY expires_at LIMIT ?",
    )
    .bind(now - UPLOAD_LIMITS.cleanupGraceMs, UPLOAD_LIMITS.cleanupBatch)
    .all<{ attachment_id: string; object_key: string }>();
  if (!results.length) return { expired: 0 };
  // Rows are deleted only after their objects, so a failed delete is retried next time.
  await ctx.MAIL_ARCHIVE.delete(results.map((row) => row.object_key));
  await catalog.batch(
    results.map((row) =>
      catalog
        .prepare("DELETE FROM outbound_uploads WHERE attachment_id = ? AND expires_at <= ?")
        .bind(row.attachment_id, now - UPLOAD_LIMITS.cleanupGraceMs),
    ),
  );
  return { expired: results.length };
}
