import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONVERSATION_LIMITS,
  readMailConversation,
  readSentConversation,
} from "../src/mail/mail-conversation.ts";
import { buildMailReplyLinks, repairMailReplyLinks } from "../src/mail/mail-reply-links.ts";
import { dispatchMailTool } from "../src/mcp/mcp.ts";
import type { OutboundContext } from "../src/outbound/outbound-input.ts";
import { sendMail } from "../src/outbound/outbound-submission.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import type { ConversationResult } from "../src/web/web-context.ts";
import { webMail } from "../src/web/web-mail.ts";
import { readMessage } from "./read-message.ts";

// Synthetic mail and Message-IDs only.
const owner: MailPrincipal = {
  id: "user:synthetic",
  scopes: ["mail:read", "mail:send"],
  fromAddresses: ["owner@example.invalid"],
};
const other: MailPrincipal = { ...owner, id: "user:synthetic-other" };
const now = Date.parse("2026-12-11T07:00:00.000Z");

const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 0, minute)).toISOString();

/** A received mail with its headers; its reply links are parsed as the Workflow does. */
async function mail(
  id: string,
  minute: number,
  headers: { messageId?: string; inReplyTo?: string; references?: string },
  options: { kind?: "email_routing" | "gmail"; thread?: string; subject?: string } = {},
) {
  const kind = options.kind ?? "email_routing";
  const rawKey = `ingest/2026-12-10/${id}/raw.eml`;
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(
      `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES(?,?,?,?,?,?,'present','missing',?,0,0)`,
    ).bind(
      kind,
      kind === "gmail" ? "account-a" : "ingress-v1",
      id,
      rawKey,
      `${rawKey}.receipt`,
      at(minute),
      "a".repeat(64),
    ),
    env.MAIL_CATALOG.prepare(
      `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,manifest_key,updated_at)
       VALUES(?,'mime-v1',?,1,?,'complete',?,'[]',0,'synthetic/body-json',?,0)`,
    ).bind(
      rawKey,
      "a".repeat(64),
      id,
      JSON.stringify({
        subject: options.subject ?? `Subject ${id}`,
        from: { name: "", address: `${id}@example.invalid` },
        ...headers,
      }),
      `synthetic/manifest/${id}`,
    ),
    ...(kind === "gmail"
      ? [
          env.MAIL_CATALOG.prepare(
            "INSERT INTO gmail_messages (raw_key,account_namespace,message_id,thread_id,internal_date,label_ids_json,imported_at) VALUES (?,'account-a',?,?,?,'[]',?)",
          ).bind(
            rawKey,
            id,
            options.thread ?? `thread-${id}`,
            String(Date.parse(at(minute))),
            at(minute),
          ),
        ]
      : []),
  ]);
  await buildMailReplyLinks(env, rawKey);
  return `mail_${id}`;
}

/** A send through fumi with the Message-ID it went out with and the one it answers. */
async function sent(
  principal: MailPrincipal,
  key: string,
  minute: number,
  messageId: string,
  parent = "",
) {
  const ctx = {
    MAIL_CATALOG: env.MAIL_CATALOG,
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    EMAIL: { send: vi.fn(async () => ({ messageId })) },
  } as unknown as OutboundContext;
  const status = await sendMail(
    ctx,
    principal,
    {
      from_address: principal.fromAddresses[0]!,
      to: ["recipient@example.invalid"],
      subject: `Sent ${key}`,
      payload: { text: "Synthetic body" },
    },
    key,
  );
  const operation = String(status.operation_id);
  await env.MAIL_CATALOG.prepare(
    "UPDATE outbound_operations SET created_at=?,provider_message_id=?,reply_parent_message_id=? WHERE operation_id=?",
  )
    .bind(Date.parse(at(minute)), messageId, parent, operation)
    .run();
  return `sent_${operation}`;
}

const ids = (conversation: { members: { id: string }[] } | null) =>
  conversation?.members.map((member) => member.id);

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    [
      "mail_reply_links",
      "mail_reply_link_sources",
      "outbound_provider_events",
      "outbound_recipients",
      "outbound_operations",
      "gmail_messages",
      "mail_identity",
      "mail_extractions",
      "archive_sources",
    ].map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
  const objects = (await env.MAIL_ARCHIVE.list()).objects;
  if (objects.length) await env.MAIL_ARCHIVE.delete(objects.map((object) => object.key));
});

