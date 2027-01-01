/**
 * A scheduled reply can be sent only in the conversation the principal saw
 * at approval. Header claims can stop a send. They cannot grant access or
 * change the frozen message. Only mail observed and indexed by fumi counts.
 */
import { CONVERSATION_LIMITS, discoverConversation } from "../mail/mail-conversation.ts";
import { HEADER_MESSAGE_ID } from "../mail/mail-rows.ts";
import { CURRENT_EXTRACTION_SQL, SENT_ID, SENT_STATES_SQL } from "../shared/mail-record.ts";
import { messageIds, replyLinkIds, REPLY_LINK_VERSION } from "../mail/mail-reply-links.ts";
import type { NormalizedMail, OutboundContext } from "./outbound-input.ts";
import { sentInput } from "./outbound-sent.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { OutboundError } from "./outbound-error.ts";
import type { MailPrincipal } from "../shared/principal.ts";

interface Mail {
  raw_key: string;
  manifest_key: string;
  raw_sha256: string;
  message_id: string | null;
  in_reply_to: unknown;
  refs: unknown;
}
interface Sent {
  operation_id: string;
  input_hash: string;
  input_key: string;
  provider_message_id: string | null;
  reply_parent_message_id: string | null;
}

function unavailable(): never {
  throw new OutboundError("reply_context_unavailable");
}

