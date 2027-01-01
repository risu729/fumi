// The record of what was sent: one operation and its archived message, the list, and the
// fields copied from it for search and conversations.
import { messageIds } from "../mail/mail-reply-links.ts";
import { withOutboundErrors } from "./outbound-error.ts";
import {
  db,
  encoder,
  fail,
  type NormalizedMail,
  type OutboundContext,
  publicMail,
  scope,
} from "./outbound-input.ts";
import { pageCursor, pageLimit, pageState } from "./outbound-page.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import { sha256Hex } from "../shared/sha256.ts";

export interface Operation {
  operation_id: string;
  principal_id: string;
  input_hash: string;
  request_hash: string | null;
  input_key: string;
  receipt_key: string;
  state: "prepared" | "submitting" | "accepted" | "rejected" | "unknown";
  provider_message_id: string | null;
  failure_code: string | null;
  draft_id: string | null;
  created_at: number;
  updated_at: number;
}

/** The RFC Message-ID that a follow-up of this send answers, or null when it has none.
 * Cloudflare may return an opaque tracking ID. Never guess a domain or add brackets. */
export function sentMessageId(
  operation: Pick<Operation, "state" | "provider_message_id">,
): string | null {
  const messageId = operation.provider_message_id;
  // Accept one bracketed pair of dot-atoms. replyHeaders also checks the byte limit.
  if (operation.state !== "accepted" || !messageId?.startsWith("<") || !messageId.endsWith(">"))
    return null;
  const parts = messageId.slice(1, -1).split("@");
  return parts.length === 2 &&
    parts.every((part) =>
      part.split(".").every((atom) => /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/.test(atom)),
    )
    ? messageId
    : null;
}

export async function operationFor(
  ctx: OutboundContext,
  principal: MailPrincipal,
  operationId: string,
): Promise<Operation> {
  const operation = await db(ctx)
    .prepare("SELECT * FROM outbound_operations WHERE operation_id = ? AND principal_id = ?")
    .bind(operationId, principal.id)
    .first<Operation>();
  if (!operation || operation.failure_code === "schedule_expired") fail("send_not_found");
  return operation;
}

async function getSentMailImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  operationId: string,
) {
  scope(principal, "mail:read");
  const operation = await operationFor(ctx, principal, operationId);
  const input = await sentInput(ctx, operation);
  // Bcc is returned only through the explicitly owner-scoped sent-record API.
  return {
    operation_id: operationId,
    state: operation.state === "submitting" ? "unknown" : operation.state,
    input: publicMail(input),
    created_at: operation.created_at,
  };
}

/** One send of this principal as it is recorded, with the message as it was composed. */
async function sentRecordImpl(ctx: OutboundContext, principal: MailPrincipal, operationId: string) {
  scope(principal, "mail:read");
  const operation = await operationFor(ctx, principal, operationId);
  return { operation, input: await sentInput(ctx, operation) };
}

/** The composed message archived as the operation's input.json, verified by its digest. */
export async function sentInput(
  ctx: OutboundContext,
  operation: Pick<Operation, "input_key" | "input_hash">,
) {
  return (await sentEnvelope(ctx, operation)).input;
}

/** The same with the mail it forwards, which stands beside the message. */
export async function sentEnvelope(
  ctx: OutboundContext,
  operation: Pick<Operation, "input_key" | "input_hash">,
) {
  const object = await ctx.MAIL_ARCHIVE.get(operation.input_key);
  if (!object) fail("send_content_unavailable");
  if (object.size > 6 * 1024 * 1024) {
    await object.body.cancel();
    fail("send_content_unavailable");
  }
  const json = await object.text();
  if ((await sha256Hex(json)) !== operation.input_hash) fail("send_content_unavailable");
  return JSON.parse(json) as { input: NormalizedMail; forward_message_id?: string | null };
}

/**
 * The UTF-8 bytes of a sent record's plain-text body (payload.text), which sent body
 * search citations hash. It holds no recipients. An HTML-only send has none.
 */
async function getSentTextImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  operationId: string,
) {
  scope(principal, "mail:read");
  const operation = await operationFor(ctx, principal, operationId);
  const body = (await sentInput(ctx, operation)).payload?.text;
  if (typeof body !== "string") fail("send_content_unavailable");
  return encoder.encode(body);
}

async function listSentMailImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  options: { limit?: number; cursor?: string } = {},
) {
  scope(principal, "mail:read");
  const limit = pageLimit(options.limit);
  const page = await pageState(ctx, "outbound_operations", principal.id, options.cursor);
  const rows = await db(ctx)
    .prepare(
      "SELECT rowid AS sequence,operation_id, state, created_at, updated_at FROM outbound_operations WHERE principal_id = ? AND failure_code IS NOT 'schedule_expired' AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?",
    )
    .bind(principal.id, page.after, page.snapshot, limit + 1)
    .all<{
      sequence: number;
      operation_id: string;
      state: string;
      created_at: number;
      updated_at: number;
    }>();
  return {
    messages: rows.results.slice(0, limit).map(({ sequence: _sequence, ...row }) => ({
      ...row,
      state: row.state === "submitting" ? "unknown" : row.state,
    })),
    next_cursor:
      rows.results.length > limit
        ? pageCursor(page.snapshot, rows.results[limit - 1]?.sequence ?? 0, "outbound_operations")
        : undefined,
  };
}

