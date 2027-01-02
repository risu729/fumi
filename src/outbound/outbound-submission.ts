// Sending: one claimed submission per idempotency key, its receipt, and its status.
import * as v from "valibot";
import { loadDraft } from "./outbound-drafts.ts";
import { OutboundError, withOutboundErrors } from "./outbound-error.ts";
import {
  db,
  earlierReplyHeaders,
  fail,
  normalize,
  type NormalizedMail,
  readSentEnvelope,
  OUTBOUND_LIMITS,
  type OutboundContext,
  scope,
  withinMessageSize,
} from "./outbound-input.ts";
import { compose, forwarded, forwardParent } from "./outbound-message.ts";
import { type Operation, replyParent } from "./outbound-sent.ts";
import { indexSentBody } from "../search/sent-body-search.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";
import { queueMailTask } from "../shared/mail-tasks.ts";
import { sha256Hex } from "../shared/sha256.ts";

/** How long a send waits to index its body before answering (ADR 0022). */
const SEND_INDEX_TIMEOUT_MS = 5000;

/** How long after it is handed over a send is looked at again (src/outbound/outbound-settle.ts):
 * after the provider's 15 seconds and the indexing. */
export const SEND_SETTLE_MS = 60_000;

/** What fumi writes to R2 when Cloudflare accepted a send. */
const acceptanceReceipt = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    version: v.literal("outbound-v1"),
    operation_id: v.string(),
    input_hash: v.string(),
    provider_message_id: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)),
    accepted_at: v.pipe(
      v.string(),
      v.check((value) => Number.isFinite(Date.parse(value))),
    ),
  }),
);

const definiteRejections = new Set([
  "E_VALIDATION_ERROR",
  "E_FIELD_MISSING",
  "E_TOO_MANY_RECIPIENTS",
  "E_TOO_MANY_ATTACHMENTS",
  "E_SENDER_NOT_VERIFIED",
  "E_RECIPIENT_NOT_ALLOWED",
  "E_RECIPIENT_SUPPRESSED",
  "E_ACCOUNT_SUSPENDED",
  "E_SENDER_DOMAIN_NOT_AVAILABLE",
  "E_CONTENT_TOO_LARGE",
  "E_RATE_LIMIT_EXCEEDED",
  "E_DAILY_LIMIT_EXCEEDED",
  "E_HEADER_NOT_ALLOWED",
  "E_HEADER_USE_API_FIELD",
  "E_HEADER_VALUE_INVALID",
  "E_HEADER_VALUE_TOO_LONG",
  "E_HEADER_NAME_INVALID",
  "E_HEADERS_TOO_LARGE",
  "E_HEADERS_TOO_MANY",
]);

export interface ScheduledStatus {
  operation_id: string;
  state: "scheduled" | "cancelled" | "needs_review";
  send_at: number;
  draft_id: string | null;
  draft_revision: number | null;
  failure_code: string | null;
  created_at: number;
  updated_at: number;
}

async function getSendStatusImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  operationId: string,
) {
  scope(principal, "mail:send");
  const session = db(ctx);
  // One batch is one snapshot: an event projected between two separate reads
  // could pair an unknown submission with a delivered recipient.
  const [operations, recipients, schedules] = await session.batch([
    session.prepare("SELECT * FROM outbound_operations WHERE operation_id = ?").bind(operationId),
    session
      .prepare(
        "SELECT address, kind, state, event_timestamp FROM outbound_recipients WHERE operation_id = ? ORDER BY kind, address",
      )
      .bind(operationId),
    session
      .prepare(
        "SELECT operation_id,state,send_at,draft_id,draft_revision,failure_code,created_at,updated_at FROM outbound_schedules WHERE operation_id=? AND state<>'dispatched'",
      )
      .bind(operationId),
  ]);
  const operation = operations?.results[0] as Operation | undefined;
  const schedule = schedules?.results[0] as ScheduledStatus | undefined;
  if (schedule) {
    return {
      ...schedule,
      send_at: new Date(schedule.send_at).toISOString(),
      provider_message_id: null,
      recipients: [],
    };
  }
  if (!operation || !recipients) fail("send_not_found");
  // Whom a mail went to, Bcc included, is its content: reading another's takes `mail:read`.
  const readable = operation.principal_id === principal.id || hasScope(principal, "mail:read");
  // A process can disappear at any point after claim. A surviving claim is
  // uncertainty, never permission for a second provider call.
  return {
    operation_id: operationId,
    state: operation.state === "submitting" ? "unknown" : operation.state,
    provider_message_id: operation.provider_message_id,
    failure_code: operation.failure_code,
    recipients: (readable ? recipients.results : []) as {
      address: string;
      kind: string;
      state: string;
      event_timestamp: number;
    }[],
    ...(readable ? {} : { recipients_omitted: true }),
    created_at: operation.created_at,
    updated_at: operation.updated_at,
  };
}

