/**
 * The mail of one conversation ([web client: conversation](../../docs/web-client.md#conversation)):
 * the earlier mail a mail names in In-Reply-To and References, the mail that names it or
 * them, and fumi's own sends among both, found by Message-ID only, never by
 * subject (owner, 2026-12-11 15:27 UTC). An imported Gmail mail adds its account's Gmail
 * thread.
 *
 * Header values are untrusted claims by the sender: membership never grants access or
 * proves who wrote a mail. Every lookup is by index and has its own limit, since one
 * notification's Message-ID can be named by hundreds of mails.
 */
import { readMailRows } from "./mail-list-rows.ts";
import { conversationAnchor, conversationMail } from "./mail-read.ts";
import { HEADER_MESSAGE_ID } from "./mail-rows.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import {
  type MailReadEnvironment,
  SENT_ID,
  SENT_STATES_SQL,
  SENT_TIME_SQL,
} from "../shared/mail-record.ts";
import { messageIds, replyLinkIds } from "../shared/message-ids.ts";
import type { MailPrincipal } from "../shared/principal.ts";

export const CONVERSATION_LIMITS = {
  /** Mails and sends shown, kept nearest the anchor in time.
   * Measured 2027-01-02: the largest group of replies has 35. */
  members: 50,
  /** The same when an MCP call reads the messages themselves.
   * Choice: each comes with its body (`MAIL_READ_LIMITS`), into a model's context. */
  read: 20,
  /** Rounds of replies to replies below the mails first found.
   * Choice: a reply names the mails above it, so one round mostly finds all. */
  levels: 3,
  /** Rows one lookup reads. From: twice `members`. */
  lookup: 100,
  /** Archived mails gathered before copies collapse; past it no more are looked for.
   * From: `members`, each with four copies. */
  mail: 200,
} as const;

export interface ConversationMember {
  /** `mail_<id>` or `sent_<operation id>`. */
  id: string;
  /** ISO time: received (mail) or created (send). */
  at: string | null;
}

export interface Conversation {
  /** Oldest first; the anchor among them. */
  members: ConversationMember[];
  /** More mail was linked than the members hold. */
  truncated: boolean;
}

interface Found {
  rawKeys: Set<string>;
  sends: Map<string, { at: string }>;
}

/** The IDs a mail names, as stored; parsed as its links are (src/shared/message-ids.ts). */
const NAMED_SQL = `CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.inReplyTo') END AS in_reply_to,
  CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.references') END AS refs`;

interface MailHit {
  raw_key: string;
  message_id: unknown;
  in_reply_to: unknown;
  refs: unknown;
}
interface SendHit {
  operation_id: string;
  provider_message_id: string | null;
  reply_parent_message_id: string | null;
  at: string;
}

/**
 * One round: the mails and the sends that answer one of `down`, and those
 * whose own Message-ID is one of `up`.
 */
