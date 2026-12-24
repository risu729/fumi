import type { MailPrincipal } from "./principal.ts";
import { eventStatement } from "./event-store.ts";
import { parseReceipt } from "./receipt-schema.ts";
import { mailAddress } from "./mail-address.ts";
import { CURRENT_EXTRACTION_SQL, SENT_ID } from "./mail-read.ts";
import { DOWNLOAD_PART_BASE } from "./conversion-part.ts";
import { messageIds } from "./mail-reply-links.ts";
import { indexSentBody } from "./sent-body-search.ts";

/** How long a send waits to index its body before answering (ADR 0022). */
const SEND_INDEX_TIMEOUT_MS = 5000;
import {
  ComposeError,
  composeForward,
  composeReply,
  controlFree,
  formatMailDate,
  forwardSubject,
  htmlToText,
  loadParent,
  replySubject,
  truncateBytes,
  type ParentMail,
} from "./outbound-compose.ts";

export interface OutboundContext {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
  EMAIL: SendEmail;
}

export interface MailInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  from_address?: string;
  subject: string;
  payload: {
    text?: string;
    html?: string;
    attachments?: { attachment_id: string; sha256: string }[];
  };
  reply_message_id?: string;
  /** Replies quote the parent Gmail-style unless this is false. */
  quote?: boolean;
  /** Attach the parent's attachments: off by default for replies, on for forwards. */
  include_attachments?: boolean;
  reply_to?: string;
}

/** What a draft keeps: its author's own input. It may still lack recipients or a body, and
 * with `forward_message_id` (a raw key) it forwards that mail when it is sent. */
export interface DraftInput extends MailInput {
  forward_message_id?: string;
}

export interface NormalizedMail {
  to: string[];
  cc: string[];
  bcc: string[];
  from_address: string;
  subject: string;
  payload: { text?: string; html?: string; attachments: AttachmentReference[] };
  reply_message_id?: string;
  quote?: boolean;
  include_attachments?: boolean;
  reply_to?: string;
  headers: Record<string, string>;
}

interface AttachmentReference {
  attachment_id: string;
  sha256: string;
  size: number;
  filename: string;
  content_type: string;
  object_key: string;
}

interface Operation {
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

interface AcceptanceReceipt {
  version?: string;
  operation_id?: string;
  input_hash?: string;
  provider_message_id?: string;
  accepted_at?: string;
}

export class OutboundError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "OutboundError";
    this.code = code;
  }
}

/** Provider/storage diagnostics never become tool errors or leak mail values. */
export function withOutboundErrors<Args extends unknown[], Result>(
  action: (...args: Args) => Promise<Result>,
) {
  return async (...args: Args): Promise<Result> => {
    try {
      return await action(...args);
    } catch (error) {
      if (error instanceof OutboundError) throw error;
      throw new OutboundError("storage_unavailable");
    }
  };
}

export const OUTBOUND_LIMITS = {
  recipients: 50,
  bodyBytes: 256 * 1024,
  /** Decoded bytes in one upload_attachment call, which carries them as base64 text. */
  inlineAttachmentBytes: 10 * 1024 * 1024,
  /** One staged attachment, uploaded or copied from the archive. */
  attachmentBytes: 10 * 1024 * 1024,
  /** Raw attachment bytes in one message: 16 MiB is about 21.9 MiB once encoded. */
  totalAttachmentBytes: 16 * 1024 * 1024,
  /** Estimated size of the encoded message, below the provider's 25 MiB limit. */
  encodedMessageBytes: 24 * 1024 * 1024,
  /**
   * Not a fumi limit: Cloudflare Email Sending rejects more than 32 attachments
   * with E_TOO_MANY_ATTACHMENTS, and this reports that before a send.
   */
  attachments: 32,
} as const;

const inlineBase64 = Math.ceil(OUTBOUND_LIMITS.inlineAttachmentBytes / 3) * 4;
/**
 * The cap on upload_attachment's argument: base64 for the inline limit, plus room
 * for CRLF line breaks every 76 characters and a final newline, as `base64` writes
 * them. The decoded size is checked separately.
 */