async function sendMailImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  input: unknown,
  idempotencyKey: string,
) {
  scope(principal, "mail:send");
  return submit(ctx, principal, await normalize(ctx, principal, input), idempotencyKey);
}

async function sendDraftImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  draftId: string,
  expectedRevision: number,
  idempotencyKey: string,
) {
  scope(principal, "mail:send");
  const draft = await loadDraft(ctx, draftId);
  if (draft.revision !== expectedRevision) fail("draft_conflict");
  const { forward, rest } = await forwarded(ctx, principal, draft.input);
  return submit(
    ctx,
    principal,
    await normalize(ctx, principal, rest, { forward: forward !== undefined }),
    idempotencyKey,
    { id: draftId, revision: expectedRevision },
    forward,
  );
}

async function forwardMailImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  parentRawKey: string,
  input: unknown,
  idempotencyKey: string,
) {
  scope(principal, "mail:send");
  await forwardParent(ctx, principal, parentRawKey);
  return submit(
    ctx,
    principal,
    await normalize(ctx, principal, input, { forward: true }),
    idempotencyKey,
    undefined,
    parentRawKey,
  );
}

async function providerMessage(
  ctx: OutboundContext,
  input: NormalizedMail,
): Promise<EmailMessageBuilder> {
  const attachments = await Promise.all(
    input.payload["attachments"].map(async (reference) => {
      const object = await ctx.MAIL_ARCHIVE.get(reference.object_key);
      if (
        !object ||
        object.size !== reference.size ||
        object.size > OUTBOUND_LIMITS.attachmentBytes
      )
        fail("attachment_unavailable");
      const content = await object.arrayBuffer();
      if ((await sha256Hex(new Uint8Array(content))) !== reference.sha256)
        fail("attachment_unavailable");
      return {
        filename: reference.filename,
        type: reference.content_type,
        disposition: "attachment" as const,
        content,
      };
    }),
  );
  return {
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    from: input.from_address,
    subject: input.subject,
    ...(input.payload.text === undefined ? {} : { text: input.payload.text }),
    ...(input.payload.html === undefined ? {} : { html: input.payload.html }),
    ...(input.reply_to === undefined ? {} : { replyTo: input.reply_to }),
    headers: input.headers,
    attachments,
  };
}

export function validateSendKey(key: string) {
  if (typeof key !== "string" || !/^[\x21-\x7e]{1,160}$/.test(key)) fail("invalid_idempotency_key");
}

async function checkReservation(session: D1DatabaseSession, principal: string, key: string) {
  if (
    await session
      .prepare("SELECT 1 FROM outbound_schedules WHERE principal_id=? AND idempotency_key=?")
      .bind(principal, key)
      .first()
  )
    fail("idempotency_conflict");
}

/** Shared, atomic operation, recipient and lifecycle writes. A schedule adds its
 * time, cancellation and reply checks to the same INSERT as the draft fence. */
