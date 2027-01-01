/** Send at or after the approved time (ADR 0025). No session or provider
 * credential is stored. The scheduled handler resolves the current grant. */
import { resolveGrant } from "../shared/auth.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { getDraft } from "./outbound-drafts.ts";
import { authorizedSender, type NormalizedMail, type OutboundContext } from "./outbound-input.ts";
import { pageCursor, pageLimit, pageState } from "./outbound-page.ts";
import { sentEnvelope, sentInput } from "./outbound-sent.ts";
import {
  claimOperation,
  deliverClaimed,
  freezeScheduledMail,
  getSendStatus,
  prepareOperation,
  rejectExpiredClaim,
  scheduledMessage,
  validateSendKey,
  type ScheduledStatus,
} from "./outbound-submission.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { OutboundError, withOutboundErrors } from "./outbound-error.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import { scheduledReply } from "./scheduled-reply.ts";

const HORIZON = 30 * 24 * 60 * 60 * 1000;
const GRACE = 15 * 60 * 1000;
const MINUTE = 60_000;
/** How long the message of a held send is kept, for its owner to look at and send again. */
const HELD_KEPT = 30 * 24 * 60 * 60 * 1000;
/** How long a send by hand waits before it goes, so that it can be taken back. */
export const UNDO_SECONDS = 10;
/** A Worker runs on for 30 seconds after its answer, and a submission can take 15 of them and
 * then has its result to store: one that is not under way this long after is left to the pass. */
const UNDO_LATEST = 13_000;
// Bounded reads and a time budget for the shared cron, no limit on pending mail.
const PAGE = 20;

function fail(code: string): never {
  throw new OutboundError(code);
}
function authorize(principal: MailPrincipal, draft = false, reads = false) {
  if (
    !principal.id ||
    !principal.scopes.includes("mail:send") ||
    (draft && !principal.scopes.includes("mail:draft")) ||
    (reads && !principal.scopes.includes("mail:read"))
  )
    fail("forbidden");
}

/** Require a real calendar date and an explicit offset. Reject finer precision
 * than the stored millisecond so a send never rounds down to an earlier time. */
function instant(value: string): number {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(
      value,
    ) ||
    value.endsWith("-00:00")
  )
    fail("invalid_send_at");
  const day = value.slice(0, 10);
  const calendar = Date.parse(day);
  const at = Date.parse(value);
  if (
    !Number.isFinite(at) ||
    !Number.isFinite(calendar) ||
    new Date(calendar).toISOString().slice(0, 10) !== day
  )
    fail("invalid_send_at");
  return at;
}

/** An immediate send goes whatever arrived in its conversation meanwhile, as any other. */
const ANY_CONVERSATION = { hash: null, sql: "1", bindings: [] };

type Request =
  | { draft: { id: string; revision: number } }
  | { mail: { reply_message_id?: string | undefined }; resolve: () => Promise<unknown> };

/** When a send goes: at the approved time, or once the seconds to take it back have passed. */
type When = { at: number } | { undo: true };

async function requestHash(request: Request, when: When) {
  const input = "draft" in request ? { draft: request.draft } : { mail: request.mail };
  // Object property order and equivalent UTC offsets carry no intent. Array
  // order, the exact draft revision, and every authored field do.
  return sha256Hex(
    JSON.stringify({ version: "scheduled-request-v1", ...when, ...input }, (_key, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          )
        : value,
    ),
  );
}

const schedule = (
  ctx: OutboundContext,
  principal: MailPrincipal,
  key: string,
  sendAt: string,
  request: Request,
) => reserve(ctx, principal, key, () => ({ at: instant(sendAt) }), request);

/** Send a draft now, but let it be taken back with `cancelScheduledSend` for a few seconds.
 * The caller runs `dispatchUndoable`; the scheduled pass sends what that one missed. */
const sendUndoable = (
  ctx: OutboundContext,
  principal: MailPrincipal,
  key: string,
  draft: { id: string; revision: number },
) => reserve(ctx, principal, key, () => ({ undo: true }), { draft });

