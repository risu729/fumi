// Drafts: what their author wrote, by revision.
import { withOutboundErrors } from "./outbound-error.ts";
import {
  db,
  type DraftInput,
  fail,
  normalize,
  type OutboundContext,
  scope,
} from "./outbound-input.ts";
import { forwarded, sentParent } from "./outbound-message.ts";
import { pageCursor, pageLimit, pageState } from "./outbound-page.ts";
import { SENT_ID } from "../shared/mail-record.ts";
import type { MailPrincipal } from "../shared/principal.ts";

/** A draft is saved while it is still incomplete: sending checks it whole. */
async function draftInput(
  ctx: OutboundContext,
  principal: MailPrincipal,
  value: unknown,
): Promise<DraftInput> {
  const { forward, rest } = await forwarded(ctx, principal, value, true);
  const input = await normalize(ctx, principal, rest, {
    currentParent: true,
    draft: true,
    forward: forward !== undefined,
  });
  // Validate now and again at send time. A draft keeps only its author's input.
  if (input.reply_message_id && SENT_ID.test(input.reply_message_id))
    await sentParent(ctx, principal, input.reply_message_id, false);
  return {
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    from_address: input.from_address,
    subject: input.subject,
    payload: {
      ...(input.payload.text === undefined ? {} : { text: input.payload.text }),
      ...(input.payload.html === undefined ? {} : { html: input.payload.html }),
      attachments: input.payload.attachments.map(({ attachment_id, sha256 }) => ({
        attachment_id,
        sha256,
      })),
    },
    ...(input.reply_message_id ? { reply_message_id: input.reply_message_id } : {}),
    ...(forward === undefined ? {} : { forward_message_id: forward }),
    ...(input.quote === undefined ? {} : { quote: input.quote }),
    ...(input.include_attachments === undefined
      ? {}
      : { include_attachments: input.include_attachments }),
    ...(input.reply_to ? { reply_to: input.reply_to } : {}),
  };
}

/** `chosen` names a new draft beforehand, so that it can be asked for again; undefined when
 * this principal has it already. */
async function createNamedDraft(
  ctx: OutboundContext,
  principal: MailPrincipal,
  input: unknown,
  draftId: string,
) {
  scope(principal, "mail:draft");
  const saved = await draftInput(ctx, principal, input);
  const now = Date.now();
  const { meta } = await db(ctx)
    .prepare("INSERT INTO outbound_drafts VALUES (?, ?, 1, ?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(draftId, principal.id, JSON.stringify(saved), now, now)
    .run();
  if (!meta.changes) return undefined;
  return {
    draft_id: draftId,
    revision: 1,
    input: saved,
    created_at: now,
    updated_at: now,
  };
}

async function createDraftImpl(ctx: OutboundContext, principal: MailPrincipal, input: unknown) {
  return (
    (await createNamedDraft(ctx, principal, input, `draft_${crypto.randomUUID()}`)) ??
    fail("draft_conflict")
  );
}

async function getDraftImpl(ctx: OutboundContext, principal: MailPrincipal, draftId: string) {
  scope(principal, "mail:draft");
  return loadDraft(ctx, principal, draftId);
}

export async function loadDraft(ctx: OutboundContext, principal: MailPrincipal, draftId: string) {
  const draft = await db(ctx)
    .prepare(
      "SELECT draft_id, revision, input_json, created_at, updated_at FROM outbound_drafts WHERE draft_id = ? AND principal_id = ?",
    )
    .bind(draftId, principal.id)
    .first<{
      draft_id: string;
      revision: number;
      input_json: string;
      created_at: number;
      updated_at: number;
    }>();
  if (!draft) fail("draft_not_found");
  return {
    draft_id: draft.draft_id,
    revision: draft.revision,
    input: JSON.parse(draft.input_json) as DraftInput,
    created_at: draft.created_at,
    updated_at: draft.updated_at,
  };
}

async function updateDraftImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  draftId: string,
  expectedRevision: number,
  input: unknown,
) {
  scope(principal, "mail:draft");
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail("invalid_revision");
  const saved = await draftInput(ctx, principal, input);
  const original = await loadDraft(ctx, principal, draftId);
  const now = Date.now();
  const result = await db(ctx)
    .prepare(
      "UPDATE outbound_drafts SET input_json = ?, revision = revision + 1, updated_at = ? WHERE draft_id = ? AND principal_id = ? AND revision = ?",
    )
    .bind(JSON.stringify(saved), now, draftId, principal.id, expectedRevision)
    .run();
  if (!result.meta.changes) fail("draft_conflict");
  return {
    draft_id: draftId,
    revision: expectedRevision + 1,
    input: saved,
    created_at: original.created_at,
    updated_at: now,
  };
}

/** Removes a draft, and stops a send of it that still waits: like an edit (migration 0067),
 * this holds one that was sent by hand, so that its sender is told. */
async function deleteDraftImpl(ctx: OutboundContext, principal: MailPrincipal, draftId: string) {
  scope(principal, "mail:draft");
  const session = db(ctx);
  const [, deleted] = await session.batch([
    session
      .prepare(
        `UPDATE outbound_schedules
        SET state=iif(undo=1,'needs_review','cancelled'),failure_code='draft_deleted',updated_at=?
        WHERE principal_id=? AND draft_id=? AND state='scheduled'`,
      )
      .bind(Date.now(), principal.id, draftId),
    session
      .prepare("DELETE FROM outbound_drafts WHERE draft_id=? AND principal_id=?")
      .bind(draftId, principal.id),
  ]);
  if (!deleted?.meta.changes) fail("draft_not_found");
}

async function listDraftsImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  options: { limit?: number; cursor?: string } = {},
) {
  scope(principal, "mail:draft");
  const limit = pageLimit(options.limit);
  const page = await pageState(ctx, "outbound_drafts", principal.id, options.cursor);
  const rows = await db(ctx)
    .prepare(
      "SELECT rowid AS sequence,draft_id, revision, created_at, updated_at FROM outbound_drafts WHERE principal_id = ? AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?",
    )
    .bind(principal.id, page.after, page.snapshot, limit + 1)
    .all<{
      sequence: number;
      draft_id: string;
      revision: number;
      created_at: number;
      updated_at: number;
    }>();
  return {
    drafts: rows.results.slice(0, limit).map(({ sequence: _sequence, ...draft }) => draft),
    next_cursor:
      rows.results.length > limit
        ? pageCursor(page.snapshot, rows.results[limit - 1]?.sequence ?? 0, "outbound_drafts")
        : undefined,
  };
}

/** What a draft of this input would keep. */
export const draftedInput = withOutboundErrors(draftInput);

export const createDraft = withOutboundErrors(createDraftImpl);

/** A draft with an ID that the caller chose; undefined when there is one by it. */
export const createDraftAs = withOutboundErrors(createNamedDraft);

export const getDraft = withOutboundErrors(getDraftImpl);

export const updateDraft = withOutboundErrors(updateDraftImpl);

export const deleteDraft = withOutboundErrors(deleteDraftImpl);

export const listDrafts = withOutboundErrors(listDraftsImpl);