export function prepareOperation(
  session: D1DatabaseSession,
  principalId: string,
  input: NormalizedMail,
  details: {
    operationId: string;
    key: string;
    hash: string;
    requestHash: string;
    inputKey: string;
    receiptKey: string;
    now: number;
    draft: { id: string; revision: number } | undefined;
  },
  guard?: { sql: string; bindings: (string | number | null)[] },
) {
  const { operationId, key, hash, requestHash, inputKey, receiptKey, draft, now } = details;
  const draftFence = draft
    ? " AND EXISTS (SELECT 1 FROM outbound_drafts WHERE draft_id = ? AND revision = ?)"
    : "";
  return [
    session
      .prepare(
        `INSERT OR IGNORE INTO outbound_operations (operation_id,principal_id,idempotency_key,input_hash,request_hash,from_address,input_key,receipt_key,state,draft_id,draft_revision,created_at,updated_at,subject,attachment_count,reply_parent_message_id) SELECT ?,?,?,?,?,?,?,?,'prepared',?,?,?,?,?,?,? WHERE (${guard?.sql ?? "1"})${draftFence}`,
      )
      .bind(
        operationId,
        principalId,
        key,
        hash,
        requestHash,
        input.from_address,
        inputKey,
        receiptKey,
        draft?.id ?? null,
        draft?.revision ?? null,
        now,
        now,
        // Search fields of the composed message, as archived in input.json.
        input.subject,
        input.payload.attachments.length,
        replyParent(input),
        ...(guard?.bindings ?? []),
        ...(draft ? [draft.id, draft.revision] : []),
      ),
    ...(["to", "cc", "bcc"] as const).flatMap((kind) =>
      input[kind].map((recipient) =>
        session
          .prepare(
            "INSERT INTO outbound_recipients (operation_id,address,kind) SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM outbound_operations WHERE operation_id = ? AND state='prepared')",
          )
          .bind(operationId, recipient, kind, operationId),
      ),
    ),
  ];
}

/** Validate and compose once at approval. A later Worker never rebuilds the body. */
export async function freezeScheduledMail(
  ctx: OutboundContext,
  principal: MailPrincipal,
  value: unknown,
) {
  const { forward, rest } = await forwarded(ctx, principal, value, true);
  const input = await compose(
    ctx,
    await normalize(ctx, principal, rest, {
      currentParent: true,
      forward: forward !== undefined,
    }),
    forward,
  );
  await providerMessage(ctx, input);
  return { input, forward };
}

/** Apply the current grant and envelope limits to exactly the bytes approved.
 * The send checks every attachment again, including originals quoted by a reply. */
export async function scheduledMessage(
  ctx: OutboundContext,
  principal: MailPrincipal,
  input: NormalizedMail,
) {
  scope(principal, "mail:send");
  if (input.reply_message_id !== undefined) scope(principal, "mail:read");
  const { to, cc, bcc, from_address, subject, reply_to, payload } = input;
  await normalize(ctx, principal, {
    to,
    cc,
    bcc,
    from_address,
    subject,
    reply_to,
    payload: {
      text: payload.text,
      html: payload.html,
      attachments: payload.attachments
        .filter((file) => !file.attachment_id.startsWith("part_"))
        .map(({ attachment_id, sha256 }) => ({ attachment_id, sha256 })),
    },
  });
  if (
    payload.attachments.length > OUTBOUND_LIMITS.attachments ||
    payload.attachments.reduce((sum, file) => sum + file.size, 0) >
      OUTBOUND_LIMITS.totalAttachmentBytes
  )
    fail("attachment_limit");
  return providerMessage(ctx, withinMessageSize(input));
}

