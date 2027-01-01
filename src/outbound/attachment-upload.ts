// Out-of-band attachment upload (ADR 0009). create_attachment_upload declares a file's
// name, type, size and SHA-256 and returns a single-use PUT target; the PUT handler
// streams the bytes to R2, which refuses a body with another digest, and only then
// turns the pending row into an ordinary staged attachment.
import { resolveGrant } from "../shared/auth.ts";
import { attachmentName } from "./outbound-attachments.ts";
import { OUTBOUND_LIMITS } from "./outbound-input.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { OutboundError } from "./outbound-error.ts";
import type { MailPrincipal } from "../shared/principal.ts";

export const UPLOAD_LIMITS = {
  /** Unexpired pending uploads per principal. */
  pending: 16,
  /** How long an upload target stays valid. */
  ttlMs: 15 * 60 * 1000,
  /** Rejected PUTs (wrong token, size or bytes) before the target stops answering. */
  failures: 5,
  /** Cleanup waits this long after expiry, so it never races a PUT still in flight. */
  cleanupGraceMs: 15 * 60 * 1000,
  /** Expired uploads deleted per scheduled run. */
  cleanupBatch: 100,
} as const;

export const UPLOAD_PATH_PREFIX = "/api/uploads/";
export const UPLOAD_TOKEN_HEADER = "X-Fumi-Upload-Token";
const pathPattern =
  /^\/api\/uploads\/(att_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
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

function canStage(principal: Pick<MailPrincipal, "scopes">) {
  return principal.scopes.includes("mail:draft") || principal.scopes.includes("mail:send");
}

/** Declare one attachment and return the target its bytes are PUT to. */
export async function createAttachmentUpload(
  ctx: UploadContext,
  principal: MailPrincipal,
  origin: string,
  input: { filename: string; content_type: string; size: number; sha256: string },
  now = Date.now(),
) {
  if (!principal.id || !canStage(principal)) throw new OutboundError("forbidden");
  const { filename, contentType } = attachmentName(input.filename, input.content_type);
  if (!digestPattern.test(input.sha256)) throw new OutboundError("invalid_attachment");
  if (
    !Number.isSafeInteger(input.size) ||
    input.size < 1 ||
    input.size > OUTBOUND_LIMITS.attachmentBytes
  )
    throw new OutboundError("attachment_limit");
  try {
    const attachmentId = `att_${crypto.randomUUID()}`;
    const token = crypto.getRandomValues(new Uint8Array(32)).toBase64({
      alphabet: "base64url",
      omitPadding: true,
    });
    const expiresAt = now + UPLOAD_LIMITS.ttlMs;
    // One statement checks the pending count and inserts, so concurrent calls cannot
    // pass the limit together.
    const inserted = await db(ctx)
      .prepare(
        `INSERT INTO outbound_uploads (attachment_id, principal_id, object_key, token_sha256, sha256, size, filename, content_type, created_at, expires_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM outbound_uploads WHERE principal_id = ? AND expires_at > ?) < ?`,
      )
      .bind(
        attachmentId,
        principal.id,
        `outbound/attachments/${attachmentId}`,
        await sha256Hex(token),
        input.sha256,
        input.size,
        filename,
        contentType,
        now,
        expiresAt,
        principal.id,
        now,
        UPLOAD_LIMITS.pending,
      )
      .run();
    if (!inserted.meta.changes) throw new OutboundError("upload_limit");
    const expires = new Date(expiresAt).toISOString();
    return {
      attachment_id: attachmentId,
      sha256: input.sha256,
      size: input.size,
      filename,
      content_type: contentType,
      status: "pending_upload",
      upload: {
        url: new URL(`${UPLOAD_PATH_PREFIX}${attachmentId}`, origin).href,
        method: "PUT",
        headers: { [UPLOAD_TOKEN_HEADER]: token },
        expires_at: expires,
      },
    };
  } catch (error) {
    if (error instanceof OutboundError) throw error;
    throw new OutboundError("storage_unavailable");
  }
}

function refuse(status: number, code: string, body?: ReadableStream | null) {
  void body?.cancel().catch(() => undefined);
  return Response.json({ error: { code } }, { status });
}

function hex(buffer: ArrayBuffer | undefined) {
  return buffer ? new Uint8Array(buffer).toHex() : undefined;
}

/**
 * PUT /api/uploads/<attachment_id>. Access does not front this path (ADR 0009): the
 * single-use token is the credential, so every check that needs no storage runs first,
 * and an unknown, expired, exhausted or wrong-token upload looks the same (404).
 */
export async function handleAttachmentUpload(
  request: Request,
  env: UploadEnvironment,
  now = () => Date.now(),
): Promise<Response> {
  const url = new URL(request.url);
  const match = pathPattern.exec(url.pathname);
  if (!match || url.search) return refuse(404, "not_found", request.body);
  if (request.method !== "PUT") {
    void request.body?.cancel().catch(() => undefined);
    return Response.json(
      { error: { code: "method_not_allowed" } },
      { status: 405, headers: { Allow: "PUT" } },
    );
  }
  if (request.headers.has("content-encoding"))
    return refuse(415, "content_encoding_not_allowed", request.body);
  const length = request.headers.get("content-length");
  if (length === null || !/^\d{1,9}$/.test(length))
    return refuse(411, "length_required", request.body);
  const size = Number(length);
  if (size < 1 || size > OUTBOUND_LIMITS.attachmentBytes || !request.body)
    return refuse(413, "attachment_limit", request.body);
  const token = request.headers.get(UPLOAD_TOKEN_HEADER);
  if (!token || !tokenPattern.test(token)) return refuse(404, "upload_not_found", request.body);

  const attachmentId = match[1]!;
  const catalog = db(env);
  const row = await catalog
    .prepare("SELECT * FROM outbound_uploads WHERE attachment_id = ?")
    .bind(attachmentId)
    .first<PendingUpload>();
  if (!row || row.expires_at <= now() || row.failures >= UPLOAD_LIMITS.failures)
    return refuse(404, "upload_not_found", request.body);
  const failed = async (status: number, code: string) => {
    void request.body?.cancel().catch(() => undefined);
    await catalog
      .prepare("UPDATE outbound_uploads SET failures = failures + 1 WHERE attachment_id = ?")
      .bind(attachmentId)
      .run();
    return Response.json({ error: { code } }, { status });
  };
  if ((await sha256Hex(token)) !== row.token_sha256) return failed(404, "upload_not_found");
  if (size !== row.size) return failed(409, "size_mismatch");
  // Re-resolve the grant: one revoked after the upload was created takes effect.
  const grant = resolveGrant(env.MAIL_GRANTS, row.principal_id);
  if (!grant || !canStage(grant)) return refuse(403, "grant_required", request.body);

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
      return failed(422, "content_mismatch");
    throw error;
  }
  if (written === null) {
    // An earlier PUT wrote the object, then failed before D1: finalize it if it matches.
    if (!verified(await env.MAIL_ARCHIVE.head(row.object_key)))
      return failed(409, "upload_conflict");
  } else if (!verified(written)) {
    await env.MAIL_ARCHIVE.delete(row.object_key);
    return failed(422, "content_mismatch");
  }

  const current = now();
  const condition = "attachment_id = ? AND token_sha256 = ? AND expires_at > ? AND failures < ?";
  const bind = [attachmentId, row.token_sha256, current, UPLOAD_LIMITS.failures];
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
      .bind(attachmentId)
      .first();
    // A concurrent PUT finalized the same bytes; otherwise the upload expired meanwhile.
    if (!done) {
      await env.MAIL_ARCHIVE.delete(row.object_key);
      return refuse(404, "upload_not_found");
    }
  }
  return Response.json({
    attachment_id: attachmentId,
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
  // Rows are deleted only after their objects, so a failed delete is retried next run.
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