describe("conversation", () => {
  it("links earlier mail, replies, replies to replies and sends by Message-ID", async () => {
    const root = await mail("root", 0, { messageId: "<root@example.invalid>" });
    // A send answering the root, and a support desk's reply to that send, which names
    // two IDs in In-Reply-To.
    const send = await sent(owner, "send", 5, "<send@fumi.invalid>", "<root@example.invalid>");
    const desk = await mail("desk", 10, {
      messageId: "<desk@example.invalid>",
      inReplyTo: "<send@fumi.invalid> <ticket@desk.invalid>",
    });
    const reply = await mail("reply", 20, {
      messageId: "<reply@example.invalid>",
      inReplyTo: "<root@example.invalid>",
      references: "<root@example.invalid>",
    });
    const deeper = await mail("deeper", 30, {
      messageId: "<deeper@example.invalid>",
      inReplyTo: "<reply@example.invalid>",
      references: "<root@example.invalid> <reply@example.invalid>",
    });
    // Another sign-in's send belongs; mail with only the same subject does not.
    const theirs = await sent(
      other,
      "theirs",
      6,
      "<theirs@fumi.invalid>",
      "<root@example.invalid>",
    );
    await mail(
      "lookalike",
      40,
      { messageId: "<lookalike@example.invalid>" },
      { subject: "Subject root" },
    );
    await mail("unrelated", 41, {
      messageId: "<x@example.invalid>",
      inReplyTo: "<y@example.invalid>",
    });

    const expected = [root, send, theirs, desk, reply, deeper];
    // From any member, the same conversation.
    expect(ids(await readMailConversation(env, owner, root))).toEqual(expected);
    expect(ids(await readMailConversation(env, owner, deeper))).toEqual(expected);
    expect(ids(await readMailConversation(env, owner, desk))).toEqual(expected);
    expect(ids(await readSentConversation(env, owner, send.slice(5)))).toEqual(expected);
    expect((await readMailConversation(env, owner, root)).truncated).toBe(false);
    expect(ids(await readSentConversation(env, other, send.slice(5)))).toEqual(expected);
  });

  it("follows a chain of In-Reply-To alone from its newest mail, a few replies deep", async () => {
    const chain = [await mail("m0", 0, { messageId: "<m0@example.invalid>" })];
    for (let index = 1; index <= 5; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Each answers the one before.
      const next = await mail(`m${index}`, index, {
        messageId: `<m${index}@example.invalid>`,
        inReplyTo: `<m${index - 1}@example.invalid>`,
      });
      chain.push(next);
    }
    // From the newest, each parent found names its own parent.
    const newest = await readMailConversation(env, owner, chain[5]!);
    expect(ids(newest)).toEqual(chain.slice(1));
    expect(newest.truncated).toBe(true);
    // From the root, four rounds of replies, and the section says it may be cut.
    const fromRoot = await readMailConversation(env, owner, chain[0]!);
    expect(ids(fromRoot)).toEqual(chain.slice(0, 5));
    expect(fromRoot.truncated).toBe(true);
    // From the middle, the whole chain.
    expect(ids(await readMailConversation(env, owner, chain[2]!))).toEqual(chain);
  });

  it("uses a mail's links only while they were parsed from its current extraction", async () => {
    const root = await mail("root", 0, { messageId: "<root@example.invalid>" });
    const reply = await mail("reply", 10, {
      messageId: "<reply@example.invalid>",
      inReplyTo: "<root@example.invalid>",
    });
    expect(ids(await readMailConversation(env, owner, root))).toEqual([root, reply]);
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET manifest_key='synthetic/newer' WHERE instance_id='reply'",
    ).run();
    expect(ids(await readMailConversation(env, owner, root))).toEqual([root]);
    await buildMailReplyLinks(env, "ingest/2026-12-10/reply/raw.eml");
    expect(ids(await readMailConversation(env, owner, root))).toEqual([root, reply]);
  });

  it("passes over a mail whose stored metadata is not JSON, and its links", async () => {
    const root = await mail("root", 0, { messageId: "<root@example.invalid>" });
    await mail("broken", 1, { inReplyTo: "<root@example.invalid>" });
    const reply = await mail("reply", 2, { inReplyTo: "<root@example.invalid>" });
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET metadata_json='{not json' WHERE instance_id='broken'",
    ).run();
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare("DELETE FROM mail_reply_links"),
      env.MAIL_CATALOG.prepare("DELETE FROM mail_reply_link_sources"),
    ]);
    await repairMailReplyLinks(env);
    expect(ids(await readMailConversation(env, owner, root))).toEqual([root, reply]);
  });

  it("adds an imported mail's Gmail thread", async () => {
    const first = await mail(
      "first",
      0,
      { messageId: "<first@example.invalid>" },
      { kind: "gmail", thread: "t1" },
    );
    // Gmail threads it with the first one, though no header says so.
    const second = await mail(
      "second",
      10,
      { messageId: "<second@example.invalid>" },
      { kind: "gmail", thread: "t1" },
    );
    expect(ids(await readMailConversation(env, owner, second))).toEqual([first, second]);
  });

  it("keeps the mail nearest this one in time when more is linked than it shows", async () => {
    const root = await mail("root", 0, { messageId: "<root@example.invalid>" });
    const count = CONVERSATION_LIMITS.members + 10;
    const replies: string[] = [];
    for (let index = 0; index < count; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Mail arrives one after another.
      const reply = await mail(`reply-${String(index).padStart(3, "0")}`, index + 1, {
        messageId: `<reply-${index}@example.invalid>`,
        inReplyTo: "<root@example.invalid>",
      });
      replies.push(reply);
    }
    const last = replies.at(-1)!;
    const conversation = await readMailConversation(env, owner, last);
    expect(conversation.truncated).toBe(true);
    expect(conversation.members).toHaveLength(CONVERSATION_LIMITS.members);
    expect(ids(conversation)).toEqual(replies.slice(-CONVERSATION_LIMITS.members));
    // From the root, the replies right after it.
    expect(ids(await readMailConversation(env, owner, root))).toEqual([
      root,
      ...replies.slice(0, CONVERSATION_LIMITS.members - 1),
    ]);
  });

  it("finds each member by index", async () => {
    await mail("root", 0, { messageId: "<root@example.invalid>" });
    const plans: string[] = [];
    const spy = vi.spyOn(env.MAIL_CATALOG, "batch");
    await readMailConversation(env, owner, "mail_root");
    for (const call of spy.mock.calls)
      for (const statement of call[0] as D1PreparedStatement[]) {
        const sql = (statement as unknown as { statement: string }).statement;
        if (!sql) continue;
        // oxlint-disable-next-line no-await-in-loop -- One plan at a time.
        const { results } = await env.MAIL_CATALOG.prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...((statement as unknown as { params: unknown[] }).params ?? []))
          .all<{ detail: string }>();
        plans.push(...results.map((row) => row.detail));
      }
    spy.mockRestore();
    // Each lookup goes through the index of its key, never a scan of a table.
    for (const index of [
      "SEARCH l USING COVERING INDEX mail_reply_links_message_id (message_id=?)",
      "SEARCH mail_extractions USING INDEX mail_extractions_message_id (<expr>=?)",
      "SEARCH o USING INDEX outbound_operations_reply_parent (reply_parent_message_id=?)",
      "SEARCH o USING INDEX outbound_operations_provider (provider_message_id=?)",
    ])
      expect(plans).toContain(index);
    expect(plans.filter((detail) => /^SCAN (?!json_each)/.test(detail))).toEqual([]);
  });
});

