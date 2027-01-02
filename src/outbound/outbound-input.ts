// What a caller may ask fumi to send: its shape, its limits and the checks that normalize it.
import * as v from "valibot";
import { parseReceipt } from "../catalog/receipt-schema.ts";
import { messageIds } from "../mail/mail-reply-links.ts";
import { OutboundError } from "./outbound-error.ts";
import { mailAddress } from "../shared/mail-address.ts";
import { CURRENT_EXTRACTION_SQL, SENT_ID } from "../shared/mail-record.ts";
import {
  hasScope,
  type MailPrincipal,
  type MailScope,
  type ScopePolicy,
} from "../shared/principal.ts";
import type { ScheduleAlarmEnvironment } from "./schedule-alarm.ts";
import type { MailTaskEnvironment } from "../shared/mail-tasks.ts";

export interface OutboundContext extends ScheduleAlarmEnvironment, MailTaskEnvironment {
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

const attachmentReferenceSchema = v.object({
  attachment_id: v.string(),
  sha256: v.string(),
  size: v.number(),
  filename: v.string(),
  content_type: v.string(),
  object_key: v.string(),
});
export type AttachmentReference = v.InferOutput<typeof attachmentReferenceSchema>;

const normalizedMailSchema = v.object({
  to: v.array(v.string()),
  cc: v.array(v.string()),
  bcc: v.array(v.string()),
  from_address: v.string(),
  subject: v.string(),
  payload: v.object({
    text: v.exactOptional(v.string()),
    html: v.exactOptional(v.string()),
    attachments: v.array(attachmentReferenceSchema),
  }),
  reply_message_id: v.exactOptional(v.string()),
  quote: v.exactOptional(v.boolean()),
  include_attachments: v.exactOptional(v.boolean()),
  reply_to: v.exactOptional(v.string()),
  headers: v.record(v.string(), v.string()),
});
export type NormalizedMail = v.InferOutput<typeof normalizedMailSchema>;

const sentEnvelopeSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    input: normalizedMailSchema,
    /** The mail it forwards, which stands beside the message. */
    forward_message_id: v.optional(v.nullable(v.string())),
  }),
);
/** An operation's archived input.json, or null when it is not one. */
export function readSentEnvelope(json: string) {
  const parsed = v.safeParse(sentEnvelopeSchema, json);
  return parsed.success ? parsed.output : null;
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

export const encoder = new TextEncoder();

export const digestPattern = /^[a-f0-9]{64}$/;

const idPattern = /^[a-zA-Z0-9_-]{1,160}$/;

export function fail(code: string): never {
  throw new OutboundError(code);
}

/** Previewing a mail, and staging an attachment for one, needs one of these. */
export const COMPOSE_SCOPES: ScopePolicy = { any: ["mail:draft", "mail:send"] };

export function scope(principal: MailPrincipal, required: MailScope) {
  if (!principal.id || !hasScope(principal, required)) fail("forbidden");
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid_input");
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, names: string[]) {
  if (Object.keys(value).some((key) => !names.includes(key))) fail("invalid_input");
}

export function text(value: unknown, max: number, header = false): string {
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

export function db(ctx: OutboundContext) {
  return ctx.MAIL_CATALOG.withSession("first-primary");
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
export const earlierReplyHeaders = new WeakMap<NormalizedMail, Record<string, string>>();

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

export async function normalize(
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
          "SELECT attachment_id, sha256, size, filename, content_type, object_key FROM outbound_attachments WHERE attachment_id = ?",
        )
        .bind(ref["attachment_id"])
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
export function withinMessageSize(input: NormalizedMail): NormalizedMail {
  if (encodedMessageEstimate(input) > OUTBOUND_LIMITS.encodedMessageBytes)
    fail("message_too_large");
  return input;
}

export function publicMail(input: NormalizedMail) {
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