async function submit(
  ctx: OutboundContext,
  principal: MailPrincipal,
  authored: NormalizedMail,
  key: string,
  draft?: { id: string; revision: number },
  forward?: string,
) {
  validateSendKey(key);
  const session = db(ctx);
  // The caller's request identifies the operation; the composed message is what is
  // archived and sent. Composition reads the parent and can change between
  // releases, so a same-key retry is matched on the request before composing.
  // A reply submitted under the earlier References rule also matches its request.
  const earlier = earlierReplyHeaders.get(authored);
  const requests = earlier ? [authored, { ...authored, headers: earlier }] : [authored];
  const hashes = async (version: string) =>
    Promise.all(
      requests.map(async (request) =>
        sha256Hex(
          JSON.stringify({
            version,
            input: request,
            draft: draft ?? null,
            forward_message_id: forward ?? null,
          }),
        ),
      ),
    );
  const requestHashes = await hashes("outbound-request-v1");
  const requestHash = requestHashes[0] ?? "";
  // Rows from before request_hash stored only the digest of the uncomposed envelope.
  const sameRequest = async (row: Operation, composedHash?: string) =>
    row.request_hash
      ? requestHashes.includes(row.request_hash)
      : composedHash
        ? row.input_hash === composedHash
        : (await hashes("outbound-v1")).includes(row.input_hash);
  let operation = await session
    .prepare("SELECT * FROM outbound_operations WHERE principal_id = ? AND idempotency_key = ?")
    .bind(principal.id, key)
    .first<Operation>();
  let input: NormalizedMail;
  let json: string;
  let hash: string;
  if (operation) {
    if (!(await sameRequest(operation))) fail("idempotency_conflict");
    if (operation.state !== "prepared")
      return getSendStatus(ctx, principal, operation.operation_id);
    // An unclaimed operation resumes from its archived message and is never recomposed.
    const archived = await ctx.MAIL_ARCHIVE.get(operation.input_key);
    if (!archived || archived.size > 6 * 1024 * 1024) fail("send_content_unavailable");
    json = await archived.text();
    hash = operation.input_hash;
    if ((await sha256Hex(json)) !== hash) fail("send_content_unavailable");
    input = (readSentEnvelope(json) ?? fail("send_content_unavailable")).input;
  } else {
    await checkReservation(session, principal.id, key);
    // The archived input is the composed message, so the sent record matches what was submitted.
    input = await compose(ctx, authored, forward);
    json = JSON.stringify({
      version: "outbound-v1",
      input,
      draft: draft ?? null,
      forward_message_id: forward ?? null,
    });
    hash = await sha256Hex(json);
  }
  // Resolve and hash every attachment before writing an operation or claiming it.
  const message = await providerMessage(ctx, input);
  const operationId = operation?.operation_id ?? `send_${crypto.randomUUID()}`;
  const inputKey = `outbound/sent/${operationId}/input.json`;
  const receiptKey = `outbound/sent/${operationId}/receipt.json`;
  if (!operation) {
    await ctx.MAIL_ARCHIVE.put(inputKey, json, {
      sha256: hash,
      httpMetadata: { contentType: "application/json" },
    });
    const [inserted] = await session.batch(
      prepareOperation(session, principal.id, input, {
        operationId,
        key,
        hash,
        requestHash,
        inputKey,
        receiptKey,
        draft,
        now: Date.now(),
      }),
    );
    // A competing schedule or send can win while R2 is being written. Only a
    // definite lost INSERT makes this fresh input safe to delete.
    if (inserted?.meta.changes === 0) await ctx.MAIL_ARCHIVE.delete(inputKey);
    operation = await session
      .prepare("SELECT * FROM outbound_operations WHERE principal_id = ? AND idempotency_key = ?")
      .bind(principal.id, key)
      .first<Operation>();
  }
  if (!operation) {
    // The reservation trigger also covers a simultaneous schedule or an older Worker.
    await checkReservation(session, principal.id, key);
    fail("draft_conflict");
  }
  if (!(await sameRequest(operation, hash))) fail("idempotency_conflict");
  if (operation.operation_id !== operationId)
    return getSendStatus(ctx, principal, operation.operation_id);
  const archived = await ctx.MAIL_ARCHIVE.get(operation.input_key);
  if (
    !archived ||
    archived.size > 6 * 1024 * 1024 ||
    (await sha256Hex(await archived.text())) !== hash
  )
    fail("send_content_unavailable");
  const claimed = await session.batch(claimOperation(session, operationId));
  if (!claimed[0]?.meta.changes) return getSendStatus(ctx, principal, operationId);
  return deliverClaimed(ctx, session, principal, operationId, message, hash, receiptKey);
}

export function claimOperation(session: D1DatabaseSession, operationId: string) {
  return [
    session
      .prepare(
        "UPDATE outbound_operations SET state = 'submitting', updated_at = ? WHERE operation_id = ? AND state = 'prepared'",
      )
      .bind(Date.now(), operationId),
  ];
}