/** Operations projected per scheduled run; each reads one input.json of at most 6 MiB. */
const SENT_PROJECTION_BATCH = 20;

/**
 * Copy the subject and attachment count of operations stored without them (before
 * migration 0021, or by a Worker without those columns) from their verified input.json.
 * An input that is missing or fails its digest is marked -1 and not read again.
 */
export async function projectSentSearch(
  ctx: Pick<OutboundContext, "MAIL_CATALOG" | "MAIL_ARCHIVE">,
) {
  const session = ctx.MAIL_CATALOG.withSession("first-primary");
  const rows = await session
    .prepare(
      "SELECT operation_id,input_key,input_hash FROM outbound_operations WHERE attachment_count IS NULL ORDER BY created_at LIMIT ?",
    )
    .bind(SENT_PROJECTION_BATCH)
    .all<{ operation_id: string; input_key: string; input_hash: string }>();
  let projected = 0;
  let unavailable = 0;
  for (const row of rows.results) {
    // oxlint-disable-next-line no-await-in-loop -- Hold at most one bounded input in memory.
    const fields = await sentSearchFields(ctx.MAIL_ARCHIVE, row.input_key, row.input_hash);
    if (fields) projected++;
    else unavailable++;
    // oxlint-disable-next-line no-await-in-loop -- One small update per projected operation.
    await session
      .prepare(
        "UPDATE outbound_operations SET subject=?,attachment_count=? WHERE operation_id=? AND attachment_count IS NULL",
      )
      .bind(fields?.subject ?? null, fields?.attachments ?? -1, row.operation_id)
      .run();
  }
  return { projected, unavailable };
}

/** The Message-ID a composed mail answers: its In-Reply-To, or '' when it is not a reply. */
export function replyParent(input: Partial<NormalizedMail> | undefined): string {
  const value = input?.headers?.["In-Reply-To"];
  const id = messageIds(value)[0];
  return id !== undefined && id === value ? id : "";
}

/**
 * Copy the reply parent of operations stored without it (before migration 0037, or by a
 * Worker without the column) from their verified input.json. An input that is missing or
 * fails its digest gets '' (no known parent) and is not read again.
 */
export async function projectSentReplyParents(
  ctx: Pick<OutboundContext, "MAIL_CATALOG" | "MAIL_ARCHIVE">,
) {
  const session = ctx.MAIL_CATALOG.withSession("first-primary");
  const rows = await session
    .prepare(
      "SELECT operation_id,input_key,input_hash FROM outbound_operations WHERE reply_parent_message_id IS NULL ORDER BY created_at LIMIT ?",
    )
    .bind(SENT_PROJECTION_BATCH)
    .all<{ operation_id: string; input_key: string; input_hash: string }>();
  let replies = 0;
  let unavailable = 0;
  for (const row of rows.results) {
    // oxlint-disable-next-line no-await-in-loop -- Hold at most one bounded input in memory.
    const input = await verifiedInput(ctx.MAIL_ARCHIVE, row.input_key, row.input_hash);
    if (input === null) unavailable++;
    const parent = replyParent(input ?? undefined);
    if (parent) replies++;
    // oxlint-disable-next-line no-await-in-loop -- One small update per projected operation.
    await session
      .prepare(
        "UPDATE outbound_operations SET reply_parent_message_id=? WHERE operation_id=? AND reply_parent_message_id IS NULL",
      )
      .bind(parent, row.operation_id)
      .run();
  }
  return { projected: rows.results.length, replies, unavailable };
}

/** The composed mail of an operation's input.json, or null when it is missing or altered. */
async function verifiedInput(
  archive: R2Bucket,
  key: string,
  hash: string,
): Promise<Partial<NormalizedMail> | null> {
  const object = await archive.get(key);
  if (!object) return null;
  if (object.size > 6 * 1024 * 1024) {
    await object.body.cancel();
    return null;
  }
  const json = await object.text();
  if ((await sha256Hex(json)) !== hash) return null;
  try {
    const input = (JSON.parse(json) as { input?: unknown }).input;
    return input && typeof input === "object" ? (input as Partial<NormalizedMail>) : null;
  } catch {
    return null;
  }
}

async function sentSearchFields(archive: R2Bucket, key: string, hash: string) {
  const input = await verifiedInput(archive, key, hash);
  const attachments = input?.payload?.attachments;
  if (typeof input?.subject !== "string" || !Array.isArray(attachments)) return null;
  return { subject: input.subject, attachments: attachments.length };
}

export const getSentMail = withOutboundErrors(getSentMailImpl);

export const sentRecord = withOutboundErrors(sentRecordImpl);

export const getSentText = withOutboundErrors(getSentTextImpl);

export const listSentMail = withOutboundErrors(listSentMailImpl);
