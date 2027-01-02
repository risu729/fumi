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
import { getSendStatus, sendDraft, sendMail } from "../outbound/outbound-submission.ts";
import type { DraftInput } from "../outbound/outbound-input.ts";
import { sentAttachments } from "../outbound/outbound-sent.ts";
import { SENT_ID } from "../shared/mail-record.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import { type McpEnvironment, publicResult, type Tools } from "./mcp-tool.ts";

/** What create_draft and send_email take; preview_email and update_draft name these two. */
const MESSAGE_NOTE = `The message: to, cc, bcc (arrays), from_address (one you may use, see get_profile), subject, reply_to, and payload with text, html and attachments (attachment_id and sha256 from upload_attachment, create_attachment_upload or copy_attachment). Name recipients explicitly; fumi never infers them.
- reply_message_id: a mail_ ID, or an accepted sent_ ID to follow up on. The mail is quoted below your text unless quote is false; its files are left out unless include_attachments is true. An empty or the same subject becomes "Re: ...". A reply to live mail is sent from the address it came to when you leave from_address out, except mail Gmail forwarded.
- forward_message_id: a mail_ ID, instead of reply_message_id. The mail's header block and text go below your note, which may be empty; its files go along unless include_attachments is false. An empty or the same subject becomes "Fwd: ...".
Both need mail:read.`;

const INCOMPLETE_NOTE =
  "A draft may still lack recipients (to: []) or a body (payload: {}) for the owner to fill in; sending it then fails.";

const SEND_NOTE =
  "Use only after the user authorized sending this message. idempotency_key names this send: a retry repeats the same key and input, and never sends twice. accepted means the provider took it, not that it arrived; unknown means it may have gone: look at get_send_status, never send it again with a new key. attachments lists the files it carries; null when they could not be read. send_at, only when the user approved that time too: an RFC 3339 time with Z or an offset, up to 30 days ahead; the message goes then or up to 15 minutes later, and is held as needs_review when it is later still, your permissions changed or its conversation has new mail. Without it, it goes now.";

/** Archive IDs resolve to raw keys. Sent IDs stay opaque until outbound looks them up; only
 * a reply takes one. */
async function withParents<
  T extends { reply_message_id?: string | undefined; forward_message_id?: string | undefined },
>(env: McpEnvironment, p: MailPrincipal, input: T) {
  const { reply_message_id: reply, forward_message_id: forward } = input;
  return {
    ...input,
    ...(reply !== undefined && !SENT_ID.test(reply)
      ? { reply_message_id: await resolveMailRawKey(env, p, reply) }
      : {}),
    ...(forward === undefined
      ? {}
      : { forward_message_id: await resolveMailRawKey(env, p, forward) }),
  };
}

/** A draft's input with the patch applied. It answers or forwards one mail, so naming the
 * other kind takes the first away, with its quote and its choice about the files. */
function patched<
  T extends { reply_message_id?: string | undefined; forward_message_id?: string | undefined },
>(draft: DraftInput, patch: T) {
  const kept = { ...draft };
  const turnsToForward =
    patch.forward_message_id !== undefined && draft.reply_message_id !== undefined;
  const turnsToReply =
    patch.reply_message_id !== undefined && draft.forward_message_id !== undefined;
  if (turnsToForward || turnsToReply) {
    delete kept.reply_message_id;
    delete kept.forward_message_id;
    delete kept.quote;
    delete kept.include_attachments;
  }
  return { ...kept, ...patch };
}

/** The result of a send with the files it carries, so that a missing one shows at once. */
async function withAttachments<T extends { operation_id: string }>(env: McpEnvironment, sent: T) {
  return { ...sent, attachments: await sentAttachments(env, sent.operation_id) };
}

