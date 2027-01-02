// Builds the message that is archived and sent from its author's input: the quote of a reply,
// or the forwarded mail.
import { OUTBOUND_LIMITS } from "./outbound-limits.ts";
import { archivedAttachmentName } from "./outbound-attachments.ts";
import {
  ComposeError,
  composeForward,
  composeReply,
  formatMailDate,
  forwardSubject,
  htmlToText,
  loadParent,
  type ParentMail,
  replySubject,
} from "./outbound-compose.ts";
import { withOutboundErrors } from "./outbound-error.ts";
import {
  type AttachmentReference,
  COMPOSE_SCOPES,
  db,
  fail,
  normalize,
  type NormalizedMail,
  type OutboundContext,
  publicMail,
  record,
  replyHeaders,
  scope,
  text,
  withinMessageSize,
} from "./outbound-input.ts";
import { operationFor, sentInput, sentMessageId } from "./outbound-sent.ts";
import { CURRENT_EXTRACTION_SQL, SENT_ID } from "../shared/mail-record.ts";
import { type MailPrincipal, meetsPolicy } from "../shared/principal.ts";

/** Parent attachments join after the author's, under the same send limits. */
function parentAttachments(input: NormalizedMail, parent: ParentMail): AttachmentReference[] {
  const originals = parent.attachments.map((original): AttachmentReference => ({
    attachment_id: `part_${original.index}`,
    sha256: original.sha256,
    size: original.size,
    ...archivedAttachmentName(original),
    object_key: original.key,
  }));
  const attachments = [...input.payload.attachments, ...originals];
  if (
    attachments.length > OUTBOUND_LIMITS.attachments ||
    attachments.some((entry) => entry.size > OUTBOUND_LIMITS.attachmentBytes) ||
    attachments.reduce((sum, entry) => sum + entry.size, 0) > OUTBOUND_LIMITS.totalAttachmentBytes
  )
    fail("original_attachments_too_large");
  return attachments;
}

/** A follow-up uses only the accepted send's RFC Message-ID and verified input. */
export async function sentParent(ctx: OutboundContext, id: string, quote: boolean) {
  const operation = await operationFor(ctx, id.slice(5));
  if (operation.state === "prepared" || operation.state === "rejected") fail("send_not_found");
  const messageId = sentMessageId(operation) ?? fail("reply_headers_unavailable");
  const input = await sentInput(ctx, operation);
  const headers = replyHeaders({
    messageId,
    references: input.headers?.["References"],
    inReplyTo: input.headers?.["In-Reply-To"],
  });
  const parent: ParentMail = {
    subject: input.subject,
    from: `<${input.from_address}>`,
    date: formatMailDate(new Date(operation.created_at).toISOString()),
    to: [],
    cc: [],
    text: quote ? (input.payload.text ?? htmlToText(input.payload.html ?? "")) : "",
    attachments: input.payload.attachments.map((file, index) => ({
      index,
      key: file.object_key,
      size: file.size,
      sha256: file.sha256,
      filename: file.filename,
      mimeType: file.content_type,
    })),
  };
  return { headers, parent };
}

/**
 * Build the message exactly as it is archived and sent: a Gmail-style quote for
 * replies, or a forwarded-message block (and original attachments) for forwards.
 * Drafts keep the author's own input; composition happens at preview and send.
 */
export async function compose(
  ctx: OutboundContext,
  input: NormalizedMail,
  forward?: string,
): Promise<NormalizedMail> {
  const parentKey = forward ?? input.reply_message_id;
  if (parentKey === undefined) return withinMessageSize(input);
  let headers = input.headers;
  let parent: ParentMail | null;
  try {
    if (forward === undefined && SENT_ID.test(parentKey)) {
      ({ headers, parent } = await sentParent(ctx, parentKey, input.quote !== false));
    } else {
      parent = await loadParent(
        db(ctx),
        ctx.MAIL_ARCHIVE,
        parentKey,
        forward !== undefined || input.quote !== false,
      );
    }
  } catch (error) {
    if (error instanceof ComposeError) fail(error.code);
    throw error;
  }
  // The codes these paths give a parent without a completed extraction.
  if (!parent) fail(forward === undefined ? "reply_not_found" : "message_not_found");
  const author = {
    ...(input.payload.text === undefined ? {} : { text: input.payload.text }),
    ...(input.payload.html === undefined ? {} : { html: input.payload.html }),
  };
  let body;
  try {
    body = forward
      ? composeForward(author, parent, OUTBOUND_LIMITS.bodyBytes)
      : input.quote === false
        ? author
        : composeReply(author, parent, OUTBOUND_LIMITS.bodyBytes);
  } catch (error) {
    if (error instanceof ComposeError) fail(error.code);
    throw error;
  }
  return withinMessageSize({
    ...input,
    headers,
    subject: forward ? forwardSubject(input.subject, parent) : replySubject(input.subject, parent),
    payload: {
      ...body,
      // Gmail attaches originals to forwards, not replies; either can be switched.
      attachments:
        (input.include_attachments ?? forward !== undefined)
          ? parentAttachments(input, parent)
          : input.payload.attachments,
    },
  });
}

async function previewMailImpl(ctx: OutboundContext, principal: MailPrincipal, input: unknown) {
  if (!meetsPolicy(principal, COMPOSE_SCOPES)) fail("forbidden");
  const { forward, rest } = await forwarded(ctx, principal, input, true);
  const authored = await normalize(ctx, principal, rest, {
    currentParent: true,
    forward: forward !== undefined,
  });
  return {
    input: {
      ...publicMail(await compose(ctx, authored, forward)),
      ...(forward === undefined ? {} : { forward_message_id: forward }),
    },
    policy: { allowed: true },
    submitted: false,
  };
}

/** The mail an input forwards, and the rest of it. */
export async function forwarded(
  ctx: OutboundContext,
  principal: MailPrincipal,
  value: unknown,
  current = false,
) {
  const { forward_message_id: id, ...rest } = record(value);
  if (id === undefined) return { forward: undefined, rest: value };
  // One mail is either answered or forwarded.
  if (rest["reply_message_id"] !== undefined) fail("invalid_input");
  const forward = text(id, 512, true);
  await forwardParent(ctx, principal, forward, current);
  return { forward, rest };
}

/** Like reply headers: compose() requires a current extraction, after the same-key lookup.
 * New work asks for one at once. */
async function forwardParent(
  ctx: OutboundContext,
  principal: MailPrincipal,
  rawKey: string,
  current = false,
) {
  scope(principal, "mail:read");
  const parent = await db(ctx)
    .prepare(
      `SELECT e.raw_key FROM mail_extractions e
      ${current ? "JOIN archive_sources s ON s.raw_key = e.raw_key" : ""}
      WHERE e.raw_key = ? AND ${current ? CURRENT_EXTRACTION_SQL : "e.status = 'complete'"}`,
    )
    .bind(rawKey)
    .first();
  if (!parent) fail("message_not_found");
}

export const previewMail = withOutboundErrors(previewMailImpl);