async function lookup(env: MailReadEnvironment, down: string[], up: string[]) {
  // One more than a lookup keeps tells whether it held more.
  const limit = CONVERSATION_LIMITS.lookup + 1;
  const sends = (column: string, ids: string[]) =>
    env.MAIL_CATALOG.prepare(
      `SELECT o.operation_id,o.provider_message_id,o.reply_parent_message_id,${SENT_TIME_SQL} AS at
       FROM outbound_operations o
       WHERE o.${column} IN (SELECT value FROM json_each(?)) AND o.${column} IS NOT NULL AND ${SENT_STATES_SQL}
       LIMIT ?`,
    ).bind(JSON.stringify(ids), limit);
  const mail: D1PreparedStatement[] = [];
  const sent: D1PreparedStatement[] = [];
  if (down.length) {
    // A reply's links count only while they were parsed from its current extraction.
    mail.push(
      env.MAIL_CATALOG.prepare(
        `SELECT l.raw_key,${HEADER_MESSAGE_ID} AS message_id,${NAMED_SQL} FROM mail_reply_links l
         JOIN mail_reply_link_sources r ON r.raw_key=l.raw_key
         JOIN mail_extractions e ON e.raw_key=l.raw_key AND e.extractor_version='mime-v1'
           AND e.manifest_key=r.manifest_key
         WHERE l.message_id IN (SELECT value FROM json_each(?)) LIMIT ?`,
      ).bind(JSON.stringify(down), limit),
    );
    // The partial index by parent holds only projected rows; the IS NOT NULL term lets
    // SQLite use it.
    sent.push(sends("reply_parent_message_id", down));
  }
  if (up.length) {
    mail.push(
      env.MAIL_CATALOG.prepare(
        `SELECT raw_key,${HEADER_MESSAGE_ID} AS message_id,${NAMED_SQL} FROM mail_extractions
         WHERE extractor_version='mime-v1' AND ${HEADER_MESSAGE_ID} IN (SELECT value FROM json_each(?))
         LIMIT ?`,
      ).bind(JSON.stringify(up), limit),
    );
    sent.push(sends("provider_message_id", up));
  }
  const results = await env.MAIL_CATALOG.batch([...mail, ...sent]);
  return {
    mail: results.slice(0, mail.length).flatMap((result) => result.results as MailHit[]),
    sends: results.slice(mail.length).flatMap((result) => result.results as SendHit[]),
    full: results.some((result) => result.results.length >= limit),
  };
}

/**
 * Walks the conversation from the Message-IDs first known: the anchor's own and those it
 * names, each looked up as a mail's or a send's own ID and as the ID replies name. Each
 * later round looks for what answers the members found the round before, and for the
 * mail a send found answered (its In-Reply-To): a reply to a send names
 * the send, and the send names the mail it answered.
 */
async function walk(env: MailReadEnvironment, start: string[], found: Found) {
  const known = new Set<string>();
  let down = [...new Set(start)];
  let up = down;
  let truncated = false;
  for (
    let level = 0;
    level <= CONVERSATION_LIMITS.levels && (down.length || up.length);
    level += 1
  ) {
    for (const id of [...down, ...up]) known.add(id);
    // oxlint-disable-next-line no-await-in-loop -- Each round looks for answers to the one before.
    const round = await lookup(env, down, up);
    truncated ||= round.full;
    const nextDown = new Set<string>();
    const nextUp = new Set<string>();
    const learn = (value: unknown, into: Set<string>) => {
      const id = messageIds(value)[0];
      if (id !== undefined && !known.has(id)) into.add(id);
    };
    for (const hit of round.mail) {
      if (found.rawKeys.has(hit.raw_key)) continue;
      if (found.rawKeys.size >= CONVERSATION_LIMITS.mail) {
        truncated = true;
        break;
      }
      found.rawKeys.add(hit.raw_key);
      learn(hit.message_id, nextDown);
      // What it names is earlier mail of the conversation: a mail found as the parent of
      // another names its own parent in turn, also without References.
      for (const id of replyLinkIds({ inReplyTo: hit.in_reply_to, references: hit.refs }))
        if (!known.has(id)) nextUp.add(id);
    }
    for (const hit of round.sends) {
      if (found.sends.has(hit.operation_id)) continue;
      found.sends.set(hit.operation_id, { at: hit.at });
      learn(hit.provider_message_id, nextDown);
      learn(hit.reply_parent_message_id, nextUp);
    }
    // A parent found is also a Message-ID replies may name.
    for (const id of nextUp) nextDown.add(id);
    down = [...nextDown];
    up = [...nextUp];
  }
  if (down.length || up.length) truncated = true;
  return { truncated, known };
}

/** The members nearest the anchor in time, at most `limit`, oldest first. */
function nearest(all: ConversationMember[], anchor: string, limit: number) {
  const sorted = all.toSorted(
    (a, b) => (a.at ?? "").localeCompare(b.at ?? "") || a.id.localeCompare(b.id),
  );
  if (sorted.length <= limit) return sorted;
  let from = Math.max(0, sorted.findIndex((member) => member.id === anchor) - limit / 2);
  from = Math.min(from, sorted.length - limit);
  return sorted.slice(from, from + limit);
}