export const INLINE_ATTACHMENT_BASE64_CHARACTERS =
  inlineBase64 + Math.ceil(inlineBase64 / 76) * 2 + 2;

const encoder = new TextEncoder();
const digestPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[a-zA-Z0-9_-]{1,160}$/;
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

function fail(code: string): never {
  throw new OutboundError(code);
}

function scope(principal: MailPrincipal, required: string) {
  if (!principal.id || !principal.scopes.includes(required)) fail("forbidden");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid_input");
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, names: string[]) {
  if (Object.keys(value).some((key) => !names.includes(key))) fail("invalid_input");
}

function text(value: unknown, max: number, header = false): string {
  if (
    typeof value !== "string" ||
    encoder.encode(value).byteLength > max ||
    (header &&
      Array.from(value).some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ))
  )
    fail("invalid_input");
  return value;
}

function address(value: unknown): string {
  return mailAddress(text(value, 254, true)) ?? fail("invalid_address");
}

export function authorizedSender(principal: MailPrincipal, sender: unknown) {
  const from = address(sender);
  const fromDomain = from.slice(from.lastIndexOf("@") + 1);
  if (
    !principal.fromAddresses.some((allowed) => address(allowed) === from) &&
    !principal.fromDomains?.some((domain) => domain.toLowerCase() === fromDomain)
  )
    fail("sender_forbidden");
  return from;
}