describe("web conversation", () => {
  const web = (principal = owner) => webMail(env, principal, "Asia/Tokyo", () => now);
  const ready = (result: ConversationResult) => {
    if (result.status !== "ready") throw new Error(result.status);
    return result;
  };

  it("shows each member's sender or recipient, subject and which one is open", async () => {
    const root = await mail("root", 0, { messageId: "<root@example.invalid>" });
    const send = await sent(owner, "send", 5, "<send@fumi.invalid>", "<root@example.invalid>");
    const result = ready(await web().conversation(root));
    expect(result.truncated).toBe(false);
    expect(result.rows).toEqual([
      {
        id: root,
        at: at(0),
        from: "root@example.invalid",
        to: null,
        subject: "Subject root",
        preview: null,
        sent: false,
        imported: false,
        current: true,
      },
      {
        id: send,
        at: at(5),
        from: null,
        to: { address: "recipient@example.invalid", others: 0 },
        subject: "Sent send",
        // The send path indexes the body at once (ADR 0022).
        preview: "Synthetic body",
        sent: true,
        imported: false,
        current: false,
      },
    ]);
    expect(ready(await web().conversation(send)).rows.map((row) => row.current)).toEqual([
      false,
      true,
    ]);
  });

  it("says what it cannot find, and needs the scope that reads mail", async () => {
    expect(await web().conversation("mail_missing")).toEqual({ status: "not_found" });
    expect(await web().conversation("sent_missing")).toEqual({ status: "not_found" });
    expect(await web().conversation("../x")).toEqual({ status: "not_found" });
    expect(await web({ ...owner, scopes: ["mail:send"] }).conversation("mail_x")).toEqual({
      status: "not_allowed",
    });
  });
});

