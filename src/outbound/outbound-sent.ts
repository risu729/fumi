// The record of what was sent: one operation and its archived message, the list, and the
// fields copied from it for search and conversations. Sent mail is the mailbox's, whoever
// sent it: `principal_id` records who did (ADR 0008).
import { ARCHIVE_LIMITS } from "../catalog/limits.ts";
import { SUBMISSION_LIMITS } from "./outbound-limits.ts";
import { withTimeout } from "../shared/bounded-io.ts";
import { safeErrorSummary } from "../shared/error-summary.ts";
import { messageIds } from "../shared/message-ids.ts";
import { withOutboundErrors } from "./outbound-error.ts";
import {
  db,
  encoder,
  fail,
  type NormalizedMail,
  readSentEnvelope,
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

export async function operationFor(ctx: OutboundContext, operationId: string): Promise<Operation> {
  const operation = await db(ctx)
    .prepare("SELECT * FROM outbound_operations WHERE operation_id = ?")
    .bind(operationId)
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
  const operation = await operationFor(ctx, operationId);
  const input = await sentInput(ctx, operation);
  // A search never returns Bcc: only the sent record does, and its send status.
  return {
    operation_id: operationId,
    state: operation.state === "submitting" ? "unknown" : operation.state,
    input: publicMail(input),
    created_at: operation.created_at,
  };
}

/** One send as it is recorded, with the message as it was composed. */
async function sentRecordImpl(ctx: OutboundContext, principal: MailPrincipal, operationId: string) {
  scope(principal, "mail:read");
  const operation = await operationFor(ctx, operationId);
  return { operation, input: await sentInput(ctx, operation) };
}

/** The name and size of each file that a send carries, or will at its time: null when its
 * message cannot be read in time, since the send itself stands. */
export async function sentAttachments(ctx: OutboundContext, operationId: string) {
  const list = async () => {
    // A schedule keeps its message until the operation of its dispatch takes it over.
    const row = await db(ctx)
      .prepare(
        `SELECT input_key,input_hash FROM outbound_operations WHERE operation_id=?1
        UNION ALL SELECT input_key,input_hash FROM outbound_schedules
          WHERE operation_id=?1 AND input_key IS NOT NULL LIMIT 1`,
      )
      .bind(operationId)
      .first<{ input_key: string; input_hash: string }>();
    if (!row) return null;
    return (await sentInput(ctx, row)).payload.attachments.map(({ filename, size }) => ({
      filename,
      size,
    }));
  };
  try {
    return await withTimeout(list(), SUBMISSION_LIMITS.filesMs, () => new Error("timeout"));
  } catch (error) {
    console.error(JSON.stringify({ event: "sent_attachments_failed", ...safeErrorSummary(error) }));
    return null;
  }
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
  if (object.size > ARCHIVE_LIMITS.sendBytes) {
    await object.body.cancel();
    fail("send_content_unavailable");
  }
  const json = await object.text();
  if ((await sha256Hex(json)) !== operation.input_hash) fail("send_content_unavailable");
  return readSentEnvelope(json) ?? fail("send_content_unavailable");
}

/**
 * The UTF-8 bytes of one body of a sent record (payload.text or payload.html), which the
 * citations of search_mail_content hash. It holds no recipients. A send can lack either.
 */
async function getSentBodyImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  operationId: string,
  kind: "text" | "html",
) {
  scope(principal, "mail:read");
  const operation = await operationFor(ctx, operationId);
  const body = (await sentInput(ctx, operation)).payload[kind];
  if (body === undefined) fail("send_content_unavailable");
  return encoder.encode(body);
}

async function listSentMailImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  options: { limit?: number; cursor?: string } = {},
) {
  scope(principal, "mail:read");
  const limit = pageLimit(options.limit);
  const page = await pageState(ctx, "outbound_operations", options.cursor);
  const rows = await db(ctx)
    .prepare(
      "SELECT rowid AS sequence,operation_id, state, created_at, updated_at FROM outbound_operations WHERE failure_code IS NOT 'schedule_expired' AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?",
    )
    .bind(page.after, page.snapshot, limit + 1)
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

/** The Message-ID a composed mail answers: its In-Reply-To, or '' when it is not a reply. */
export function replyParent(input: Partial<NormalizedMail> | undefined): string {
  const value = input?.headers?.["In-Reply-To"];
  const id = messageIds(value)[0];
  return id !== undefined && id === value ? id : "";
}

export const getSentMail = withOutboundErrors(getSentMailImpl);

export const sentRecord = withOutboundErrors(sentRecordImpl);

export const getSentBody = withOutboundErrors(getSentBodyImpl);

export const listSentMail = withOutboundErrors(listSentMailImpl);