export async function digest(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function db(ctx: OutboundContext) {
  return ctx.MAIL_CATALOG.withSession("first-primary");
}

function lifecycle(
  session: D1DatabaseSession,
  operation: string,
  principal: string,
  status: string,
) {
  return eventStatement(
    session,
    {
      id: `send:${operation}:${status}`,
      name: "email.send_status_changed",
      data: { operationId: operation, status },
      occurredAt: new Date().toISOString(),
      principalId: principal,
    },
    {
      sql: "EXISTS (SELECT 1 FROM outbound_operations WHERE operation_id = ? AND state = ?)",
      bindings: [operation, status],
    },
  );
}

/**
 * In-Reply-To and References for a reply, as RFC 5322 section 3.6.4 builds them:
 * the parent's References (or its In-Reply-To when that names a single message)
 * followed by its Message-ID. A chain over 21 IDs or 2048 bytes keeps the thread
 * root and the newest IDs that fit, as RFC 5537 section 3.4.4 does for News.
 */
export function replyHeaders(metadata: Record<string, unknown>) {
  const messageId = metadata["messageId"];
  if (
    typeof messageId !== "string" ||
    encoder.encode(messageId).byteLength > 998 ||
    messageIds(messageId)[0] !== messageId
  )
    fail("reply_headers_unavailable");
  const references = messageIds(metadata["references"]);
  const inReplyTo = messageIds(metadata["inReplyTo"]);
  let chain = [...(references.length ? references : inReplyTo.length === 1 ? inReplyTo : [])];
  if (chain.length > 20) chain = [...chain.slice(0, 1), ...chain.slice(-19)];
  const size = () => encoder.encode([...chain, messageId].join(" ")).byteLength;
  // Drop the oldest ID after the root, and the root last; the Message-ID always fits.
  while (chain.length && size() > 2048) chain.splice(chain.length > 1 ? 1 : 0, 1);
  return { "In-Reply-To": messageId, References: [...chain, messageId].join(" ") };
}

/**
 * Reply headers as releases before 2026-11-20 built them (the parent's newest 20
 * References and its Message-ID), when they differ from the current ones. They are
 * only hashed, so a same-key retry of a reply submitted then still matches.
 */
const earlierReplyHeaders = new WeakMap<NormalizedMail, Record<string, string>>();

function earlierHeaders(
  metadata: Record<string, unknown>,
  current: ReturnType<typeof replyHeaders>,
): Record<string, string> | undefined {
  const previous =
    typeof metadata["references"] === "string"
      ? (metadata["references"].match(/<[^\s<>]+@[^\s<>]+>/g) ?? [])
      : [];
  const references = [...previous.slice(-20), current["In-Reply-To"]].join(" ");
  return references === current.References || encoder.encode(references).byteLength > 2048
    ? undefined
    : { "In-Reply-To": current["In-Reply-To"], References: references };
}

async function normalize(
  ctx: OutboundContext,
  principal: MailPrincipal,
  input: unknown,
  options: { forward?: boolean; currentParent?: boolean; draft?: boolean } = {},
): Promise<NormalizedMail> {
  const item = record(input);
  exact(item, [
    "to",
    "cc",
    "bcc",
    "from_address",
    "subject",
    "payload",
    "reply_message_id",
    "quote",
    "include_attachments",
    "reply_to",
  ]);
  const quote = item["quote"];
  if (
    quote !== undefined &&
    (typeof quote !== "boolean" || item["reply_message_id"] === undefined || options.forward)
  )
    fail("invalid_input");
  const includeAttachments = item["include_attachments"];
  if (
    includeAttachments !== undefined &&
    (typeof includeAttachments !== "boolean" ||
      (item["reply_message_id"] === undefined && !options.forward))
  )
    fail("invalid_input");
  let reply: string | undefined;
  if (item["reply_message_id"] !== undefined) {
    scope(principal, "mail:read");
    reply = text(item["reply_message_id"], 512, true);
  }
  const followsSent = reply !== undefined && SENT_ID.test(reply);
  if (followsSent && options.forward) fail("invalid_input");
  let sender = item["from_address"];
  if (sender === undefined) {
    if (reply === undefined || followsSent) fail("from_address_required");
    // The default sender is part of the request hash like the reply headers below, so sends
    // accept any completed extraction here too; compose() requires a current one.
    const source = await db(ctx)
      .prepare(`SELECT s.receipt_snapshot FROM archive_sources s
      JOIN mail_extractions e ON e.raw_key = s.raw_key
      WHERE s.raw_key = ? AND s.receipt_state = 'valid' AND ${options.currentParent ? CURRENT_EXTRACTION_SQL : "e.status = 'complete'"}`)
      .bind(reply)
      .first<{ receipt_snapshot: string | null }>();
    const receipt = source?.receipt_snapshot
      ? parseReceipt(JSON.parse(source.receipt_snapshot))
      : null;
    // Gmail forwarding delivered a relay to fumi's forwarding address, not to the address
    // the mail was sent to, so it has no default sender either (#161).
    if (
      !receipt ||
      receipt.archive.status !== "stored" ||
      receipt.archive.key !== reply ||
      receipt.schemaVersion === 4
    )
      fail("reply_sender_unavailable");
    sender = receipt.envelope.to;
  }
  const from = authorizedSender(principal, sender);
  const seen = new Set<string>();
  function recipients(value: unknown): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > OUTBOUND_LIMITS.recipients)
      fail("invalid_recipients");
    return value.map((entry) => {
      const result = address(entry);
      const identity = result.toLowerCase();
      if (seen.has(identity)) fail("duplicate_recipient");
      seen.add(identity);
      return result;
    });
  }
  const to = recipients(item["to"]);
  const cc = recipients(item["cc"]);
  const bcc = recipients(item["bcc"]);
  if ((!to.length && !options.draft) || seen.size > OUTBOUND_LIMITS.recipients)
    fail("invalid_recipients");
  const payload = record(item["payload"]);
  exact(payload, ["text", "html", "attachments"]);
  const bodyText =
    payload["text"] === undefined ? undefined : text(payload["text"], OUTBOUND_LIMITS.bodyBytes);
  const html =
    payload["html"] === undefined ? undefined : text(payload["html"], OUTBOUND_LIMITS.bodyBytes);
  // A forward may carry no note of its own: the forwarded block is its body.
  if (
    (!(bodyText || html) && !options.forward && !options.draft) ||
    encoder.encode((bodyText ?? "") + (html ?? "")).byteLength > OUTBOUND_LIMITS.bodyBytes
  )
    fail("invalid_body");
  const references = payload["attachments"] ?? [];
  if (!Array.isArray(references) || references.length > OUTBOUND_LIMITS.attachments)
    fail("invalid_attachments");
  const attachments = await Promise.all(
    references.map(async (reference): Promise<AttachmentReference> => {
      const ref = record(reference);
      exact(ref, ["attachment_id", "sha256"]);
      if (
        typeof ref["attachment_id"] !== "string" ||
        !idPattern.test(ref["attachment_id"]) ||
        typeof ref["sha256"] !== "string" ||
        !digestPattern.test(ref["sha256"])
      )
        fail("invalid_attachment");
      const row = await db(ctx)
        .prepare(
          "SELECT attachment_id, sha256, size, filename, content_type, object_key FROM outbound_attachments WHERE attachment_id = ? AND principal_id = ?",
        )
        .bind(ref["attachment_id"], principal.id)
        .first<AttachmentReference>();
      if (!row || row.sha256 !== ref["sha256"]) fail("attachment_not_found");
      return row;
    }),
  );
  if (
    attachments.reduce((sum, entry) => sum + entry.size, 0) > OUTBOUND_LIMITS.totalAttachmentBytes
  )
    fail("attachment_limit");
  const headers: Record<string, string> = {};
  let earlier: Record<string, string> | undefined;
  // A sent ID identifies an immutable operation. Compose its headers after the
  // idempotency lookup so a retry never depends on re-reading its input.json.
  if (reply !== undefined && !followsSent) {
    // Sends read the parent's headers from any completed extraction, as they always have:
    // they are part of the request hash, which a same-key retry must reproduce after the
    // parent stops being current. compose() requires a current extraction for new work.
    const parent = await db(ctx)
      .prepare(
        `SELECT e.metadata_json FROM mail_extractions e
        ${options.currentParent ? "JOIN archive_sources s ON s.raw_key = e.raw_key" : ""}
        WHERE e.raw_key = ? AND ${options.currentParent ? CURRENT_EXTRACTION_SQL : "e.status = 'complete'"}`,
      )
      .bind(reply)
      .first<{ metadata_json: string }>();
    if (!parent) fail("reply_not_found");
    const metadata = record(JSON.parse(parent.metadata_json));
    const current = replyHeaders(metadata);
    Object.assign(headers, current);
    earlier = earlierHeaders(metadata, current);
  }
  const normalized: NormalizedMail = {
    to,
    cc,
    bcc,
    from_address: from,
    subject: text(item["subject"], 998, true),
    payload: {
      ...(bodyText === undefined ? {} : { text: bodyText }),
      ...(html === undefined ? {} : { html }),
      attachments,
    },
    ...(reply === undefined ? {} : { reply_message_id: reply }),
    ...(quote === undefined ? {} : { quote }),
    ...(includeAttachments === undefined ? {} : { include_attachments: includeAttachments }),
    ...(item["reply_to"] === undefined ? {} : { reply_to: address(item["reply_to"]) }),
    headers,
  };
  if (earlier) earlierReplyHeaders.set(normalized, earlier);
  return normalized;
}

