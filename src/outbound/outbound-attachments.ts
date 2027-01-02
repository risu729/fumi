// Outgoing attachments: uploaded, or copied from archived mail. `principal_id` records who
// stored one; any draft or send of the mailbox can name it (ADR 0008).
import { OUTBOUND_LIMITS } from "./outbound-limits.ts";
import { DOWNLOAD_PART_BASE } from "../extraction/conversion-part.ts";
import { withOutboundErrors } from "./outbound-error.ts";
import {
  type AttachmentReference,
  COMPOSE_SCOPES,
  db,
  digestPattern,
  fail,
  INLINE_ATTACHMENT_LIMITS,
  type OutboundContext,
  scope,
  text,
} from "./outbound-input.ts";
import { CURRENT_EXTRACTION_SQL } from "../shared/mail-record.ts";
import { controlFree, truncateBytes } from "../shared/plain-text.ts";
import { type MailPrincipal, meetsPolicy } from "../shared/principal.ts";
import { sha256Hex } from "../shared/sha256.ts";

/** The same filename and type limits as upload_attachment, for archived parts. */
export function archivedAttachmentName(original: {
  index: number;
  filename: string | null;
  mimeType: string;
}) {
  return {
    filename:
      truncateBytes(
        controlFree(original.filename ?? "", "_").replace(/[/\\]/g, "_"),
        OUTBOUND_LIMITS.filenameBytes,
      ) || `attachment-${original.index}`,
    content_type:
      original.mimeType.length <= 100 &&
      /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(original.mimeType)
        ? original.mimeType
        : "application/octet-stream",
  };
}

/** Store immutable bytes as an outgoing attachment. */
async function stageAttachment(
  ctx: OutboundContext,
  principal: MailPrincipal,
  bytes: Uint8Array,
  sha256: string,
  filename: string,
  contentType: string,
) {
  const attachmentId = `att_${crypto.randomUUID()}`;
  const objectKey = `outbound/attachments/${attachmentId}`;
  await ctx.MAIL_ARCHIVE.put(objectKey, bytes, { sha256, customMetadata: { sha256 } });
  await db(ctx)
    .prepare(
      "INSERT INTO outbound_attachments (attachment_id, principal_id, object_key, sha256, size, filename, content_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      attachmentId,
      principal.id,
      objectKey,
      sha256,
      bytes.length,
      filename,
      contentType,
      Date.now(),
    )
    .run();
  return {
    attachment_id: attachmentId,
    sha256,
    size: bytes.length,
    filename,
    content_type: contentType,
  };
}

/** Decode base64, line breaks and missing padding allowed, without a binary string copy. */
function decodeBase64(encoded: string): Uint8Array {
  try {
    return Uint8Array.fromBase64(encoded);
  } catch {
    fail("invalid_attachment");
  }
}

/** The filename and content type rules for an attachment the caller names. */
export function attachmentName(filename: unknown, contentType: unknown) {
  const name = text(filename, OUTBOUND_LIMITS.filenameBytes, true);
  const type = text(contentType, 100, true);
  if (!name || /[/\\]/.test(name) || !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(type))
    fail("invalid_attachment");
  return { filename: name, contentType: type };
}

async function uploadAttachmentImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  input: { filename: string; content_type: string; content_base64: string },
) {
  if (!meetsPolicy(principal, COMPOSE_SCOPES)) fail("forbidden");
  const { filename, contentType } = attachmentName(input.filename, input.content_type);
  if (
    typeof input.content_base64 !== "string" ||
    input.content_base64.length > INLINE_ATTACHMENT_LIMITS.base64Characters
  )
    fail("attachment_limit");
  const bytes = decodeBase64(input.content_base64);
  if (!bytes.length || bytes.length > OUTBOUND_LIMITS.inlineAttachmentBytes)
    fail("attachment_limit");
  return stageAttachment(ctx, principal, bytes, await sha256Hex(bytes), filename, contentType);
}

/** The same for bytes that the web client was given as a file (src/web/web-write.ts). */
async function uploadFileImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  file: { filename: string; contentType: string; bytes: Uint8Array },
) {
  scope(principal, "mail:draft");
  if (!file.bytes.length || file.bytes.length > OUTBOUND_LIMITS.attachmentBytes)
    fail("attachment_limit");
  const { filename, contentType } = attachmentName(file.filename, file.contentType);
  const sha256 = await sha256Hex(file.bytes);
  return stageAttachment(ctx, principal, file.bytes, sha256, filename, contentType);
}

