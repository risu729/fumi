// The tools that draft, send and schedule mail.
import { DOWNLOAD_PART_BASE } from "../extraction/conversion-part.ts";
import { linkIndex } from "../mail/mail-resources.ts";
import { resolveMailRawKey } from "../mail/mail-rows.ts";
import { createAttachmentUpload } from "../outbound/attachment-upload.ts";
import { bindArchivedAttachment, uploadAttachment } from "../outbound/outbound-attachments.ts";
import { createDraft, getDraft, listDrafts, updateDraft } from "../outbound/outbound-drafts.ts";
import { previewMail } from "../outbound/outbound-message.ts";
import {
  cancelScheduledSend,
  listScheduledSends,
  scheduleSend,
} from "../outbound/outbound-schedule.ts";
import {
  forwardMail,
  getSendStatus,
  sendDraft,
  sendMail,
} from "../outbound/outbound-submission.ts";
import { SENT_ID } from "../shared/mail-record.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import { type McpEnvironment, publicResult, type Tools } from "./mcp-tool.ts";

const INCOMPLETE_NOTE =
  "It can be saved without recipients (to: []) or a body (payload: {}) for the owner to complete; sending it then fails with invalid_recipients or invalid_body.";

const REPLY_NOTE =
  "For reply_message_id use a mail_ ID or, for a follow-up, an accepted sent_ ID with an RFC Message-ID. Replies require mail:read and explicit recipients. Use a permitted from_address for new mail, sent_ follow-ups and replies to imported or Gmail-forwarded mail. Other live replies can default to the trusted SMTP envelope recipient, never MIME To. Fumi quotes the parent Gmail-style below your text unless quote is false. Only include_attachments true adds the parent's attachments. An empty or unchanged subject gets Re: unless already prefixed.";

const SCHEDULE_NOTE =
  "Only with explicit approval of this message and time, set send_at to an RFC 3339 timestamp with Z or a numeric UTC offset, up to 30 days ahead. It goes at that time, never early. Approval survives logout. Over 15 minutes late, changed permissions or observed reply context require new review and a new key. Reuse the same key, input and time for retries. Omit send_at to submit now.";

/** Archive IDs resolve to raw keys. Sent IDs stay opaque until outbound looks them up. */
async function inputWithReply<T extends { reply_message_id?: string | undefined }>(
  env: McpEnvironment,
  p: MailPrincipal,
  input: T,
) {
  const id = input.reply_message_id;
  return id && !SENT_ID.test(id)
    ? { ...input, reply_message_id: await resolveMailRawKey(env, p, id) }
    : input;
}