/** MIME base64 with a CRLF after every 76 characters. */
function base64Lines(bytes: number): number {
  const characters = Math.ceil(bytes / 3) * 4;
  return characters + Math.ceil(characters / 76) * 2;
}

/**
 * An upper estimate of the message as the provider encodes it: attachments as
 * base64 lines, bodies as quoted-printable at worst (three bytes per byte plus
 * soft line breaks), header values at twice their bytes, and a fixed allowance
 * for MIME boundaries and the headers the provider adds.
 */
export function encodedMessageEstimate(input: NormalizedMail): number {
  const bodies = [input.payload.text, input.payload.html].reduce((sum, body) => {
    const bytes = body === undefined ? 0 : encoder.encode(body).byteLength;
    return sum + bytes * 3 + Math.ceil((bytes * 3) / 73) * 3;
  }, 0);
  const headerValues = [
    ...input.to,
    ...input.cc,
    ...input.bcc,
    input.from_address,
    input.subject,
    ...(input.reply_to === undefined ? [] : [input.reply_to]),
    ...Object.values(input.headers),
  ].reduce((sum, value) => sum + encoder.encode(value).byteLength * 2 + 16, 0);
  const attachments = input.payload.attachments.reduce(
    (sum, entry) =>
      sum +
      base64Lines(entry.size) +
      encoder.encode(entry.filename).byteLength * 6 +
      entry.content_type.length +
      512,
    0,
  );
  return bodies + headerValues + attachments + 16 * 1024;
}

