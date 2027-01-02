import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchMailTool } from "../src/mcp/mcp.ts";
import type { McpEnvironment, ToolName } from "../src/mcp/mcp-tool.ts";
import { sha256Hex } from "../src/shared/sha256.ts";
import { sentAttachments } from "../src/outbound/outbound-sent.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { clearMail, insertMail } from "./synthetic-live-mail.ts";

// Forwards and the files of a send, as an MCP client sees them.
const mailer: MailPrincipal = {
  id: "user:synthetic-mailer",
  scopes: ["mail:read", "mail:draft", "mail:send"],
  fromAddresses: ["sender@example.invalid"],
};
const report = new TextEncoder().encode("synthetic report");
const files = [{ filename: "report.txt", size: report.byteLength }];
const message = {
  from_address: "sender@example.invalid",
  to: ["next@example.invalid"],
  subject: "",
  payload: { text: "FYI" },
};

function tools(principal = mailer) {
  const send = vi.fn(async (_message: EmailMessageBuilder) => ({
    messageId: crypto.randomUUID(),
  }));
  const context = {
    ...env,
    EMAIL: { send },
    OUTBOUND_SCHEDULER: { getByName: () => ({ arm: async () => undefined }) },
  } as unknown as McpEnvironment;
  const call = (name: ToolName, args: Record<string, unknown>) =>
    dispatchMailTool(name, args, context, principal, "https://fumi.example.invalid");
  return { call, send };
}
const sentFiles = (send: ReturnType<typeof tools>["send"], call = 0) =>
  (send.mock.calls[call]![0].attachments ?? []).map(({ filename }) => filename);

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await clearMail(env.MAIL_CATALOG);
  const sha256 = await sha256Hex(report);
  await env.MAIL_ARCHIVE.put("synthetic/report", report, { sha256 });
  await insertMail(env.MAIL_CATALOG, "parent", {
    metadata: {
      subject: "Synthetic parent",
      from: { address: "parent@example.invalid" },
      messageId: "<parent@example.invalid>",
    },
    attachments: [
      {
        index: 0,
        filename: "report.txt",
        mimeType: "text/plain",
        key: "synthetic/report",
        sha256,
        size: report.byteLength,
      },
    ],
  });
  // A reply and a forward check the body against the digest in its key.
  const body = JSON.stringify({ text: "Synthetic original", html: null });
  const bodyKey = `synthetic/body-json/${await sha256Hex(body)}`;
  await env.MAIL_ARCHIVE.put(bodyKey, body);
  await env.MAIL_CATALOG.prepare("UPDATE mail_extractions SET body_json_key=?").bind(bodyKey).run();
});
afterEach(() => vi.restoreAllMocks());