export async function scheduledReply(
  ctx: OutboundContext,
  principal: MailPrincipal,
  input: NormalizedMail,
) {
  const parent = input.reply_message_id;
  if (!parent) return { hash: null, sql: "1", bindings: [] };
  const id = input.headers["In-Reply-To"];
  if (!principal.scopes.includes("mail:read") || !id || messageIds(id)[0] !== id) unavailable();
  const db = ctx.MAIL_CATALOG.withSession("first-primary");
  const sent = SENT_ID.test(parent);
  const gmail = sent
    ? null
    : await db
        .prepare(
          "SELECT account_namespace AS namespace,thread_id AS thread FROM gmail_messages WHERE raw_key=?",
        )
        .bind(parent)
        .first<{ namespace: string; thread: string }>();
  const found = { rawKeys: new Set<string>(), sends: new Map<string, { at: string }>() };
  const { known, truncated } = await discoverConversation(
    ctx,
    principal,
    [id, ...messageIds(input.headers["References"])],
    found,
    gmail,
  );
  if (truncated || found.rawKeys.size + found.sends.size > CONVERSATION_LIMITS.members)
    unavailable();
  const rawKeys = JSON.stringify([...found.rawKeys]);
  const operations = JSON.stringify([...found.sends.keys()]);
  const [mailRows, sendRows] = await db.batch([
    db
      .prepare(`SELECT e.raw_key,e.manifest_key,e.raw_sha256,${HEADER_MESSAGE_ID} AS message_id,
      CASE WHEN json_valid(e.metadata_json) THEN json_extract(e.metadata_json,'$.inReplyTo') END AS in_reply_to,
      CASE WHEN json_valid(e.metadata_json) THEN json_extract(e.metadata_json,'$.references') END AS refs
      FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      JOIN mail_reply_link_sources r ON r.raw_key=e.raw_key AND r.manifest_key=e.manifest_key
      WHERE e.raw_key IN (SELECT value FROM json_each(?)) AND e.extractor_version='mime-v1'
        AND r.version=? AND ${CURRENT_EXTRACTION_SQL} ORDER BY e.raw_key`)
      .bind(rawKeys, REPLY_LINK_VERSION),
    db
      .prepare(`SELECT operation_id,input_key,input_hash,provider_message_id,reply_parent_message_id
      FROM outbound_operations WHERE operation_id IN (SELECT value FROM json_each(?))
        AND principal_id=? AND state='accepted' ORDER BY operation_id`)
      .bind(operations, principal.id),
  ]);
  const mails = (mailRows?.results ?? []) as Mail[];
  const sends = (sendRows?.results ?? []) as Sent[];
  if (mails.length !== found.rawKeys.size || sends.length !== found.sends.size) unavailable();
  for (const mail of mails) {
    if (!mail.message_id || messageIds(mail.message_id)[0] !== mail.message_id) unavailable();
    // The reply-link projection and the composed References header both have
    // limits. A walk over a shortened chain cannot certify a complete thread.
    const links = new Set(
      replyLinkIds({
        messageId: mail.message_id,
        inReplyTo: mail.in_reply_to,
        references: mail.refs,
      }),
    );
    for (const name of [...messageIds(mail.in_reply_to), ...messageIds(mail.refs)]) {
      if (name !== mail.message_id && (!links.has(name) || !known.has(name))) unavailable();
    }
    known.add(mail.message_id);
  }
  for (const send of sends) {
    if (
      !send.provider_message_id ||
      messageIds(send.provider_message_id)[0] !== send.provider_message_id ||
      send.reply_parent_message_id === null
    )
      unavailable();
    known.add(send.provider_message_id);
  }
  if (sent) {
    const original = sends.find((row) => row.operation_id === parent.slice(5));
    if (!original || original.provider_message_id !== id) unavailable();
    await sentInput(ctx, original);
  } else if (!mails.some((row) => row.raw_key === parent && row.message_id === id)) unavailable();

  // Compare the same projection again inside the write transaction. In particular,
  // two cron runs or two scheduled replies cannot both pass a stale conversation
  // read: the first submission's parent is indexed in its claim batch.
  const ids = JSON.stringify([...known].sort());
  const hash = await sha256Hex(JSON.stringify({ ids, mails, sends, gmail }));
  const sql = `
    NOT EXISTS (
      SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (
        SELECT 1 FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
        JOIN mail_reply_link_sources r ON r.raw_key=e.raw_key AND r.manifest_key=e.manifest_key
        WHERE e.raw_key=json_extract(j.value,'$.raw_key') AND e.extractor_version='mime-v1'
          AND e.manifest_key=json_extract(j.value,'$.manifest_key')
          AND e.raw_sha256=json_extract(j.value,'$.raw_sha256') AND r.version=?
          AND ${CURRENT_EXTRACTION_SQL}
      )
    ) AND NOT EXISTS (
      SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (
        SELECT 1 FROM outbound_operations o WHERE o.operation_id=json_extract(j.value,'$.operation_id')
          AND o.principal_id=? AND o.state='accepted' AND o.input_hash=json_extract(j.value,'$.input_hash')
          AND o.provider_message_id=json_extract(j.value,'$.provider_message_id')
          AND o.reply_parent_message_id=json_extract(j.value,'$.reply_parent_message_id')
      )
    ) AND NOT EXISTS (
      SELECT 1 FROM mail_reply_links l JOIN mail_reply_link_sources r ON r.raw_key=l.raw_key
        JOIN mail_extractions e ON e.raw_key=l.raw_key AND e.manifest_key=r.manifest_key
        AND e.extractor_version='mime-v1'
        WHERE l.message_id IN (SELECT value FROM json_each(?))
          AND l.raw_key NOT IN (SELECT value FROM json_each(?))
    ) AND NOT EXISTS (
      SELECT 1 FROM mail_extractions WHERE extractor_version='mime-v1'
        AND ${HEADER_MESSAGE_ID} IN (SELECT value FROM json_each(?))
        AND raw_key NOT IN (SELECT value FROM json_each(?))
    ) AND NOT EXISTS (
      SELECT 1 FROM outbound_operations o WHERE o.reply_parent_message_id IS NOT NULL
        AND o.reply_parent_message_id IN (SELECT value FROM json_each(?))
        AND o.principal_id=? AND ${SENT_STATES_SQL} AND o.operation_id NOT IN (SELECT value FROM json_each(?))
    ) AND NOT EXISTS (
      SELECT 1 FROM outbound_operations o WHERE o.provider_message_id IN (SELECT value FROM json_each(?))
        AND +o.principal_id=? AND ${SENT_STATES_SQL} AND o.operation_id NOT IN (SELECT value FROM json_each(?))
    ) AND NOT EXISTS (
      SELECT 1 FROM gmail_messages WHERE account_namespace=? AND thread_id=?
        AND raw_key NOT IN (SELECT value FROM json_each(?))
    )`;
  return {
    hash,
    sql,
    bindings: [
      JSON.stringify(mails),
      REPLY_LINK_VERSION,
      JSON.stringify(sends),
      principal.id,
      ids,
      rawKeys,
      ids,
      rawKeys,
      ids,
      principal.id,
      operations,
      ids,
      principal.id,
      operations,
      gmail?.namespace ?? null,
      gmail?.thread ?? null,
      rawKeys,
    ],
  };
}