/** Reject at preview what the provider would reject as too large at send. */
function withinMessageSize(input: NormalizedMail): NormalizedMail {
  if (encodedMessageEstimate(input) > OUTBOUND_LIMITS.encodedMessageBytes)
    fail("message_too_large");
  return input;
}

/** The same filename and type limits as upload_attachment, for archived parts. */
function archivedAttachmentName(original: {
  index: number;
  filename: string | null;
  mimeType: string;
}) {
  return {
    filename:
      truncateBytes(controlFree(original.filename ?? "", "_").replace(/[/\\]/g, "_"), 200) ||
      `attachment-${original.index}`,
    content_type:
      original.mimeType.length <= 100 &&
      /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(original.mimeType)
        ? original.mimeType
        : "application/octet-stream",
  };
}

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

/** A follow-up uses only the accepted send's RFC Message-ID and verified input. */
async function sentParent(
  ctx: OutboundContext,
  principal: MailPrincipal,
  id: string,
  quote: boolean,
) {
  const operation = await operationFor(ctx, principal, id.slice(5));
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
async function compose(
  ctx: OutboundContext,
  principal: MailPrincipal,
  input: NormalizedMail,
  forward?: string,
): Promise<NormalizedMail> {
  const parentKey = forward ?? input.reply_message_id;
  if (parentKey === undefined) return withinMessageSize(input);
  let headers = input.headers;
  let parent: ParentMail | null;
  try {
    if (forward === undefined && SENT_ID.test(parentKey)) {
      ({ headers, parent } = await sentParent(ctx, principal, parentKey, input.quote !== false));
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

function publicMail(input: NormalizedMail) {
  return {
    ...input,
    payload: {
      ...input.payload,
      attachments: input.payload["attachments"].map(
        ({ object_key: _key, ...attachment }) => attachment,
      ),
    },
  };
}

async function previewMailImpl(ctx: OutboundContext, principal: MailPrincipal, input: unknown) {
  if (!principal.scopes.includes("mail:draft") && !principal.scopes.includes("mail:send"))
    fail("forbidden");
  return {
    input: publicMail(
      await compose(
        ctx,
        principal,
        await normalize(ctx, principal, input, { currentParent: true }),
      ),
    ),
    policy: { allowed: true },
    submitted: false,
  };
}

/** Store immutable bytes as this principal's outgoing attachment. */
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
  const name = text(filename, 200, true);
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
  if (!principal.scopes.includes("mail:draft") && !principal.scopes.includes("mail:send"))
    fail("forbidden");
  const { filename, contentType } = attachmentName(input.filename, input.content_type);
  if (
    typeof input.content_base64 !== "string" ||
    input.content_base64.length > INLINE_ATTACHMENT_BASE64_CHARACTERS
  )
    fail("attachment_limit");
  const bytes = decodeBase64(input.content_base64);
  if (!bytes.length || bytes.length > OUTBOUND_LIMITS.inlineAttachmentBytes)
    fail("attachment_limit");
  return stageAttachment(ctx, principal, bytes, await digest(bytes), filename, contentType);
}

/** The same for bytes that the web client was given as a file (src/web-write.ts). */
async function uploadFileImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  file: { filename: string; contentType: string; bytes: Uint8Array },
) {
  scope(principal, "mail:draft");
  if (!file.bytes.length || file.bytes.length > OUTBOUND_LIMITS.attachmentBytes)
    fail("attachment_limit");
  const { filename, contentType } = attachmentName(file.filename, file.contentType);
  const sha256 = await digest(file.bytes);
  return stageAttachment(ctx, principal, file.bytes, sha256, filename, contentType);
}

/** Grant an immutable extracted original attachment to this principal. */
async function bindArchivedAttachmentImpl(
  ctx: OutboundContext,
  principal: MailPrincipal,
  rawKey: string,
  index: number,
  sha256: string,
) {
  scope(principal, "mail:read");
  if (!principal.scopes.includes("mail:draft") && !principal.scopes.includes("mail:send"))
    fail("forbidden");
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
  if ((await digest(bytes)) !== sha256) fail("attachment_unavailable");
  const { filename, content_type } = archivedAttachmentName(original);
  return stageAttachment(ctx, principal, bytes, sha256, filename, content_type);
}

/** The mail a draft forwards, and the rest of its input. */
async function forwarded(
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

async function loadDraft(ctx: OutboundContext, principal: MailPrincipal, draftId: string) {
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

export function pageLimit(limit = 20): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) fail("invalid_limit");
  return limit;
}

export async function pageState(
  ctx: OutboundContext,
  table: "outbound_drafts" | "outbound_operations" | "outbound_schedules",
  owner: string,
  cursor: string | undefined,
) {
  if (cursor === undefined) {
    const snapshot = await db(ctx)
      .prepare(`SELECT coalesce(max(rowid),0) FROM ${table} WHERE principal_id = ?`)
      .bind(owner)
      .first<number>("coalesce(max(rowid),0)");
    return { snapshot: snapshot ?? 0, after: 0 };
  }
  if (typeof cursor !== "string" || cursor.length > 512) fail("invalid_cursor");
  try {
    const parsed = JSON.parse(atob(cursor)) as { snapshot: number; after: number; table: string };
    if (
      parsed.table !== table ||
      !Number.isSafeInteger(parsed.snapshot) ||
      !Number.isSafeInteger(parsed.after) ||
      parsed.after < 0 ||
      parsed.snapshot < parsed.after
    )
      fail("invalid_cursor");
    return { snapshot: parsed.snapshot, after: parsed.after };
  } catch {
    return fail("invalid_cursor");
  }
}

export function pageCursor(snapshot: number, after: number, table: string) {
  return btoa(JSON.stringify({ snapshot, after, table }));
}

async function operationFor(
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
    session
      .prepare("SELECT * FROM outbound_operations WHERE operation_id = ? AND principal_id = ?")
      .bind(operationId, principal.id),
    session
      .prepare(
        "SELECT address, kind, state, event_timestamp FROM outbound_recipients WHERE operation_id = ? ORDER BY kind, address",
      )
      .bind(operationId),
    session
      .prepare(
        "SELECT operation_id,state,send_at,draft_id,draft_revision,failure_code,created_at,updated_at FROM outbound_schedules WHERE operation_id=? AND principal_id=? AND state<>'dispatched'",
      )
      .bind(operationId, principal.id),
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
  // A process can disappear at any point after claim. A surviving claim is
  // uncertainty, never permission for a second provider call.
  return {
    operation_id: operationId,
    state: operation.state === "submitting" ? "unknown" : operation.state,
    provider_message_id: operation.provider_message_id,
    failure_code: operation.failure_code,
    recipients: recipients.results as {
      address: string;
      kind: string;
      state: string;
      event_timestamp: number;
    }[],
    created_at: operation.created_at,
    updated_at: operation.updated_at,
  };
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

/** The files of a composed message, for a draft that sends them again. The ones it took from
 * another mail are not this principal's to name, so they are stored anew, checked. */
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
      if ((await digest(bytes)) !== file.sha256) fail("attachment_unavailable");
      const { sha256, filename, content_type: type } = file;
      // oxlint-disable-next-line no-await-in-loop -- See above.
      const stored = await stageAttachment(ctx, principal, bytes, sha256, filename, type);
      id = stored.attachment_id;
    }
    own.push({ attachment_id: id, sha256: file.sha256 });
  }
  return own;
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
  if ((await digest(json)) !== operation.input_hash) fail("send_content_unavailable");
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
  const draft = await loadDraft(ctx, principal, draftId);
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
      if ((await digest(new Uint8Array(content))) !== reference.sha256)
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
    ? " AND EXISTS (SELECT 1 FROM outbound_drafts WHERE draft_id = ? AND principal_id = ? AND revision = ?)"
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
        ...(draft ? [draft.id, principalId, draft.revision] : []),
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
    lifecycle(session, operationId, principalId, "prepared"),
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
    principal,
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
        digest(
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
    if ((await digest(json)) !== hash) fail("send_content_unavailable");
    input = (JSON.parse(json) as { input: NormalizedMail }).input;
  } else {
    await checkReservation(session, principal.id, key);
    // The archived input is the composed message, so the sent record matches what was submitted.
    input = await compose(ctx, principal, authored, forward);
    json = JSON.stringify({
      version: "outbound-v1",
      input,
      draft: draft ?? null,
      forward_message_id: forward ?? null,
    });
    hash = await digest(json);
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
    (await digest(await archived.text())) !== hash
  )
    fail("send_content_unavailable");
  const claimed = await session.batch(claimOperation(session, operationId, principal.id));
  if (!claimed[0]?.meta.changes) return getSendStatus(ctx, principal, operationId);
  return deliverClaimed(ctx, session, principal, operationId, message, hash, receiptKey);
}