export const outboundTools = {
  preview_email: {
    scopes: { any: ["mail:draft", "mail:send"] },
    description: `Validate a proposed message without submitting it. to/cc/bcc are arrays. payload has text and/or html plus uploaded attachment IDs and SHA-256. ${REPLY_NOTE} Returns the composed message as it would be sent.`,
    readOnly: true,
    async run(input, { env, p }) {
      return publicResult(env, await previewMail(env, p, await inputWithReply(env, p, input)));
    },
  },
  upload_attachment: {
    scopes: { any: ["mail:draft", "mail:send"] },
    description:
      "Stage one attachment of up to 10 MiB, sent as base64 in content_base64 (line breaks allowed). A message carries at most 16 MiB of attachments in total, and at most 32 attachments (the mail provider's limit). Returns attachment_id and SHA-256; include both in a draft/message payload. For a file on disk that a command can PUT, create_attachment_upload keeps its bytes out of the call. Does not send mail.",
    run(input, { env, p }) {
      return uploadAttachment(env, p, input);
    },
  },
  create_attachment_upload: {
    scopes: { any: ["mail:draft", "mail:send"] },
    description:
      'Stage a file you hold on disk without passing its bytes through the call: declare its filename, content_type, exact size in bytes and SHA-256 (sha256sum), then PUT exactly those bytes to upload.url with every upload.headers entry within 15 minutes, for example curl -sS --fail-with-body -T <path> -H "X-Fumi-Upload-Token: <token>" <upload.url>. A 200 response with status stored makes attachment_id and sha256 usable in a draft/message payload, like upload_attachment; until then they are refused. The token is single-use and writes only a file with the declared size and SHA-256. Up to 10 MiB per file, 16 MiB of attachments per message, 32 attachments, 16 pending uploads. Does not send mail.',
    run(input, { env, p, base }) {
      return createAttachmentUpload(env, p, base, input);
    },
  },
  copy_attachment: {
    scopes: { all: ["mail:read"], any: ["mail:draft", "mail:send"] },
    description:
      "Copy a selected archived attachment, or a file fumi downloaded from the mail's link, into immutable outgoing attachment storage. Supply exact parent message_id, the part_N attachment_id or link_N download_id, and the SHA-256 returned by read_email. The bytes are copied inside Fumi and never pass through the call. Returns an attachment_id/hash usable in drafts and sends. Does not send mail.",
    async run(a, { env, p }) {
      const link = linkIndex(a.attachment_id);
      return bindArchivedAttachment(
        env,
        p,
        await resolveMailRawKey(env, p, a.message_id),
        link === null ? Number(a.attachment_id.slice(5)) : DOWNLOAD_PART_BASE + link,
        a.sha256,
      );
    },
  },
  create_draft: {
    scopes: { all: ["mail:draft"] },
    description: `Save a draft with explicit recipients, a permitted sender, subject and text/html payload. ${REPLY_NOTE} The draft stores your own text, for every sign-in of this mailbox. ${INCOMPLETE_NOTE} preview_email shows the composed message. Returns saved input and revision for review. Does not send.`,
    async run(input, { env, p }) {
      return publicResult(env, await createDraft(env, p, await inputWithReply(env, p, input)));
    },
  },
  get_draft: {
    scopes: { all: ["mail:draft"] },
    description:
      "Read a saved draft of the shared mailbox, whoever wrote it, including current revision, who began it (created_by) and who changed it last (updated_by), and complete payload, for review before sending. A draft may still lack recipients or a body, which sending refuses. One with forward_message_id forwards that mail when it is sent.",
    readOnly: true,
    async run(input, { env, p }) {
      return publicResult(env, await getDraft(env, p, input.draft_id));
    },
  },
  list_drafts: {
    scopes: { all: ["mail:draft"] },
    description:
      "List the mailbox's saved drafts, whoever wrote them (created_by, updated_by), with bounded pagination. Read a selected draft using get_draft.",
    readOnly: true,
    async run(a, { env, p }) {
      const page = await listDrafts(env, p, {
        limit: a.max_results,
        ...(a.next_page_token ? { cursor: a.next_page_token } : {}),
      });
      return { drafts: page.drafts, next_page_token: page.next_cursor ?? null };
    },
  },
  update_draft: {
    scopes: { all: ["mail:draft"] },
    description: `Patch a saved draft using expected_revision for conflict protection. Omitted fields preserve the current value. A provided payload replaces the whole MIME payload, including attachment references. Arrays may be empty to clear cc/bcc. ${INCOMPLETE_NOTE} ${REPLY_NOTE} Editing stops any pending send of this revision: a scheduled one is cancelled, one the owner just sent by hand is held as needs_review. Returns the newly saved revision.`,
    async run({ draft_id, expected_revision, ...patch }, { env, p }) {
      const existing = await getDraft(env, p, draft_id);
      const resolved = await inputWithReply(env, p, patch);
      return publicResult(
        env,
        await updateDraft(env, p, draft_id, expected_revision, { ...existing.input, ...resolved }),
      );
    },
  },
  send_email: {
    scopes: { all: ["mail:send"] },
    description: `Submit the explicit message using a required stable idempotency_key. Use only after user authorization to send. ${REPLY_NOTE} Retries must reuse the identical input/key. accepted is provider acceptance, never proof of recipient delivery. Never retry unknown with a new key. ${SCHEDULE_NOTE}`,
    idempotent: true,
    openWorld: true,
    async run({ idempotency_key, send_at, ...mail }, { env, p }) {
      if (send_at !== undefined)
        return scheduleSend(env, p, idempotency_key, send_at, {
          mail,
          resolve: () => inputWithReply(env, p, mail),
        });
      return sendMail(env, p, await inputWithReply(env, p, mail), idempotency_key);
    },
  },
  send_draft: {
    scopes: { all: ["mail:draft", "mail:send"] },
    description:
      "Send the reviewed draft at expected_revision with a stable idempotency_key. Requires both draft and send scopes. A changed revision is rejected, and so is one already submitted or scheduled under another key (draft_conflict). Editing the draft cancels a scheduled send. accepted is not delivery proof. " +
      SCHEDULE_NOTE,
    idempotent: true,
    openWorld: true,
    run(a, { env, p }) {
      if (a.send_at !== undefined)
        return scheduleSend(env, p, a.idempotency_key, a.send_at, {
          draft: { id: a.draft_id, revision: a.expected_revision },
        });
      return sendDraft(env, p, a.draft_id, a.expected_revision, a.idempotency_key);
    },
  },
  forward_emails: {
    scopes: { all: ["mail:read", "mail:send"] },
    description:
      'Forward one selected inbound message Gmail-style. Recipients are never inferred. fumi appends a "---------- Forwarded message ---------" block (From, Date, Subject, To, Cc) and the original text below your optional note, turns an empty subject, or the original\'s own, into "Fwd: <original subject>" and attaches the original attachments unless include_attachments is false. message_id must come from read/search. Requires read and send scopes and a stable idempotency_key; user must authorize sending.',
    idempotent: true,
    openWorld: true,
    async run({ message_id, idempotency_key, ...mail }, { env, p }) {
      return forwardMail(
        env,
        p,
        await resolveMailRawKey(env, p, message_id),
        await inputWithReply(env, p, mail),
        idempotency_key,
      );
    },
  },
  get_send_status: {
    scopes: { all: ["mail:send"] },
    description:
      "Read the current schedule state or a submission and per-recipient delivery event evidence. accepted is provider acceptance. unknown preserves uncertainty and does not authorize another send. Without mail:read, the recipients of a send of another sign-in are left out (recipients_omitted).",
    readOnly: true,
    run(input, { env, p }) {
      return getSendStatus(env, p, input.operation_id);
    },
  },
  list_scheduled_sends: {
    scopes: { all: ["mail:send"] },
    description:
      "List the mailbox's scheduled and needs_review operations, whoever scheduled them, by ID and time, including draft revision when applicable. No message content. Follow next_page_token for more.",
    readOnly: true,
    run(a, { env, p }) {
      return listScheduledSends(env, p, {
        limit: a.max_results,
        ...(a.next_page_token ? { cursor: a.next_page_token } : {}),
      });
    },
  },
  cancel_scheduled_send: {
    scopes: { all: ["mail:send"] },
    description:
      "Cancel a scheduled operation by operation_id before it is claimed. Repeating a cancellation is safe. too_late_to_cancel means submission has started. Check get_send_status.",
    idempotent: true,
    run(input, { env, p }) {
      return cancelScheduledSend(env, p, input.operation_id);
    },
  },
} satisfies Tools;