async function reserve(
  ctx: OutboundContext,
  principal: MailPrincipal,
  key: string,
  asked: () => When,
  request: Request,
) {
  const draft = "draft" in request ? request.draft : undefined;
  authorize(principal, !!draft, "mail" in request && request.mail.reply_message_id !== undefined);
  validateSendKey(key);
  const when = asked();
  const undo = "undo" in when;
  const hash = await requestHash(request, when);
  const db = ctx.MAIL_CATALOG.withSession("first-primary");
  const existing = async () => {
    // A due schedule can turn into an operation between two independent reads.
    const [scheduled, immediate] = await db.batch<{ operation_id: string; request_hash: string }>([
      db
        .prepare(
          "SELECT operation_id,request_hash FROM outbound_schedules WHERE principal_id=? AND idempotency_key=?",
        )
        .bind(principal.id, key),
      db
        .prepare("SELECT 1 FROM outbound_operations WHERE principal_id=? AND idempotency_key=?")
        .bind(principal.id, key),
    ]);
    const row = scheduled?.results[0];
    if (row) {
      if (row.request_hash !== hash) fail("idempotency_conflict");
      return getSendStatus(ctx, principal, row.operation_id);
    }
    if (immediate?.results.length) fail("idempotency_conflict");
    return null;
  };
  // A retry is also valid after the time has passed, a draft has changed,
  // or the original mail needed to compose a reply is no longer readable.
  const retry = await existing();
  if (retry) return retry;
  const asOf = Date.now();
  if (!undo && (when.at <= asOf || when.at > asOf + HORIZON)) fail("invalid_send_at");
  let author: unknown;
  if ("draft" in request) {
    const saved = await getDraft(ctx, principal, request.draft.id);
    if (saved.revision !== request.draft.revision) fail("draft_conflict");
    author = saved.input;
  } else {
    try {
      author = await request.resolve();
    } catch (error) {
      if (error instanceof MailReadError) fail(error.code);
      throw error;
    }
  }
  const { input, forward } = await freezeScheduledMail(ctx, principal, author);
  const reply = undo ? ANY_CONVERSATION : await scheduledReply(ctx, principal, input);
  const json = JSON.stringify({
    version: "outbound-v1",
    input,
    draft: draft ?? null,
    forward_message_id: forward ?? null,
  });
  const inputHash = await sha256Hex(json);
  const operation = `send_${crypto.randomUUID()}`;
  const inputKey = `outbound/sent/${operation}/input.json`;
  // Only the schedule knows this private key until dispatch creates a Sent row.
  await ctx.MAIL_ARCHIVE.put(inputKey, json, {
    sha256: inputHash,
    httpMetadata: { contentType: "application/json" },
  });
  const fence = draft
    ? "AND EXISTS (SELECT 1 FROM outbound_drafts WHERE draft_id=? AND principal_id=? AND revision=?)"
    : "";
  // The seconds to take it back start here, not before its files were read.
  const now = Date.now();
  const at = undo ? now + UNDO_SECONDS * 1000 : when.at;
  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO outbound_schedules
      (operation_id,principal_id,idempotency_key,request_hash,input_key,input_hash,reply_hash,draft_id,draft_revision,
        send_at,next_attempt_at,undo,state,created_at,updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,'scheduled',?,? WHERE (${reply.sql}) ${fence}`,
    )
    .bind(
      operation,
      principal.id,
      key,
      hash,
      inputKey,
      inputHash,
      reply.hash,
      draft?.id ?? null,
      draft?.revision ?? null,
      at,
      at,
      undo ? 1 : 0,
      now,
      now,
      ...reply.bindings,
      ...(draft ? [draft.id, principal.id, draft.revision] : []),
    )
    .run();
  if (inserted.meta.changes) return getSendStatus(ctx, principal, operation);
  // Only delete on a definite lost race, never after an ambiguous D1 error.
  await ctx.MAIL_ARCHIVE.delete(inputKey);
  const winner = await existing();
  if (winner) return winner;
  fail(draft ? "draft_conflict" : "reply_context_unavailable");
}

async function list(
  ctx: OutboundContext,
  principal: MailPrincipal,
  options: { limit?: number; cursor?: string } = {},
) {
  authorize(principal);
  const limit = pageLimit(options.limit);
  const page = await pageState(ctx, "outbound_schedules", principal.id, options.cursor);
  const { results } = await ctx.MAIL_CATALOG.withSession("first-primary")
    .prepare(
      `SELECT rowid AS sequence,operation_id,state,send_at,draft_id,draft_revision,failure_code,created_at,updated_at
      FROM outbound_schedules WHERE principal_id=? AND state IN ('scheduled','needs_review')
        AND rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`,
    )
    .bind(principal.id, page.after, page.snapshot, limit + 1)
    .all<ScheduledStatus & { sequence: number }>();
  return {
    scheduled_sends: results.slice(0, limit).map(({ sequence: _sequence, ...row }) => ({
      ...row,
      send_at: new Date(row.send_at).toISOString(),
    })),
    next_page_token:
      results.length > limit
        ? pageCursor(page.snapshot, results[limit - 1]!.sequence, "outbound_schedules")
        : null,
  };
}

/** A send that waits or was held, with the message as it was approved: null when it is gone. */
export interface WaitingSend {
  operation_id: string;
  state: "scheduled" | "needs_review";
  send_at: number;
  draft_id: string | null;
  failure_code: string | null;
  /** The operation that sent its draft since. */
  newer: string | null;
  mail: NormalizedMail | null;
}

/** The ID of a draft that was made of a send to send it again (src/web/web-write.ts): this, then
 * hexadecimal digits. */
export const againDraft = (operation: string) => `draft_again_${operation}_`;

/** A schedule `q` of a draft that waits, said so that SQLite finds it by its draft: these are
 * the terms of the partial index outbound_schedules_draft. */
export const DRAFT_WAITS_SQL = `q.state='scheduled' AND q.state IN ('scheduled','dispatched') AND q.draft_id IS NOT NULL`;

/** The last send since of what the row `s` of `outbound_schedules` or `outbound_operations`
 * was to send: of its draft, or of one that was made of it. A refused one is none,
 * nor is one that never started. */
const NEWER_SQL = `(SELECT operation_id FROM (
    SELECT o.operation_id,o.created_at FROM outbound_operations o
      WHERE o.principal_id=s.principal_id AND o.draft_id=s.draft_id
        AND o.state NOT IN ('rejected','prepared') AND +o.created_at>s.created_at
    UNION ALL SELECT o.operation_id,o.created_at FROM outbound_operations o
      WHERE o.principal_id=s.principal_id AND o.state NOT IN ('rejected','prepared')
        AND o.draft_id>='draft_again_'||s.operation_id||'_' AND o.draft_id<'draft_again_'||s.operation_id||'_g'
    UNION ALL SELECT q.operation_id,q.created_at FROM outbound_schedules q
      WHERE q.principal_id=s.principal_id AND q.draft_id=s.draft_id
        AND ${DRAFT_WAITS_SQL} AND q.created_at>s.created_at
    UNION ALL SELECT q.operation_id,q.created_at FROM outbound_schedules q
      WHERE q.principal_id=s.principal_id AND ${DRAFT_WAITS_SQL}
        AND q.draft_id>='draft_again_'||s.operation_id||'_' AND q.draft_id<'draft_again_'||s.operation_id||'_g'
  ) ORDER BY created_at DESC LIMIT 1)`;
const waitingSql = (newer: string) => `SELECT s.operation_id,s.state,s.send_at,s.draft_id,
    s.failure_code,s.input_key,s.input_hash,${newer} AS newer FROM outbound_schedules s`;
type WaitingRecord = Omit<WaitingSend, "mail"> & { input_key: string | null; input_hash: string };

async function withMail(ctx: OutboundContext, rows: WaitingRecord[]): Promise<WaitingSend[]> {
  return Promise.all(
    rows.map(async ({ input_key: key, input_hash: hash, ...row }) => ({
      ...row,
      mail: key === null ? null : await messageOf(ctx, { input_key: key, input_hash: hash }),
    })),
  );
}

/** At most `limit` of each: the sends that were held and are still to be seen to, the last
 * first, and the ones that wait, the next first. */
async function listWaiting(ctx: OutboundContext, principal: MailPrincipal, limit: number) {
  // It holds what the owner wrote and what a mail said.
  authorize(principal, false, true);
  const db = ctx.MAIL_CATALOG.withSession("first-primary");
  const [held, waits] = await db.batch<WaitingRecord>([
    db
      .prepare(
        `${waitingSql("NULL")} WHERE s.principal_id=? AND s.state='needs_review'
        AND s.input_key IS NOT NULL AND ${NEWER_SQL} IS NULL ORDER BY s.send_at DESC,s.rowid LIMIT ?`,
      )
      .bind(principal.id, limit),
    db
      .prepare(
        `${waitingSql(NEWER_SQL)} WHERE s.principal_id=? AND s.state='scheduled'
        ORDER BY s.send_at,s.rowid LIMIT ?`,
      )
      .bind(principal.id, limit),
  ]);
  return {
    held: await withMail(ctx, held!.results),
    waits: await withMail(ctx, waits!.results),
  };
}

/** One send that waits or was held; null when it is neither. */
async function oneWaiting(ctx: OutboundContext, principal: MailPrincipal, operation: string) {
  authorize(principal, false, true);
  const { results } = await ctx.MAIL_CATALOG.withSession("first-primary")
    .prepare(
      `${waitingSql(NEWER_SQL)} WHERE s.operation_id=? AND s.principal_id=?
        AND s.state IN ('scheduled','needs_review')`,
    )
    .bind(operation, principal.id)
    .all<WaitingRecord>();
  return (await withMail(ctx, results))[0] ?? null;
}

/** The last send since of what this one was to send, or of a draft made of it. */
async function sentSince(ctx: OutboundContext, principal: MailPrincipal, operation: string) {
  return ctx.MAIL_CATALOG.withSession("first-primary")
    .prepare(
      `SELECT ${NEWER_SQL} AS newer FROM outbound_operations s
        WHERE s.operation_id=? AND s.principal_id=?`,
    )
    .bind(operation, principal.id)
    .first<string>("newer");
}
async function messageOf(ctx: OutboundContext, row: { input_key: string; input_hash: string }) {
  try {
    return await sentInput(ctx, row);
  } catch (error) {
    // Taken back or cleaned up since the row was read.
    if (error instanceof OutboundError && error.code === "send_content_unavailable") return null;
    throw error;
  }
}

async function cancel(ctx: OutboundContext, principal: MailPrincipal, id: string) {
  authorize(principal);
  const db = ctx.MAIL_CATALOG.withSession("first-primary");
  const [, rows] = await db.batch<{ state: string }>([
    db
      .prepare(`UPDATE outbound_schedules SET state='cancelled',failure_code=NULL,updated_at=?
      WHERE operation_id=? AND principal_id=? AND state IN ('scheduled','needs_review')`)
      .bind(Date.now(), id, principal.id),
    db
      .prepare("SELECT state FROM outbound_schedules WHERE operation_id=? AND principal_id=?")
      .bind(id, principal.id),
  ]);
  const state = rows?.results[0]?.state;
  if (!state) fail("send_not_found");
  if (state !== "cancelled") fail("too_late_to_cancel");
  return getSendStatus(ctx, principal, id);
}

export const scheduleSend = withOutboundErrors(schedule);
export const sendWithUndo = withOutboundErrors(sendUndoable);
export const listScheduledSends = withOutboundErrors(list);
export const waitingSends = withOutboundErrors(listWaiting);
export const waitingSend = withOutboundErrors(oneWaiting);
export const newerSend = withOutboundErrors(sentSince);
export const cancelScheduledSend = withOutboundErrors(cancel);

interface Pending extends ScheduledStatus {
  principal_id: string;
  idempotency_key: string;
  request_hash: string;
  input_key: string;
  input_hash: string;
  reply_hash: string | null;
  undo: number;
}

type Environment = OutboundContext & { MAIL_GRANTS: string };
type Clock = () => number;

async function dispatch(
  ctx: Environment,
  db: D1DatabaseSession,
  row: Pending,
  clock: Clock,
  /** Whether there is still time to submit it; asked last, before it is claimed. */
  inTime: () => boolean = () => true,
) {
  const operationId = row.operation_id;
  const hold = async (code: string) => {
    const changed = await db
      .prepare(`UPDATE outbound_schedules SET state='needs_review',failure_code=?,updated_at=?
      WHERE operation_id=? AND state='scheduled'`)
      .bind(code, clock(), operationId)
      .run();
    return changed.meta.changes ? ("held" as const) : ("skipped" as const);
  };
  if (clock() > row.send_at + GRACE) return hold("too_late");
  const grants = ctx.MAIL_GRANTS;
  let principal = resolveGrant(grants, row.principal_id);
  if (!principal) return hold("permission_changed");
  let input;
  let message;
  let reply;
  try {
    authorize(principal, row.draft_id !== null);
    const envelope = await sentEnvelope(ctx, row);
    input = envelope.input;
    // It holds what a mail said, so the permission to read mail must still stand.
    const reads = input.reply_message_id !== undefined || !!envelope.forward_message_id;
    authorize(principal, row.draft_id !== null, reads);
    message = await scheduledMessage(ctx, principal, input);
    reply = row.undo ? ANY_CONVERSATION : await scheduledReply(ctx, principal, input);
    // Check any rotation visible after preflight. An in-flight Worker can still
    // have its version's original binding, so cancellation is fenced in D1 too.
    const current = ctx.MAIL_GRANTS;
    if (current !== grants) {
      principal = resolveGrant(current, row.principal_id);
      if (!principal) return hold("permission_changed");
      authorize(principal, row.draft_id !== null, reads);
      authorizedSender(principal, input.from_address);
    }
  } catch (error) {
    if (!(error instanceof OutboundError)) throw error;
    if (["forbidden", "sender_forbidden"].includes(error.code)) return hold("permission_changed");
    return hold(
      error.code === "reply_context_unavailable" ? "reply_changed" : "content_unavailable",
    );
  }
  if (reply.hash !== row.reply_hash) return hold("reply_changed");
  const now = clock();
  if (now > row.send_at + GRACE) return hold("too_late");
  if (!inTime()) return "deferred" as const;
  const receiptKey = `outbound/sent/${operationId}/receipt.json`;
  const insert = prepareOperation(
    db,
    principal.id,
    input,
    {
      operationId,
      key: row.idempotency_key,
      hash: row.input_hash,
      requestHash: row.request_hash,
      inputKey: row.input_key,
      receiptKey,
      now,
      draft:
        row.draft_id === null ? undefined : { id: row.draft_id, revision: row.draft_revision! },
    },
    {
      sql: `EXISTS (SELECT 1 FROM outbound_schedules WHERE operation_id=? AND principal_id=?
      AND state='scheduled' AND send_at BETWEEN ? AND ?) AND (${reply.sql})`,
      bindings: [operationId, principal.id, now - GRACE, now, ...reply.bindings],
    },
  );
  // One transaction, including the reply and revision fences. An old Worker
  // never sees a scheduled operation in a resumable prepared state.
  const results = await db.batch([
    ...insert,
    ...claimOperation(db, operationId),
    db
      .prepare(`UPDATE outbound_schedules SET state='dispatched',updated_at=?
      WHERE operation_id=? AND state='scheduled' AND EXISTS (
        SELECT 1 FROM outbound_operations WHERE operation_id=? AND state='submitting')`)
      .bind(now, operationId, operationId),
  ]);
  if (
    !results[0]?.meta.changes ||
    !results[insert.length]?.meta.changes ||
    !results.at(-1)?.meta.changes
  ) {
    return hold(row.reply_hash ? "reply_changed" : "draft_changed");
  }
  // A slow D1 round trip can itself cross the deadline. Nothing asynchronous
  // remains between this final time check and the provider call.
  const claimedAt = clock();
  if (claimedAt > row.send_at + GRACE) {
    await rejectExpiredClaim(db, operationId, principal.id, claimedAt);
    return "held" as const;
  }
  await deliverClaimed(ctx, db, principal, operationId, message, row.input_hash, receiptKey);
  return "submitted" as const;
}

/** Send one that can be taken back, once its seconds have passed. What fails, or is not ready
 * in time, before it is claimed is left to the scheduled pass. Never throws: a storage error
 * can contain mail, and nobody waits for this one. */
export async function dispatchUndoable(
  ctx: Environment,
  operationId: string,
  wait: (ms: number) => Promise<unknown> = (ms) => scheduler.wait(ms),
  clock: Clock = Date.now,
) {
  try {
    return await afterUndo(ctx, operationId, wait, clock);
  } catch {
    return "deferred" as const;
  }
}

async function afterUndo(
  ctx: Environment,
  operationId: string,
  wait: (ms: number) => Promise<unknown>,
  clock: Clock,
) {
  const start = clock();
  const db = ctx.MAIL_CATALOG.withSession("first-primary");
  const read = () =>
    db
      .prepare(
        "SELECT * FROM outbound_schedules WHERE operation_id=? AND undo=1 AND state='scheduled'",
      )
      .bind(operationId)
      .first<Pending>();
  const waiting = await read();
  if (!waiting) return "skipped" as const;
  await wait(Math.max(0, waiting.send_at - clock()));
  // Read again: it may have been taken back, or sent by a pass.
  const row = await read();
  if (!row) return "skipped" as const;
  // A timer may end a moment before the clock reaches the time, which the claim compares.
  return dispatch(
    ctx,
    db,
    row,
    () => Math.max(clock(), row.send_at),
    () => clock() - start <= UNDO_LATEST,
  );
}

/** A full page is followed by another while this stage has time. A transient
 * read failure goes behind other due work. A claimed operation never comes back. */
export async function dispatchScheduledSends(ctx: Environment, clock: Clock = Date.now) {
  // The next page must see every claim, hold and deferral from the previous
  // page, even when D1 serves subsequent reads from a replica.
  const db = ctx.MAIL_CATALOG.withSession("first-primary");
  const start = clock();
  const totals = { submitted: 0, held: 0, skipped: 0, deferred: 0, removed: 0 };
  // Expire the entire older backlog in one indexed update even after a rollback.
  const expired = await db
    .prepare(`UPDATE outbound_schedules SET state='needs_review',failure_code='too_late',updated_at=?
    WHERE state='scheduled' AND next_attempt_at<=? AND send_at<?`)
    .bind(start, start, start - GRACE)
    .run();
  totals.held = expired.meta.changes;
  while (clock() - start < MINUTE) {
    // oxlint-disable-next-line no-await-in-loop -- Re-read the earliest eligible page after its claims.
    const { results } = await db
      .prepare(`SELECT * FROM outbound_schedules WHERE state='scheduled' AND next_attempt_at<=?
      ORDER BY next_attempt_at,send_at,rowid LIMIT ?`)
      .bind(start, PAGE)
      .all<Pending>();
    for (const row of results) {
      if (clock() - start >= MINUTE) break;
      try {
        // oxlint-disable-next-line no-await-in-loop -- One message's attachment bytes in memory at a time.
        totals[await dispatch(ctx, db, row, clock)] += 1;
      } catch {
        // Storage errors can contain mail. Keep only a count. If the batch committed
        // the state guard excludes this operation from every subsequent attempt.
        // oxlint-disable-next-line no-await-in-loop -- Move this row behind other due work before continuing.
        await db
          .prepare(`UPDATE outbound_schedules SET next_attempt_at=?
          WHERE operation_id=? AND state='scheduled'`)
          .bind(clock() + MINUTE, row.operation_id)
          .run();
        totals.deferred += 1;
      }
    }
    if (results.length < PAGE) break;
  }
  const abandoned = await db
    .prepare(`SELECT operation_id,input_key FROM outbound_schedules
    WHERE input_key IS NOT NULL AND state IN ('cancelled','needs_review')
      AND (state='cancelled' OR updated_at<?) ORDER BY updated_at LIMIT ?`)
    .bind(start - HELD_KEPT, PAGE)
    .all<{ operation_id: string; input_key: string }>();
  if (abandoned.results.length) {
    await ctx.MAIL_ARCHIVE.delete(abandoned.results.map((row) => row.input_key));
    await db
      .prepare(`UPDATE outbound_schedules SET input_key=NULL
      WHERE operation_id IN (SELECT value FROM json_each(?)) AND state IN ('cancelled','needs_review')`)
      .bind(JSON.stringify(abandoned.results.map((row) => row.operation_id)))
      .run();
    totals.removed = abandoned.results.length;
  }
  return totals;
}