export function claimOperation(
  session: D1DatabaseSession,
  operationId: string,
  principalId: string,
) {
  return [
    session
      .prepare(
        "UPDATE outbound_operations SET state = 'submitting', updated_at = ? WHERE operation_id = ? AND state = 'prepared'",
      )
      .bind(Date.now(), operationId),
    lifecycle(session, operationId, principalId, "submitting"),
  ];
}

/** Called only by the claim winner before touching the provider. Preserve the
 * claim's lifecycle evidence, but the approved message remains unsent. */
export async function rejectExpiredClaim(
  session: D1DatabaseSession,
  operationId: string,
  principalId: string,
  now: number,
) {
  await session.batch([
    session
      .prepare(`UPDATE outbound_operations SET state='rejected',failure_code='schedule_expired',updated_at=?
      WHERE operation_id=? AND principal_id=? AND state='submitting' AND provider_message_id IS NULL`)
      .bind(now, operationId, principalId),
    session
      .prepare(`DELETE FROM outbound_recipients WHERE operation_id=? AND EXISTS (
      SELECT 1 FROM outbound_operations WHERE operation_id=? AND failure_code='schedule_expired')`)
      .bind(operationId, operationId),
    lifecycle(session, operationId, principalId, "rejected"),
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
      lifecycle(session, operationId, principal.id, state),
    ]);
    return getSendStatus(ctx, principal, operationId);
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
      sha256: await digest(receiptJson),
      httpMetadata: { contentType: "application/json" },
    }),
  ]);
  try {
    if (persisted[1].status !== "fulfilled") throw new OutboundError("receipt_unavailable");
    await session.batch([
      session
        .prepare(
          "UPDATE outbound_operations SET state = 'accepted', provider_message_id = ?, failure_code = NULL, updated_at = ? WHERE operation_id = ? AND state IN ('submitting','unknown')",
        )
        .bind(providerId, Date.now(), operationId),
      lifecycle(session, operationId, principal.id, "accepted"),
    ]);
  } catch {
    await session.batch([
      session
        .prepare(
          "UPDATE outbound_operations SET state = 'unknown', failure_code = 'receipt_unavailable', updated_at = ? WHERE operation_id = ? AND state = 'submitting'",
        )
        .bind(Date.now(), operationId),
      lifecycle(session, operationId, principal.id, "unknown"),
    ]);
  }
  // Index the sent body now (ADR 0022), for at most a few seconds so a slow store cannot
  // hold the answer to a send that succeeded; what it leaves, the scheduled repair indexes.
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
  return getSendStatus(ctx, principal, operationId);
}