/** The same indexed walk before copy collapse. Scheduled replies need to detect a
 * newly observed original even when it would collapse under an existing member. */
export async function discoverConversation(
  env: MailReadEnvironment,
  start: string[],
  found: Found,
  gmail: { namespace: string; thread: string } | null,
) {
  const result = await walk(env, start, found);
  let truncated = result.truncated;
  if (gmail) {
    // Gmail's own thread of the account the mail was imported from (docs/agent-mail.md, "Conversation").
    const { results } = await env.MAIL_CATALOG.prepare(
      "SELECT raw_key FROM gmail_messages WHERE account_namespace=? AND thread_id=? LIMIT ?",
    )
      .bind(gmail.namespace, gmail.thread, CONVERSATION_LIMITS.lookup + 1)
      .all<{ raw_key: string }>();
    truncated ||= results.length > CONVERSATION_LIMITS.lookup;
    for (const row of results.slice(0, CONVERSATION_LIMITS.lookup)) {
      if (found.rawKeys.size >= CONVERSATION_LIMITS.mail && !found.rawKeys.has(row.raw_key)) {
        truncated = true;
        break;
      }
      found.rawKeys.add(row.raw_key);
    }
  }
  return { truncated, known: result.known };
}

async function gather(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  anchor: { id: string; rawKey: string | null },
  start: string[],
  found: Found,
  gmail: { namespace: string; thread: string } | null,
  limit: number,
): Promise<Conversation> {
  const { truncated } = await discoverConversation(env, start, found, gmail);
  const mail = found.rawKeys.size
    ? await conversationMail(
        env,
        principal,
        [...found.rawKeys],
        anchor.rawKey ?? "",
        CONVERSATION_LIMITS.mail,
      )
    : [];
  const all: ConversationMember[] = [
    ...mail.map((row) => ({ id: row.id, at: row.receivedAt })),
    ...[...found.sends].map(([operation, send]) => ({ id: `sent_${operation}`, at: send.at })),
  ];
  // The anchor's own copy group stands for it under the anchor's own ID.
  const shown = nearest(all, anchor.id, limit);
  return { members: shown, truncated: truncated || shown.length < all.length };
}

/** The conversation of a received or imported mail, by its `mail_<id>`. */
export async function readMailConversation(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  limit: number = CONVERSATION_LIMITS.members,
): Promise<Conversation> {
  const anchor = await conversationAnchor(env, principal, id);
  const own = messageIds(anchor.headers.messageId)[0];
  const found: Found = { rawKeys: new Set([anchor.rawKey]), sends: new Map() };
  return gather(
    env,
    principal,
    { id, rawKey: anchor.rawKey },
    [...(own === undefined ? [] : [own]), ...replyLinkIds(anchor.headers)],
    found,
    anchor.gmail,
    limit,
  );
}

/**
 * The conversation of a send: what answers it, and the mail it answered
 * (its In-Reply-To, projected into `reply_parent_message_id`).
 */
export async function readSentConversation(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  operation: string,
  limit: number = CONVERSATION_LIMITS.members,
): Promise<Conversation | null> {
  const row = await env.MAIL_CATALOG.prepare(
    `SELECT o.operation_id,o.provider_message_id,o.reply_parent_message_id,${SENT_TIME_SQL} AS at
     FROM outbound_operations o WHERE o.operation_id=? AND ${SENT_STATES_SQL}`,
  )
    .bind(operation)
    .first<{
      operation_id: string;
      provider_message_id: string | null;
      reply_parent_message_id: string | null;
      at: string;
    }>();
  if (!row) return null;
  const found: Found = {
    rawKeys: new Set(),
    sends: new Map([[operation, { at: row.at }]]),
  };
  const start = [row.provider_message_id, row.reply_parent_message_id].flatMap((value) =>
    messageIds(value).slice(0, 1),
  );
  return gather(
    env,
    principal,
    { id: `sent_${operation}`, rawKey: null },
    start,
    found,
    null,
    limit,
  );
}