/** Copy an immutable extracted original into the outgoing attachments. */
async function bindArchivedAttachmentImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  rawKey: string,
  index: number,
  sha256: string,
) {
  scope(principal, "mail:read");
  if (!meetsPolicy(principal, COMPOSE_SCOPES)) fail("forbidden");
  if (!Number.isSafeInteger(index) || index < 0 || !digestPattern.test(sha256))
    fail("invalid_attachment");
  const source = await db(ctx)
    .prepare(
      `SELECT e.attachments_json FROM mail_extractions e JOIN archive_sources s ON s.raw_key = e.raw_key
      WHERE e.raw_key = ? AND ${CURRENT_EXTRACTION_SQL}`,
    )
    .bind(rawKey)
    .first<{ attachments_json: string }>();
  if (!source) fail("attachment_not_found");
  type Original = {
    index: number;
    key: string;
    sha256: string;
    size: number;
    filename: string | null;
    mimeType: string;
  };
  let original: Original | undefined;
  if (index >= DOWNLOAD_PART_BASE) {
    // A file fetched from the mail's link (ADR 0023).
    const download = await db(ctx)
      .prepare(
        "SELECT object_key,sha256,size,filename,mime_type FROM mail_link_downloads WHERE raw_key = ? AND link_index = ? AND state = 'fetched' AND sha256 = ?",
      )
      .bind(rawKey, index - DOWNLOAD_PART_BASE, sha256)
      .first<{
        object_key: string;
        sha256: string;
        size: number;
        filename: string | null;
        mime_type: string | null;
      }>();
    if (download)
      original = {
        index,
        key: download.object_key,
        sha256: download.sha256,
        size: download.size,
        filename: download.filename,
        mimeType: download.mime_type ?? "application/octet-stream",
      };
  } else
    original = (JSON.parse(source.attachments_json) as Original[]).find(
      (entry) => entry.index === index && entry.sha256 === sha256,
    );
  if (!original) fail("attachment_not_found");
  if (original.size > OUTBOUND_LIMITS.attachmentBytes) fail("attachment_limit");
  // Copy the verified bytes, not a reference: later extraction or storage changes
  // cannot silently alter an already-authorized attachment.
  const object = await ctx.MAIL_ARCHIVE.get(original.key);
  if (!object || object.size !== original.size) fail("attachment_unavailable");
  const bytes = new Uint8Array(await object.arrayBuffer());
  if ((await sha256Hex(bytes)) !== sha256) fail("attachment_unavailable");
  const { filename, content_type } = archivedAttachmentName(original);
  return stageAttachment(ctx, principal, bytes, sha256, filename, content_type);
}

/** The files of a composed message, for a draft that sends them again. The ones it took from
 * another mail are not outgoing attachments yet, so they are stored anew, checked. */
async function ownFilesImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  files: AttachmentReference[],
): Promise<{ attachment_id: string; sha256: string }[]> {
  scope(principal, "mail:draft");
  scope(principal, "mail:read");
  const own = [];
  for (const file of files) {
    let id = file.attachment_id;
    if (id.startsWith("part_")) {
      // oxlint-disable-next-line no-await-in-loop -- One file's bytes in memory at a time.
      const object = await ctx.MAIL_ARCHIVE.get(file.object_key);
      if (!object || object.size !== file.size) fail("attachment_unavailable");
      // oxlint-disable-next-line no-await-in-loop -- See above.
      const bytes = new Uint8Array(await object.arrayBuffer());
      // oxlint-disable-next-line no-await-in-loop -- See above.
      if ((await sha256Hex(bytes)) !== file.sha256) fail("attachment_unavailable");
      const { sha256, filename, content_type: type } = file;
      // oxlint-disable-next-line no-await-in-loop -- See above.
      const stored = await stageAttachment(ctx, principal, bytes, sha256, filename, type);
      id = stored.attachment_id;
    }
    own.push({ attachment_id: id, sha256: file.sha256 });
  }
  return own;
}

export const uploadAttachment = withOutboundErrors(uploadAttachmentImpl);

export const uploadFile = withOutboundErrors(uploadFileImpl);

export const bindArchivedAttachment = withOutboundErrors(bindArchivedAttachmentImpl);

export const ownFiles = withOutboundErrors(ownFilesImpl);