describe("conversation in read_messages", () => {
  const bindings = {
    MAIL_CATALOG: env.MAIL_CATALOG,
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    EMAIL: { send: vi.fn() },
  } as never;
  const read = (id: string, format: string) => readMessage(bindings, owner, id, format);
  const whole = async (id: string, format = "metadata") =>
    (await dispatchMailTool(
      "read_messages",
      { message_ids: [id], format, conversation: true },
      bindings,
      owner,
      "https://mail.example.invalid",
    )) as { messages: Record<string, unknown>[]; truncated: boolean };
  const idsOf = ({ messages }: { messages: Record<string, unknown>[] }) =>
    messages.map((message) => message["id"]);

  it("returns the other messages of the conversation beside a mail and a send", async () => {
    const root = await mail("root", 0, { messageId: "<root@example.invalid>" });
    const send = await sent(owner, "send", 5, "<send@fumi.invalid>", "<root@example.invalid>");
    const desk = await mail("desk", 10, {
      messageId: "<desk@example.invalid>",
      inReplyTo: "<send@fumi.invalid> <ticket@desk.invalid>",
    });
    expect((await read(desk, "metadata"))["conversation"]).toEqual({
      messages: [
        { id: root, at: at(0), from: "root@example.invalid", to: null, subject: "Subject root" },
        { id: send, at: at(5), from: null, to: "recipient@example.invalid", subject: "Sent send" },
      ],
      truncated: false,
    });
    expect((await read(send, "full"))["conversation"]).toEqual({
      messages: [
        expect.objectContaining({ id: root }),
        expect.objectContaining({ id: desk, from: "desk@example.invalid" }),
      ],
      truncated: false,
    });
    // The bodiless formats stay as they were.
    expect((await read(desk, "minimal"))["conversation"]).toBeUndefined();
  });

  it("reads the whole conversation, oldest first, with fumi's own sends", async () => {
    const root = await mail("root", 0, { messageId: "<root@example.invalid>" });
    const send = await sent(owner, "send", 5, "<send@fumi.invalid>", "<root@example.invalid>");
    const desk = await mail("desk", 10, {
      messageId: "<desk@example.invalid>",
      inReplyTo: "<send@fumi.invalid>",
    });
    for (const id of [root, send, desk]) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const answer = await whole(id);
      expect(idsOf(answer)).toEqual([root, send, desk]);
      expect(answer.truncated).toBe(false);
    }
    // Each is read in the format asked for.
    const { messages } = await whole(desk);
    expect(messages[0]).toMatchObject({ metadata: { subject: "Subject root" }, mail_state: null });
    expect(messages[0]).not.toHaveProperty("content");
    expect(messages[0]).not.toHaveProperty("conversation");
  });

  it("reads the 20 messages nearest to the one asked for", async () => {
    await mail("root", 0, { messageId: "<root@example.invalid>" });
    for (let n = 1; n <= 24; n += 1)
      // oxlint-disable-next-line no-await-in-loop -- Sequential synthetic fixtures.
      await mail(`reply-${n}`, n, {
        messageId: `<reply-${n}@example.invalid>`,
        inReplyTo: "<root@example.invalid>",
      });
    const last = await whole("mail_reply-24");
    expect(last.truncated).toBe(true);
    expect(idsOf(last)).toHaveLength(20);
    expect([idsOf(last)[0], idsOf(last)[19]]).toEqual(["mail_reply-5", "mail_reply-24"]);
    expect(idsOf(await whole("mail_root"))[19]).toBe("mail_reply-19");
  });

  it("takes one message, and says why when it cannot be read", async () => {
    await expect(
      dispatchMailTool(
        "read_messages",
        { message_ids: ["mail_a", "mail_b"], conversation: true },
        bindings,
        owner,
        "https://mail.example.invalid",
      ),
    ).rejects.toMatchObject({ code: "invalid_arguments", path: "conversation" });
    expect(await whole("mail_missing")).toEqual({
      messages: [{ id: "mail_missing", error: { code: "message_not_found" } }],
      truncated: false,
    });
  });

  it("reads the message even when its conversation cannot be read", async () => {
    const root = await mail("root", 0, { messageId: "<root@example.invalid>" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const batch = vi.spyOn(env.MAIL_CATALOG, "batch").mockRejectedValue(new Error("synthetic"));
    const result = await read(root, "metadata");
    batch.mockRestore();
    expect(result["id"]).toBe(root);
    expect(result["conversation"]).toBeNull();
    expect(logged.mock.calls).toEqual([
      [JSON.stringify({ event: "mcp_conversation_failed", error: "Error" })],
    ]);
    logged.mockRestore();
  });
});