/** Recover acceptance receipts without ever resubmitting a claimed operation. */
async function reconcileOutboundReceiptsImpl(ctx: OutboundContext) {
  const session = db(ctx);
  const rows = await session
    .prepare(`SELECT * FROM outbound_operations WHERE state IN ('submitting','unknown')
    ORDER BY receipt_checked_at,created_at LIMIT 25`)
    .all<Operation>();
  for (const operation of rows.results) {
    // oxlint-disable-next-line no-await-in-loop -- Bounded recovery rotates each durable operation.
    const object = await ctx.MAIL_ARCHIVE.get(operation.receipt_key);
    let receipt: AcceptanceReceipt | null = null;
    if (object && object.size <= 4096) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Only this operation's bounded private receipt is read.
        receipt = JSON.parse(await object.text()) as AcceptanceReceipt;
      } catch {
        receipt = null;
      }
    } else if (object) {
      // oxlint-disable-next-line no-await-in-loop -- Release malformed oversized receipt streams.
      await object.body.cancel();
    }
    const valid =
      receipt &&
      receipt.version === "outbound-v1" &&
      receipt.operation_id === operation.operation_id &&
      receipt.input_hash === operation.input_hash &&
      typeof receipt.provider_message_id === "string" &&
      receipt.provider_message_id.length > 0 &&
      receipt.provider_message_id.length <= 1024 &&
      typeof receipt.accepted_at === "string" &&
      Number.isFinite(Date.parse(receipt.accepted_at));
    // oxlint-disable-next-line no-await-in-loop -- State transition and its event commit atomically.
    await session.batch([
      session
        .prepare("UPDATE outbound_operations SET receipt_checked_at = ? WHERE operation_id = ?")
        .bind(Date.now(), operation.operation_id),
      ...(valid
        ? [
            session
              .prepare(`UPDATE outbound_operations SET state = 'accepted', provider_message_id = ?, failure_code = NULL,updated_at = ?
        WHERE operation_id = ? AND state IN ('submitting','unknown') AND (provider_message_id IS NULL OR provider_message_id = ?)`)
              .bind(
                receipt?.provider_message_id ?? null,
                Date.now(),
                operation.operation_id,
                receipt?.provider_message_id ?? null,
              ),
            lifecycle(session, operation.operation_id, operation.principal_id, "accepted"),
          ]
        : []),
    ]);
  }
  return { checked: rows.results.length };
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
function replyParent(input: Partial<NormalizedMail> | undefined): string {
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
  if ((await digest(json)) !== hash) return null;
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

export const previewMail = withOutboundErrors(previewMailImpl);
export const uploadAttachment = withOutboundErrors(uploadAttachmentImpl);
export const uploadFile = withOutboundErrors(uploadFileImpl);
export const bindArchivedAttachment = withOutboundErrors(bindArchivedAttachmentImpl);
/** What a draft of this input would keep. */
export const draftedInput = withOutboundErrors(draftInput);
export const createDraft = withOutboundErrors(createDraftImpl);
/** A draft with an ID that the caller chose; undefined when there is one by it. */
export const createDraftAs = withOutboundErrors(createNamedDraft);
export const getDraft = withOutboundErrors(getDraftImpl);
export const updateDraft = withOutboundErrors(updateDraftImpl);
export const deleteDraft = withOutboundErrors(deleteDraftImpl);
export const listDrafts = withOutboundErrors(listDraftsImpl);
export const getSendStatus = withOutboundErrors(getSendStatusImpl);
export const getSentMail = withOutboundErrors(getSentMailImpl);
export const sentRecord = withOutboundErrors(sentRecordImpl);
export const ownFiles = withOutboundErrors(ownFilesImpl);
export const getSentText = withOutboundErrors(getSentTextImpl);
export const listSentMail = withOutboundErrors(listSentMailImpl);
export const sendMail = withOutboundErrors(sendMailImpl);
export const sendDraft = withOutboundErrors(sendDraftImpl);
export const forwardMail = withOutboundErrors(forwardMailImpl);
export const reconcileOutboundReceipts = withOutboundErrors(reconcileOutboundReceiptsImpl);