describe("forwards over MCP", () => {
  const forward = { ...message, forward_message_id: "mail_parent" };

  it("previews and sends a forward with the files of the mail, and lists them", async () => {
    const { call, send } = tools();
    const preview = await call("preview_email", forward);
    expect(preview).toMatchObject({
      submitted: false,
      input: {
        subject: "Fwd: Synthetic parent",
        forward_message_id: "mail_parent",
        payload: {
          text: expect.stringContaining("Synthetic original"),
          attachments: [expect.objectContaining(files[0]!)],
        },
      },
    });
    expect(send).not.toHaveBeenCalled();
    const first = await call("send_email", { ...forward, idempotency_key: "forward" });
    expect(first).toMatchObject({ state: "accepted", attachments: files });
    expect(sentFiles(send)).toEqual(["report.txt"]);
    // The same key answers the same again, files included.
    expect(await call("send_email", { ...forward, idempotency_key: "forward" })).toEqual(first);
    expect(send).toHaveBeenCalledTimes(1);

    const bare = { ...forward, include_attachments: false, idempotency_key: "bare" };
    expect(await call("send_email", bare)).toMatchObject({ attachments: [] });
    expect(sentFiles(send, 1)).toEqual([]);
  });

  it("leaves the files of a mail out of a reply until asked, and says so", async () => {
    const { call, send } = tools();
    const reply = { ...message, reply_message_id: "mail_parent" };
    expect(await call("send_email", { ...reply, idempotency_key: "reply" })).toMatchObject({
      attachments: [],
    });
    expect(
      await call("send_email", { ...reply, include_attachments: true, idempotency_key: "files" }),
    ).toMatchObject({ attachments: files });
    expect(sentFiles(send, 1)).toEqual(["report.txt"]);
  });

  it("lists the files of a scheduled forward before its time", async () => {
    const { call, send } = tools();
    const send_at = new Date(Date.now() + 3_600_000).toISOString();
    expect(
      await call("send_email", { ...forward, idempotency_key: "later", send_at }),
    ).toMatchObject({ state: "scheduled", attachments: files });
    expect(send).not.toHaveBeenCalled();
  });

  it("needs mail:read, and one mail that it answers or forwards", async () => {
    const blind = tools({ ...mailer, scopes: ["mail:draft", "mail:send"] });
    const both = tools();
    const keyed = { ...forward, idempotency_key: "refused" };
    const send_at = new Date(Date.now() + 3_600_000).toISOString();
    await expect(blind.call("preview_email", forward)).rejects.toMatchObject({ code: "forbidden" });
    await expect(blind.call("create_draft", forward)).rejects.toMatchObject({ code: "forbidden" });
    await expect(blind.call("send_email", keyed)).rejects.toMatchObject({ code: "forbidden" });
    await expect(blind.call("send_email", { ...keyed, send_at })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      both.call("send_email", { ...keyed, reply_message_id: "mail_parent" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      both.call("send_email", { ...keyed, forward_message_id: "sent_synthetic" }),
    ).rejects.toMatchObject({ code: expect.any(String) });
    expect(blind.send).not.toHaveBeenCalled();
    expect(both.send).not.toHaveBeenCalled();
  });

  it("turns a draft from a reply into a forward and back", async () => {
    const { call, send } = tools();
    const made = await call("create_draft", {
      ...message,
      reply_message_id: "mail_parent",
      quote: false,
      include_attachments: false,
    });
    const change = (expected_revision: number, patch: Record<string, unknown>) =>
      call("update_draft", { draft_id: made["draft_id"], expected_revision, ...patch });
    const forwarded = await change(1, { forward_message_id: "mail_parent" });
    const { input } = forwarded as { input: Record<string, unknown> };
    expect(input).toMatchObject({ forward_message_id: "mail_parent", payload: { text: "FYI" } });
    // The choices of the reply do not take the files out of the forward.
    for (const field of ["reply_message_id", "quote", "include_attachments"])
      expect(input).not.toHaveProperty(field);
    // A later patch leaves what it is.
    expect(await change(2, { include_attachments: false })).toMatchObject({
      input: { forward_message_id: "mail_parent", include_attachments: false },
    });
    const reply = await change(3, { reply_message_id: "mail_parent" });
    expect(reply["input"]).toMatchObject({ reply_message_id: "mail_parent" });
    expect(reply["input"]).not.toHaveProperty("forward_message_id");
    await change(4, { forward_message_id: "mail_parent" });
    expect(
      await call("send_draft", {
        draft_id: made["draft_id"],
        expected_revision: 5,
        idempotency_key: "draft",
      }),
    ).toMatchObject({ state: "accepted", attachments: files });
    expect(send.mock.calls[0]![0]).toMatchObject({ subject: "Fwd: Synthetic parent" });
  });

  it("reports a send whose files it cannot list as sent", async () => {
    const { call } = tools();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const args = { ...message, subject: "Synthetic", idempotency_key: "unlisted" };
    const { operation_id } = await call("send_email", args);
    const row = await env.MAIL_CATALOG.prepare(
      "SELECT input_key FROM outbound_operations WHERE operation_id=?",
    )
      .bind(operation_id)
      .first<string>("input_key");
    await env.MAIL_ARCHIVE.delete(row!);
    expect(await call("send_email", args)).toMatchObject({
      operation_id,
      state: "accepted",
      attachments: null,
    });
    expect(String(log.mock.calls[0]?.[0])).toContain("sent_attachments_failed");
  });

  it("does not hold the answer to a send for a store that stalls", async () => {
    const { call } = tools();
    const sent = await call("send_email", {
      ...message,
      subject: "Synthetic",
      idempotency_key: "stalled",
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const get = vi.fn<() => Promise<never>>(() => new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const listed = sentAttachments(
        { ...env, MAIL_ARCHIVE: { get } } as never,
        String(sent["operation_id"]),
      );
      await vi.waitFor(() => expect(get).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5000);
      expect(await listed).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    expect(String(log.mock.calls[0]?.[0])).toContain("sent_attachments_failed");
  });
});