/** Called only by the claim winner before touching the provider. Preserve the
 * claim's lifecycle evidence, but the approved message remains unsent. */
export async function rejectExpiredClaim(
  session: D1DatabaseSession,
  operationId: string,
  now: number,
) {
  await session.batch([
    session
      .prepare(`UPDATE outbound_operations SET state='rejected',failure_code='schedule_expired',updated_at=?
      WHERE operation_id=? AND state='submitting' AND provider_message_id IS NULL`)
      .bind(now, operationId),
    session
      .prepare(`DELETE FROM outbound_recipients WHERE operation_id=? AND EXISTS (
      SELECT 1 FROM outbound_operations WHERE operation_id=? AND failure_code='schedule_expired')`)
      .bind(operationId, operationId),
    session
      .prepare(`UPDATE outbound_schedules SET state='needs_review',failure_code='too_late',updated_at=?
      WHERE operation_id=? AND state='dispatched' AND EXISTS (
        SELECT 1 FROM outbound_operations WHERE operation_id=? AND failure_code='schedule_expired')`)
      .bind(now, operationId, operationId),
  ]);
}

/** The only provider path, entered once after a successful D1 claim. */
export async function deliverClaimed(
  ctx: OutboundContext,
  session: D1DatabaseSession,
  principal: MailPrincipal,
  operationId: string,
  message: EmailMessageBuilder,
  hash: string,
  receiptKey: string,
) {
  // Beside the call, which does not wait for it: a Worker that stops from here on leaves a send
  // that only its receipt can settle.
  const settling = queueMailTask(ctx, { task: "settle_send", operationId }, SEND_SETTLE_MS);
  try {
    await handOver(ctx, session, operationId, message, hash, receiptKey);
  } finally {
    await settling;
  }
  return getSendStatus(ctx, principal, operationId);
}