/** Subject and first To address (in address order) of sends, by operation ID. */
export async function sentSummaries(env: MailReadEnvironment, operations: string[]) {
  const summaries = new Map<
    string,
    { subject: string | null; to: { address: string; others: number } | null }
  >();
  if (!operations.length) return summaries;
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT o.operation_id,o.subject,
       (SELECT MIN(r.address) FROM outbound_recipients r WHERE r.operation_id=o.operation_id AND r.kind='to') AS first_to,
       (SELECT COUNT(*) FROM outbound_recipients r WHERE r.operation_id=o.operation_id AND r.kind='to') AS to_count
     FROM outbound_operations o WHERE o.operation_id IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(operations))
    .all<{
      operation_id: string;
      subject: string | null;
      first_to: string | null;
      to_count: number;
    }>();
  for (const row of results)
    summaries.set(row.operation_id, {
      subject: row.subject,
      to: row.first_to === null ? null : { address: row.first_to, others: row.to_count - 1 },
    });
  return summaries;
}

/** One other message of a conversation in an MCP read. */
interface ConversationMessage {
  id: string;
  at: string | null;
  /** A mail's sender address. */
  from: string | null;
  /** A send's first To address in address order. */
  to: string | null;
  subject: string | null;
}
const text = (value: unknown) => (typeof value === "string" ? value : null);
const address = (value: unknown) =>
  value !== null && typeof value === "object"
    ? text((value as { address?: unknown }).address)
    : null;

/** The conversation of a `mail_` or `sent_` message; null for a send that is no sent mail. */
export const conversationOf = (
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  limit?: number,
) =>
  SENT_ID.test(id)
    ? readSentConversation(env, principal, id.slice(5), limit)
    : readMailConversation(env, principal, id, limit);

/**
 * The conversation of a `mail_` or `sent_` message as the MCP reads return it beside the
 * message (docs/agent-mail.md, "Conversation"): the other members, oldest first, with
 * who sent them (mail) or the first To address (sends) and the subject,
 * all untrusted header values. Null when the message has none to read.
 */
export async function conversationSummary(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
) {
  let found: Conversation | null;
  try {
    found = await conversationOf(env, principal, id);
  } catch (error) {
    if (error instanceof MailReadError && error.code === "message_not_found") return null;
    throw error;
  }
  if (!found) return null;
  const others = found.members.filter((member) => member.id !== id);
  const mailIds = others.flatMap((member) => (SENT_ID.test(member.id) ? [] : [member.id]));
  const operations = others.flatMap((member) =>
    SENT_ID.test(member.id) ? [member.id.slice(5)] : [],
  );
  const [mail, sends] = await Promise.all([
    readMailRows(env, principal, mailIds),
    sentSummaries(env, operations),
  ]);
  // A member the summary reads no row for (gone, or two sources share its ID) is left out.
  let dropped = false;
  const messages = others.flatMap((member): ConversationMessage[] => {
    const send = SENT_ID.test(member.id) ? sends.get(member.id.slice(5)) : undefined;
    if (send)
      return [
        {
          id: member.id,
          at: member.at,
          from: null,
          to: send.to?.address ?? null,
          subject: send.subject,
        },
      ];
    const row = mail.get(member.id);
    if (!row) {
      dropped = true;
      return [];
    }
    const metadata: Record<string, unknown> = row.metadata ?? {};
    return [
      {
        id: member.id,
        at: member.at,
        from: address(metadata["from"]),
        to: null,
        subject: text(metadata["subject"]),
      },
    ];
  });
  return { messages, truncated: found.truncated || dropped };
}