export const outboundTools = {
  preview_email: {
    scopes: { any: ["mail:draft", "mail:send"] },
    description: `Check a message and see it as it would be sent, with the quote or forwarded mail and its attachments. It takes the message fields of send_email and create_draft. Nothing is sent or saved.`,
    readOnly: true,
    async run(input, { env, p }) {
      return publicResult(env, await previewMail(env, p, await withParents(env, p, input)));
    },
  },
  upload_attachment: {
    scopes: { any: ["mail:draft", "mail:send"] },
    description:
      "Stage one attachment of up to 10 MiB, given as base64. Returns the attachment_id and sha256 for a message's payload. A message carries at most 32 attachments and 16 MiB of them. For a file that a command can PUT, use create_attachment_upload. Sends nothing.",
    run(input, { env, p }) {
      return uploadAttachment(env, p, input);
    },
  },
  create_attachment_upload: {
    scopes: { any: ["mail:draft", "mail:send"] },
    description:
      'Stage a file on disk without its bytes in this call: give its filename, content_type, exact size and SHA-256 (sha256sum), then within 15 minutes PUT those bytes to upload.url with every upload.headers entry, for example curl -sS --fail-with-body -T <path> -H "X-Fumi-Upload-Token: <token>" <upload.url>. Once it answers 200 with status stored, attachment_id and sha256 work in a payload. Up to 10 MiB per file and 16 pending uploads. Sends nothing.',
    run(input, { env, p, base }) {
      return createAttachmentUpload(env, p, base, input);
    },
  },
  copy_attachment: {
    scopes: { all: ["mail:read"], any: ["mail:draft", "mail:send"] },
    description:
      "Stage a file of a stored mail for a message of yours, without its bytes in this call: message_id, attachment_id (part_N, or link_N of a download) and the sha256 that read_messages shows. Returns the attachment_id and sha256 for a payload. Sends nothing.",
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
    description: `Save a draft in the shared mailbox for review; it is not sent. Returns its draft_id, revision and input. ${INCOMPLETE_NOTE} ${MESSAGE_NOTE}`,
    async run(input, { env, p }) {
      return publicResult(env, await createDraft(env, p, await withParents(env, p, input)));
    },
  },
  get_draft: {
    scopes: { all: ["mail:draft"] },
    description:
      "Read a saved draft in full, whoever wrote it: the input, the revision to send or change, and who began and last changed it. Read it before you send it.",
    readOnly: true,
    async run(input, { env, p }) {
      return publicResult(env, await getDraft(env, p, input.draft_id));
    },
  },
  list_drafts: {
    scopes: { all: ["mail:draft"] },
    description:
      "List the mailbox's drafts, whoever wrote them: IDs, revisions, times and authors. Read one with get_draft. Follow next_page_token for more.",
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
    description: `Change a saved draft at expected_revision (draft_conflict when it changed since). It takes the message fields of create_draft; those left out stay; payload is replaced whole, with its attachments; [] clears cc or bcc; reply_message_id and forward_message_id replace each other. Returns the new revision. A scheduled send of the old revision is cancelled, and one the owner just sent by hand is held as needs_review. ${INCOMPLETE_NOTE}`,
    async run({ draft_id, expected_revision, ...patch }, { env, p }) {
      const existing = await getDraft(env, p, draft_id);
      const resolved = await withParents(env, p, patch);
      return publicResult(
        env,
        await updateDraft(env, p, draft_id, expected_revision, patched(existing.input, resolved)),
      );
    },
  },
  send_email: {
    scopes: { all: ["mail:send"] },
    description: `Send a new message, a reply or a forward. ${SEND_NOTE} ${MESSAGE_NOTE}`,
    idempotent: true,
    openWorld: true,
    async run({ idempotency_key, send_at, ...mail }, { env, p }) {
      return withAttachments(
        env,
        send_at === undefined
          ? await sendMail(env, p, await withParents(env, p, mail), idempotency_key)
          : await scheduleSend(env, p, idempotency_key, send_at, {
              mail,
              resolve: () => withParents(env, p, mail),
            }),
      );
    },
  },
  send_draft: {
    scopes: { all: ["mail:draft", "mail:send"] },
    description: `Send a draft exactly as reviewed, at expected_revision; draft_conflict when it changed since or was already sent or scheduled with another key. Changing the draft cancels a scheduled send. ${SEND_NOTE}`,
    idempotent: true,
    openWorld: true,
    async run(a, { env, p }) {
      return withAttachments(
        env,
        a.send_at === undefined
          ? await sendDraft(env, p, a.draft_id, a.expected_revision, a.idempotency_key)
          : await scheduleSend(env, p, a.idempotency_key, a.send_at, {
              draft: { id: a.draft_id, revision: a.expected_revision },
            }),
      );
    },
  },
  get_send_status: {
    scopes: { all: ["mail:send"] },
    description:
      "Show the state of a send, or of a scheduled one, and the delivery evidence per recipient (delivered, bounced and so on). accepted means the provider took it; unknown means it may have gone, which is no reason to send again. Without mail:read, the recipients of another sign-in's send are left out (recipients_omitted).",
    readOnly: true,
    run(input, { env, p }) {
      return getSendStatus(env, p, input.operation_id);
    },
  },
  list_scheduled_sends: {
    scopes: { all: ["mail:send"] },
    description:
      "List the sends that wait for their time or are held as needs_review, whoever scheduled them: ID, time and draft, without content. Follow next_page_token for more.",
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
      "Cancel a scheduled or held send by operation_id. Repeating it is safe. too_late_to_cancel means that it has started: see get_send_status.",
    idempotent: true,
    run(input, { env, p }) {
      return cancelScheduledSend(env, p, input.operation_id);
    },
  },
} satisfies Tools;