async function handOver(
  ctx: OutboundContext,
  session: D1DatabaseSession,
  operationId: string,
  message: EmailMessageBuilder,
  hash: string,
  receiptKey: string,
): Promise<void> {
  let providerId: string;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("submission_timeout")), 15_000);
    });
    const result = await Promise.race([ctx.EMAIL.send(message), timeout]);
    if (typeof result.messageId !== "string" || !result.messageId || result.messageId.length > 1024)
      throw new Error("invalid_provider_result");
    providerId = result.messageId;
  } catch (error) {
    // Even a thrown provider error may follow successful remote acceptance.
    // Only documented payload/policy/limit rejections prove non-acceptance.
    const providerCode = error && typeof error === "object" && "code" in error ? error.code : null;
    const state =
      typeof providerCode === "string" && definiteRejections.has(providerCode)
        ? "rejected"
        : "unknown";
    await session.batch([
      session
        .prepare(
          "UPDATE outbound_operations SET state = ?, failure_code = ?, updated_at = ? WHERE operation_id = ? AND state = 'submitting'",
        )
        .bind(
          state,
          state === "rejected" ? "provider_rejected" : "submission_uncertain",
          Date.now(),
          operationId,
        ),
      ...(state === "rejected"
        ? [
            session
              .prepare(
                "UPDATE outbound_recipients SET state = 'rejected' WHERE operation_id = ? AND state = 'pending'",
              )
              .bind(operationId),
          ]
        : []),
    ]);
    return;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  // Independent evidence stores: failure in D1 must not prevent the R2 receipt,
  // and a failed receipt must not discard the provider ID saved in D1.
  const receiptJson = JSON.stringify({
    version: "outbound-v1",
    operation_id: operationId,
    input_hash: hash,
    provider_message_id: providerId,
    accepted_at: new Date().toISOString(),
  });
  const persisted = await Promise.allSettled([
    session
      .prepare(
        "UPDATE outbound_operations SET provider_message_id = ?, updated_at = ? WHERE operation_id = ? AND state = 'submitting'",
      )
      .bind(providerId, Date.now(), operationId)
      .run(),
    ctx.MAIL_ARCHIVE.put(receiptKey, receiptJson, {
      sha256: await sha256Hex(receiptJson),
      httpMetadata: { contentType: "application/json" },
    }),
  ]);
  try {
    if (persisted[1].status !== "fulfilled") throw new OutboundError("receipt_unavailable");
    await session
      .prepare(
        "UPDATE outbound_operations SET state = 'accepted', provider_message_id = ?, failure_code = NULL, updated_at = ? WHERE operation_id = ? AND state IN ('submitting','unknown')",
      )
      .bind(providerId, Date.now(), operationId)
      .run();
  } catch {
    await session
      .prepare(
        "UPDATE outbound_operations SET state = 'unknown', failure_code = 'receipt_unavailable', updated_at = ? WHERE operation_id = ? AND state = 'submitting'",
      )
      .bind(Date.now(), operationId)
      .run();
  }
  // Index the sent body now (ADR 0022), for at most a few seconds so a slow store cannot
  // hold the answer to a send that succeeded; what it leaves, the look at the send a minute later
  // indexes.
  let indexTimer: ReturnType<typeof setTimeout> | undefined;
  const indexed = await Promise.race([
    indexSentBody(ctx, operationId).catch(() => "deferred" as const),
    new Promise<"timeout">((resolve) => {
      indexTimer = setTimeout(() => resolve("timeout"), SEND_INDEX_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(indexTimer);
  if (indexed === "deferred" || indexed === "timeout")
    console.error(JSON.stringify({ event: "sent_body_search", status: indexed }));
}

/** Recover acceptance receipts without ever resubmitting a claimed operation. */
async function reconcileOutboundReceiptsImpl(ctx: OutboundContext, operationId?: string) {
  const session = db(ctx);
  const rows = await session
    .prepare(`SELECT * FROM outbound_operations WHERE state IN ('submitting','unknown')
    ${operationId === undefined ? "" : "AND operation_id = ?"}
    ORDER BY receipt_checked_at,created_at LIMIT 25`)
    .bind(...(operationId === undefined ? [] : [operationId]))
    .all<Operation>();
  for (const operation of rows.results) {
    // oxlint-disable-next-line no-await-in-loop -- Bounded recovery rotates each durable operation.
    const object = await ctx.MAIL_ARCHIVE.get(operation.receipt_key);
    let accepted: string | null = null;
    if (object && object.size <= 4096) {
      // oxlint-disable-next-line no-await-in-loop -- Only this operation's bounded private receipt is read.
      const json = await object.text().catch(() => "");
      const receipt = v.safeParse(acceptanceReceipt, json);
      if (
        receipt.success &&
        receipt.output.operation_id === operation.operation_id &&
        receipt.output.input_hash === operation.input_hash
      )
        accepted = receipt.output.provider_message_id;
    } else if (object) {
      // oxlint-disable-next-line no-await-in-loop -- Release malformed oversized receipt streams.
      await object.body.cancel();
    }
    // oxlint-disable-next-line no-await-in-loop -- Receipt check time and state transition commit atomically.
    await session.batch([
      session
        .prepare("UPDATE outbound_operations SET receipt_checked_at = ? WHERE operation_id = ?")
        .bind(Date.now(), operation.operation_id),
      ...(accepted
        ? [
            session
              .prepare(`UPDATE outbound_operations SET state = 'accepted', provider_message_id = ?, failure_code = NULL,updated_at = ?
        WHERE operation_id = ? AND state IN ('submitting','unknown') AND (provider_message_id IS NULL OR provider_message_id = ?)`)
              .bind(accepted, Date.now(), operation.operation_id, accepted),
          ]
        : []),
    ]);
  }
  return { checked: rows.results.length };
}

export const getSendStatus = withOutboundErrors(getSendStatusImpl);

export const sendMail = withOutboundErrors(sendMailImpl);

export const sendDraft = withOutboundErrors(sendDraftImpl);

export const forwardMail = withOutboundErrors(forwardMailImpl);

export const reconcileOutboundReceipts = withOutboundErrors(reconcileOutboundReceiptsImpl);
