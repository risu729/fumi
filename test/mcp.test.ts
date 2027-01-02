import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import * as v from "valibot";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_MCP_REQUEST_BYTES, dispatchMailTool, handleMcp } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import { digest } from "../src/extraction/attachment-conversion-io.ts";
import { handleHttp } from "../src/http/http.ts";
import { dispatchScheduledSends } from "../src/outbound/outbound-schedule.ts";
import { createDraft } from "../src/outbound/outbound-drafts.ts";
import { bridge, toolOutputSchemas, toolSchemas } from "../src/mcp/mcp-schemas.ts";
import { mailTools } from "../src/mcp/tools-mail.ts";
import { outboundTools } from "../src/mcp/tools-outbound.ts";
import { routingTools } from "../src/mcp/tools-routing.ts";
import { readMessage } from "./read-message.ts";
import { insertSms } from "./synthetic-live-mail.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";

const reader: MailPrincipal = { id: "synthetic-reader", scopes: ["mail:read"], fromAddresses: [] };
const mailer: MailPrincipal = {
  id: "synthetic-mailer",
  scopes: ["mail:read", "mail:draft", "mail:send"],
  fromAddresses: ["sender@example.invalid"],
};
const context = () => ({
  ...env,
  // No alarm of the Worker's own bindings goes off behind a test.
  OUTBOUND_SCHEDULER: {
    getByName: () => ({ arm: async () => undefined }),
  } as unknown as DurableObjectNamespace,
  EMAIL: {
    send: vi.fn(async () => ({ messageId: "synthetic-provider-id" })),
  } as unknown as SendEmail,
});
/** What a 2026-07-28 request carries instead of an `initialize` handshake. */
const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "synthetic", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
async function clientFor(principal = reader, contextOverride?: McpEnvironment) {
  const contextValue = contextOverride ?? context();
  const requests: Request[] = [];
  const client = new Client(
    { name: "synthetic-agent", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL("https://fumi.example.invalid/mcp"), {
    fetch: async (url, init) => {
      const request = new Request(url, init);
      requests.push(request.clone());
      return handleMcp(request, contextValue, principal);
    },
  });
  await client.connect(transport);
  return { client, requests };
}
beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
it("defines every tool in one file only", () => {
  // A second definition would silently replace the first, its scopes included.
  const names = [mailTools, outboundTools, routingTools].flatMap(Object.keys);
  expect(names.toSorted()).toEqual(Object.keys(toolSchemas).toSorted());
});
describe("official MCP HTTP transport", () => {
  it("negotiates the SDK protocol and executes a tool through its real client", async () => {
    const { client, requests } = await clientFor();
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain("read_messages");
      expect(tools.tools.map((t) => t.name)).not.toContain("send_email");
      expect(tools.tools.map((t) => t.name)).not.toContain("list_scheduled_sends");
      expect(tools.tools.map((t) => t.name)).not.toContain("cancel_scheduled_send");
      expect(tools.tools.find((t) => t.name === "search_messages")?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
      // A download id names one of the 64 candidates; part_64 is never read as link_64.
      const copy = (attachment_id: string) =>
        v.safeParse(toolSchemas.copy_attachment, {
          message_id: "mail_x",
          attachment_id,
          sha256: "a".repeat(64),
        }).success;
      expect([copy("part_0"), copy("part_99"), copy("link_63"), copy("link_64")]).toEqual([
        true,
        true,
        true,
        false,
      ]);
      expect(tools.tools.find((t) => t.name === "get_mail_health")?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      const health = await client.callTool({ name: "get_mail_health", arguments: {} });
      expect(health.isError).not.toBe(true);
      expect(health.structuredContent).toMatchObject({ archive_completeness: "unknown" });
      expect(
        tools.tools.find((t) => t.name === "read_messages")?.inputSchema["additionalProperties"],
      ).toBe(false);
      const response = await client.callTool({ name: "get_profile", arguments: {} });
      expect(response.structuredContent).toMatchObject({
        principal_id: reader.id,
        scopes: ["mail:read"],
      });
      expect(requests.some((r) => r.headers.has("MCP-Protocol-Version"))).toBe(true);
    } finally {
      await client.close();
    }
  });
  it("refuses MCP versions before 2026-07-28", async () => {
    const post = (body: object, headers: Record<string, string> = {}) =>
      handleMcp(
        new Request("https://fumi.example.invalid/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...headers,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
        }),
        context(),
        reader,
      );
    const call = { method: "tools/call", params: { name: "get_profile", arguments: {} } };
    const responses = await Promise.all([
      post({
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "synthetic", version: "1" },
        },
      }),
      post(call, { "mcp-protocol-version": "2025-11-25" }),
      post(call, { "mcp-protocol-version": "2025-06-18" }),
      // Without a version header or `_meta`, a request counts as an older one.
      post(call),
    ]);
    expect(responses.map((response) => response.status)).toEqual([400, 400, 400, 400]);
    for (const body of await Promise.all(responses.map((response) => response.json())))
      expect(body).toMatchObject({
        error: { code: -32022, data: { supported: ["2026-07-28"] } },
      });
  });
  it("lists a failed forward's message ID and reason code through get_mail_health", async () => {
    const id = "00000000-0000-4000-8000-0000000f0138";
    const key = `ingest/2026-11-21/${id}/raw.eml`;
    const receipt = {
      schemaVersion: 3,
      ingestId: id,
      receivedAt: "2026-11-21T00:00:00.000Z",
      envelope: { from: "other@example.invalid", to: "captured@example.invalid" },
      reportedRawSize: 1,
      archive: { status: "stored", key, size: 1, sha256: "a".repeat(64) },
      forward: { status: "failed", code: "rejected_permanent", smtpStatus: "5.7.1" },
    };
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,receipt_snapshot,forward_status,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES ('email_routing','ingress-v1',?,?,?,'2026-11-21T00:00:00.000Z',?,'failed','present','valid',?,0,0)`,
    )
      .bind(id, key, `${key}.receipt`, JSON.stringify(receipt), "a".repeat(64))
      .run();
    const { client } = await clientFor();
    try {
      const health = await client.callTool({ name: "get_mail_health", arguments: {} });
      expect(health.isError).not.toBe(true);
      expect(health.structuredContent).toMatchObject({
        sections: {
          forward_failures: {
            status: "observed",
            failed_forwards: expect.arrayContaining([
              {
                id: `mail_${id}`,
                received_at: "2026-11-21T00:00:00.000Z",
                code: "rejected_permanent",
                smtp_status: "5.7.1",
                recovery: "unknown",
                recovered_by: null,
              },
            ]),
          },
        },
      });
      expect(JSON.stringify(health.structuredContent)).not.toContain("example.invalid");
    } finally {
      await client.close();
      await env.MAIL_CATALOG.prepare("DELETE FROM archive_sources WHERE external_id=?")
        .bind(id)
        .run();
    }
  });
  it("searches SMS by state and reports only known input paths", async () => {
    const p = { ...reader, scopes: ["mail:read", "mail:state"] };
    const { client } = await clientFor(p);
    try {
      await client.listTools();
      const search = (args: Record<string, unknown>) =>
        client.callTool({ name: "search_messages", arguments: args });
      const pages = await Promise.all([
        search({}),
        search({ query: "channel:sms is:new" }),
        search({ query: "channel:sms is:kept" }),
      ]);
      for (const page of pages) {
        expect(page.isError).not.toBe(true);
        expect(page.structuredContent).toMatchObject({ messages: expect.any(Array) });
      }
      const bad = await search({ format: "private-value" });
      expect(bad).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "invalid_arguments", path: "format" } },
      });
      const extra = await search({ "private-key": "private-value" });
      expect(extra.structuredContent).toEqual({ error: { code: "invalid_arguments" } });
      const change = await client.callTool({
        name: "set_mail_state",
        arguments: {
          ids: ["mail_synthetic"],
          actor: "test",
          state: "private-value",
        },
      });
      expect(change).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "invalid_arguments", path: "state" } },
      });
      expect(JSON.stringify([bad, extra, change])).not.toContain("private-");
    } finally {
      await client.close();
    }
  });
  it("keeps missing tools and hidden tools indistinguishable even in a stale listing", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { client } = await clientFor();
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).not.toContain("set_mail_state");
      const call = (name: string, args: Record<string, unknown> = {}) =>
        client.callTool({ name, arguments: args });
      const rejected = {
        code: -32602,
        data: { code: "tool_unavailable", diagnostic_id: expect.any(String) },
      };
      await expect(call("set_mail_state")).rejects.toMatchObject(rejected);
      await expect(call("explain_routing", { message_id: "mail_x" })).rejects.toMatchObject(
        rejected,
      );
      await expect(call("set_mail_state", { note: "private-text" })).rejects.toMatchObject(
        rejected,
      );
      await expect(call("private-name")).rejects.toMatchObject(rejected);
      expect((await client.callTool({ name: "search_messages", arguments: {} })).isError).not.toBe(
        true,
      );
      const response = await handleMcp(
        new Request("https://fumi.example.invalid/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": "tools/call",
            "mcp-name": "set_mail_state",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "private-id",
            method: "tools/call",
            params: { name: "set_mail_state", arguments: {}, _meta: requestMeta },
          }),
        }),
        context(),
        reader,
      );
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain("tool_unavailable");
      expect(body).toContain("tools/list");
      expect(body).not.toContain("set_mail_state");
      expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
      expect(
        log.mock.calls.filter(([line]) => String(line).includes("tool_unavailable")),
      ).toHaveLength(5);
    } finally {
      log.mockRestore();
      await client.close();
    }
  });
  it("logs an SDK rejection before dispatch without reflecting its header or body", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const response = await handleMcp(
        new Request("https://fumi.example.invalid/mcp", {
          method: "POST",
          headers: { "content-type": "private-type", "mcp-name": "private-name" },
          body: "private-body",
        }),
        context(),
        reader,
      );
      expect(response.status).toBe(415);
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "mcp_transport_error" }));
      expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
    } finally {
      log.mockRestore();
    }
  });
  it("distinguishes an unavailable search from a state batch that may have committed", async () => {
    const p = { ...reader, scopes: ["mail:read", "mail:state"] };
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const broken = vi.fn(() => {
      throw new Error("private-query");
    });
    const lookup = await clientFor(p, {
      ...context(),
      MAIL_CATALOG: { prepare: broken } as unknown as D1Database,
    });
    const write = await clientFor(p);
    const [first, second] = await insertSms(env.MAIL_CATALOG, [
      { at: "2030-01-01T00:00:00.000Z" },
      { at: "2030-01-02T00:00:00.000Z" },
    ]);
    await env.MAIL_CATALOG.prepare(`CREATE TRIGGER fail_second BEFORE INSERT ON mail_states
      WHEN NEW.received_at='2030-01-02T00:00:00.000Z'
      BEGIN SELECT RAISE(ABORT,'private-write'); END`).run();
    try {
      const search = await lookup.client.callTool({ name: "search_messages", arguments: {} });
      expect(search).toMatchObject({
        isError: true,
        structuredContent: {
          error: { code: "search_unavailable", diagnostic_id: expect.any(String) },
        },
      });
      expect(broken).toHaveBeenCalledTimes(1);
      const before = write.requests.length;
      const change = await write.client.callTool({
        name: "set_mail_state",
        arguments: {
          ids: [first!.id, second!.id],
          actor: "test",
          state: "kept",
          note: "private-note",
        },
      });
      expect(change).toMatchObject({
        isError: true,
        structuredContent: {
          error: { code: "state_change_unknown", diagnostic_id: expect.any(String) },
        },
      });
      expect(write.requests.length - before).toBe(1);
      const rows = await env.MAIL_CATALOG.prepare(
        "SELECT raw_key FROM mail_state_changes WHERE raw_key IN (?,?)",
      )
        .bind(first!.rawKey, second!.rawKey)
        .all();
      expect(rows.results).toEqual([{ raw_key: first!.rawKey }]);
      for (const result of [search, change]) {
        const { error } = v.parse(
          v.strictObject({
            error: v.strictObject({
              code: v.string(),
              diagnostic_id: v.pipe(v.string(), v.uuid()),
            }),
          }),
          result.structuredContent,
        );
        expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "mcp_call_failed", ...error }));
      }
      const trace = JSON.stringify([log.mock.calls, search, change]);
      expect(trace).not.toContain("private-");
      expect(trace).not.toContain(first!.id);
      expect(trace).not.toContain(second!.id);
    } finally {
      log.mockRestore();
      await env.MAIL_CATALOG.exec("DROP TRIGGER fail_second");
      await lookup.client.close();
      await write.client.close();
    }
  });
  it("rejects unknown arguments and unsupported queries with closed errors", async () => {
    const { client } = await clientFor();
    try {
      const malformed = await client.callTool({
        name: "read_messages",
        arguments: { message_ids: ["do-not-echo-secret"], url: "https://do-not-fetch.invalid" },
      });
      expect(malformed.isError).toBe(true);
      expect(JSON.stringify(malformed)).not.toContain("do-not-echo-secret");
      const query = await client.callTool({
        name: "search_messages",
        arguments: { query: "newer_than:7d" },
      });
      expect(query).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "unsupported_query" } },
      });
    } finally {
      await client.close();
    }
  });
  it("rejects more metadata filters than D1 can bind with query_too_long", async () => {
    const { client } = await clientFor();
    try {
      // 50 filters bind 100 values, past D1's limit of 100 bound parameters.
      const tooMany = await client.callTool({
        name: "search_messages",
        arguments: { query: Array.from({ length: 50 }, () => "subject:Ä").join(" ") },
      });
      expect(tooMany).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "query_too_long" } },
      });
    } finally {
      await client.close();
    }
  });
  it("does not authorize a hidden write through direct dispatch", async () => {
    await expect(
      dispatchMailTool("send_email", {}, context(), reader, "https://fumi.example.invalid"),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
  it("creates reviews and revision-patches drafts over the SDK without sending", async () => {
    const ctx = context();
    const { client } = await clientFor(mailer, ctx);
    try {
      const saved = await client.callTool({
        name: "create_draft",
        arguments: {
          from_address: mailer.fromAddresses[0],
          to: ["recipient@example.invalid"],
          subject: "Synthetic",
          payload: { text: "Synthetic content" },
        },
      });
      expect(saved.isError).not.toBe(true);
      const draft = saved.structuredContent as { draft_id: string; revision: number };
      expect(draft.revision).toBe(1);
      const updated = await client.callTool({
        name: "update_draft",
        arguments: { draft_id: draft.draft_id, expected_revision: 1, subject: "Updated" },
      });
      expect(updated.structuredContent).toMatchObject({
        revision: 2,
        input: { subject: "Updated", payload: { text: "Synthetic content" } },
      });
      const conflict = await client.callTool({
        name: "send_draft",
        arguments: {
          draft_id: draft.draft_id,
          expected_revision: 1,
          idempotency_key: "synthetic-revision-conflict",
        },
      });
      expect(conflict).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "draft_conflict" } },
      });
      expect(ctx.EMAIL.send).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
  it("threads previews, draft changes and sends using a sent ID returned by search", async () => {
    const send = vi.fn(async (_message: EmailMessageBuilder) => ({
      messageId: `<${crypto.randomUUID()}@provider.invalid>`,
    }));
    const ctx = { ...env, EMAIL: { send } as unknown as SendEmail };
    const { client } = await clientFor(mailer, ctx);
    try {
      const input = {
        to: ["first@example.invalid"],
        from_address: mailer.fromAddresses[0],
        subject: "Synthetic follow-up",
        payload: { text: "First message" },
      };
      const original = await client.callTool({
        name: "send_email",
        arguments: { ...input, idempotency_key: "first" },
      });
      const first = original.structuredContent as {
        operation_id: string;
        provider_message_id: string;
      };
      const results = await client.callTool({
        name: "search_messages",
        arguments: { query: 'in:sent subject:"Synthetic follow-up"' },
      });
      const id = (results.structuredContent as { messages: { id: string }[] }).messages[0]!.id;
      expect(id).toBe(`sent_${first.operation_id}`);
      const followUp = { ...input, reply_message_id: id, payload: { text: "Second message" } };
      const headers = {
        "In-Reply-To": first.provider_message_id,
        References: first.provider_message_id,
      };
      const preview = await client.callTool({ name: "preview_email", arguments: followUp });
      expect(preview.structuredContent).toMatchObject({
        input: {
          subject: "Re: Synthetic follow-up",
          reply_message_id: id,
          headers,
          payload: { text: expect.stringContaining("> First message") },
        },
        submitted: false,
      });
      const draft = await client.callTool({ name: "create_draft", arguments: followUp });
      expect(draft.structuredContent).toMatchObject({
        input: { reply_message_id: id, payload: followUp.payload },
      });
      const draft_id = (draft.structuredContent as { draft_id: string }).draft_id;
      const updated = await client.callTool({
        name: "update_draft",
        arguments: { draft_id, expected_revision: 1, reply_message_id: id, quote: false },
      });
      expect(updated.structuredContent).toMatchObject({
        revision: 2,
        input: { reply_message_id: id, quote: false },
      });
      const saved = await client.callTool({ name: "get_draft", arguments: { draft_id } });
      expect(saved.structuredContent).toMatchObject({
        input: { reply_message_id: id },
        created_by: mailer.id,
        updated_by: mailer.id,
      });
      expect(send).toHaveBeenCalledTimes(1);
      const submitted = await client.callTool({
        name: "send_draft",
        arguments: { draft_id, expected_revision: 2, idempotency_key: "second" },
      });
      const second = submitted.structuredContent as {
        operation_id: string;
        provider_message_id: string;
      };
      expect(send.mock.calls[1]?.[0]).toMatchObject({ headers, text: "Second message" });
      const secondId = `sent_${second.operation_id}`;
      const read = await client.callTool({
        name: "read_messages",
        arguments: { message_ids: [secondId] },
      });
      expect(read.structuredContent).toMatchObject({
        messages: [
          {
            input: { reply_message_id: id, headers },
            conversation: { messages: [{ id }] },
          },
        ],
      });
      const next = await client.callTool({
        name: "send_email",
        arguments: {
          ...input,
          reply_message_id: secondId,
          subject: "",
          payload: { text: "Third message" },
          idempotency_key: "third",
        },
      });
      expect(next.structuredContent).toMatchObject({ state: "accepted" });
      expect(send.mock.calls[2]?.[0]).toMatchObject({
        headers: {
          "In-Reply-To": second.provider_message_id,
          References: `${first.provider_message_id} ${second.provider_message_id}`,
        },
        subject: "Re: Synthetic follow-up",
      });
    } finally {
      await client.close();
    }
  });
  it("reads and keeps the mail that a draft of the web client forwards", async () => {
    const id = crypto.randomUUID();
    const rawKey = `ingest/synthetic/${id}/raw.eml`;
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(
        `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES ('email_routing','ingress-v1',?,?,?,'2026-12-24T00:00:00.000Z','present','missing',?,0,0)`,
      ).bind(id, rawKey, `${rawKey}.receipt`, "a".repeat(64)),
      env.MAIL_CATALOG.prepare(
        `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,body_json_key,manifest_key,updated_at) VALUES (?,'mime-v1',?,1,'synthetic','complete','{}','[]','synthetic/body','synthetic/manifest',0)`,
      ).bind(rawKey, "a".repeat(64)),
    ]);
    const { draft_id } = await createDraft(context(), mailer, {
      from_address: mailer.fromAddresses[0]!,
      to: [],
      subject: "",
      payload: {},
      forward_message_id: rawKey,
    });
    const { client } = await clientFor(mailer);
    try {
      const saved = await client.callTool({ name: "get_draft", arguments: { draft_id } });
      expect(saved.structuredContent).toMatchObject({
        input: { to: [], forward_message_id: `mail_${id}` },
      });
      const updated = await client.callTool({
        name: "update_draft",
        arguments: { draft_id, expected_revision: 1, to: ["next@example.invalid"] },
      });
      expect(updated.structuredContent).toMatchObject({
        revision: 2,
        input: { to: ["next@example.invalid"], forward_message_id: `mail_${id}` },
      });
    } finally {
      await client.close();
    }
  });
  it("schedules an own sent follow-up over the SDK and submits its frozen headers once", async () => {
    const principal = { ...mailer, id: "user:scheduled-follow-up" };
    const send = vi.fn(async (_message: EmailMessageBuilder) => ({
      messageId: `<${crypto.randomUUID()}@provider.invalid>`,
    }));
    const ctx = {
      ...env,
      EMAIL: { send } as unknown as SendEmail,
      MAIL_GRANTS: JSON.stringify({
        [principal.id]: { scopes: principal.scopes, fromAddresses: principal.fromAddresses },
      }),
    };
    const { client } = await clientFor(principal, ctx);
    try {
      const from_address = principal.fromAddresses[0];
      const original = await client.callTool({
        name: "send_email",
        arguments: {
          from_address,
          to: ["first@example.invalid"],
          bcc: ["private@example.invalid"],
          subject: "Synthetic scheduled follow-up",
          payload: { text: "Original message" },
          idempotency_key: "scheduled-parent",
        },
      });
      const parent = original.structuredContent as {
        operation_id: string;
        provider_message_id: string;
      };
      const due = Date.now() + 60_000;
      const followUp = {
        from_address,
        to: ["next@example.invalid"],
        reply_message_id: `sent_${parent.operation_id}`,
        subject: "",
        payload: { text: "Following up" },
        idempotency_key: "scheduled-follow-up",
        send_at: new Date(due).toISOString(),
      };
      const queued = await client.callTool({ name: "send_email", arguments: followUp });
      expect(queued.structuredContent).toMatchObject({ state: "scheduled", recipients: [] });
      const { operation_id } = queued.structuredContent as { operation_id: string };
      await dispatchScheduledSends(ctx, () => due - 1);
      expect(send).toHaveBeenCalledOnce();
      await dispatchScheduledSends(ctx, () => due);
      const status = await client.callTool({
        name: "get_send_status",
        arguments: { operation_id },
      });
      expect(status.structuredContent).toMatchObject({ state: "accepted", operation_id });
      expect(send.mock.calls[1]?.[0]).toMatchObject({
        to: followUp.to,
        cc: [],
        bcc: [],
        subject: "Re: Synthetic scheduled follow-up",
        text: expect.stringContaining("> Original message"),
        headers: {
          "In-Reply-To": parent.provider_message_id,
          References: parent.provider_message_id,
        },
      });
      const retry = await client.callTool({ name: "send_email", arguments: followUp });
      expect(retry.structuredContent).toEqual({
        ...(status.structuredContent as object),
        attachments: [],
      });
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
    }
  });
  it("schedules direct and draft mail, lists and cancels by ID over the SDK", async () => {
    const ctx = context();
    const { client } = await clientFor(mailer, ctx);
    try {
      const { tools } = await client.listTools();
      const hints = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
      expect(hints("list_scheduled_sends")).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
      expect(hints("cancel_scheduled_send")).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      });
      const mail = {
        from_address: mailer.fromAddresses[0],
        to: ["recipient@example.invalid"],
        subject: "Scheduled",
        payload: { text: "Only the approved text" },
      };
      const send_at = new Date(Date.now() + 60_000).toISOString();
      const draft = await client.callTool({ name: "create_draft", arguments: mail });
      const draft_id = (draft.structuredContent as { draft_id: string }).draft_id;
      const direct = await client.callTool({
        name: "send_email",
        arguments: { ...mail, send_at, idempotency_key: "scheduled-direct" },
      });
      expect(direct.structuredContent).toMatchObject({
        state: "scheduled",
        send_at,
        recipients: [],
      });
      const queued = await client.callTool({
        name: "send_draft",
        arguments: { draft_id, expected_revision: 1, send_at, idempotency_key: "scheduled-draft" },
      });
      expect(queued.structuredContent).toMatchObject({
        state: "scheduled",
        send_at,
        draft_id,
        draft_revision: 1,
      });
      const first = await client.callTool({
        name: "list_scheduled_sends",
        arguments: { max_results: 1 },
      });
      const page = first.structuredContent as {
        scheduled_sends: { operation_id: string }[];
        next_page_token: string;
      };
      expect(page.scheduled_sends).toHaveLength(1);
      expect(page.next_page_token).toBeTruthy();
      const next = await client.callTool({
        name: "list_scheduled_sends",
        arguments: { next_page_token: page.next_page_token },
      });
      expect(next.structuredContent).toMatchObject({
        scheduled_sends: [{ draft_id }],
        next_page_token: null,
      });
      const operation_id = page.scheduled_sends[0]!.operation_id;
      const cancelled = await client.callTool({
        name: "cancel_scheduled_send",
        arguments: { operation_id },
      });
      expect(cancelled.structuredContent).toMatchObject({ state: "cancelled", operation_id });
      const status = await client.callTool({
        name: "get_send_status",
        arguments: { operation_id },
      });
      expect(status.structuredContent).toEqual(cancelled.structuredContent);
      expect(ctx.EMAIL.send).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
  it("links received and sent mail to their pages in the web client", async () => {
    const ctx = { ...context(), API_ORIGIN: "https://web.example.invalid" };
    const id = "synthetic-web-url";
    const message_id = `mail_${id}`;
    const web_url = `https://web.example.invalid/m/${message_id}`;
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES ('email_routing','ingress-v1',?,?,?,'2026-11-11T00:00:00.000Z','present','missing',?,0,0)`,
    )
      .bind(id, `ingest/${id}/raw.eml`, `ingest/${id}/receipt.json`, "a".repeat(64))
      .run();
    const { client } = await clientFor(mailer, ctx);
    const call = async (name: string, args: Record<string, unknown>) => {
      const answer = await client.callTool({ name, arguments: args });
      expect(answer.isError).not.toBe(true);
      return answer.structuredContent;
    };
    try {
      for (const format of ["full", "metadata", "minimal", "raw"])
        // oxlint-disable-next-line no-await-in-loop -- Exercise one client request at a time.
        expect(await call("read_messages", { message_ids: [message_id], format })).toMatchObject({
          messages: [{ id: message_id, web_url }],
        });
      expect(
        await call("read_messages", { message_ids: [message_id, "mail_synthetic-missing"] }),
      ).toEqual({
        messages: [
          expect.objectContaining({ id: message_id, web_url }),
          { id: "mail_synthetic-missing", error: { code: "message_not_found" } },
        ],
      });
      expect(
        await call("read_messages", { message_ids: [message_id], conversation: true }),
      ).toMatchObject({ messages: [{ id: message_id, web_url }] });
      expect(await call("search_messages", { archive_source: "email_routing" })).toMatchObject({
        messages: expect.arrayContaining([expect.objectContaining({ id: message_id, web_url })]),
      });

      const send = async (key: string) => {
        const sent = await client.callTool({
          name: "send_email",
          arguments: {
            from_address: mailer.fromAddresses[0],
            to: ["recipient@example.invalid"],
            subject: `Synthetic page link ${key}`,
            payload: { text: "Synthetic" },
            idempotency_key: key,
          },
        });
        return `sent_${(sent.structuredContent as { operation_id: string }).operation_id}`;
      };
      const accepted = await send("web-url-accepted");
      vi.mocked(ctx.EMAIL.send).mockRejectedValueOnce(
        Object.assign(new Error("synthetic"), { code: "E_RECIPIENT_NOT_ALLOWED" }),
      );
      const rejected = await send("web-url-rejected");
      const page = `https://web.example.invalid/sent/${accepted}`;
      expect(await call("read_messages", { message_ids: [accepted] })).toMatchObject({
        messages: [{ web_url: page }],
      });
      // The web client has no page for mail the provider refused.
      expect(await call("read_messages", { message_ids: [rejected] })).toMatchObject({
        messages: [{ state: "rejected", web_url: null }],
      });
      expect(
        await call("search_messages", { query: 'in:sent subject:"Synthetic page link"' }),
      ).toMatchObject({ messages: [{ id: accepted, web_url: page }] });
      expect(await call("search_messages", { label_ids: ["SENT"] })).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({ id: accepted, web_url: page }),
          expect.objectContaining({ id: rejected, web_url: null }),
        ]),
      });
    } finally {
      await client.close();
      await env.MAIL_CATALOG.prepare("DELETE FROM archive_sources WHERE external_id=?")
        .bind(id)
        .run();
    }
  });
  it("never splits a surrogate pair at the sent-mail inline body limit", async () => {
    const ctx = context();
    const text = `${"x".repeat(15_999)}\u{1f600}tail`;
    const html = `<p>${"h".repeat(15_996)}\u{1f600}tail</p>`;
    const sent = await dispatchMailTool(
      "send_email",
      {
        from_address: mailer.fromAddresses[0],
        to: ["recipient@example.invalid"],
        subject: "Synthetic emoji at the cut",
        payload: { text, html },
        idempotency_key: "synthetic-surrogate-cut",
      },
      ctx,
      mailer,
      "https://fumi.example.invalid",
    );
    const read = (await readMessage(ctx, mailer, `sent_${String(sent["operation_id"])}`)) as {
      input: { payload: { text: string; html: string } };
      content_truncated: boolean;
      extraction_file_uri?: string;
    };
    expect(read.content_truncated).toBe(true);
    expect(read.extraction_file_uri).toBeDefined();
    // Compare booleans: printing a lone surrogate breaks the test runner's UTF-8 transport.
    expect(read.input.payload.text === "x".repeat(15_999)).toBe(true);
    expect(read.input.payload.html === `<p>${"h".repeat(15_996)}`).toBe(true);
  });
  it("answers sent-record downloads it cannot serve as unavailable, not as server errors", async () => {
    const keys = await generateKeyPair("RS256", { extractable: true });
    const jwk = await exportJWK(keys.publicKey);
    jwk.kid = "synthetic-sent-resource";
    const issuer = "https://synthetic-sent-resource.cloudflareaccess.com";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url) !== `${issuer}/cdn-cgi/access/certs`) throw new Error("Unexpected network");
      return Response.json({ keys: [jwk] });
    });
    const ctx = {
      ...context(),
      ACCESS_ISSUER: issuer,
      ACCESS_AUDIENCE: "synthetic-sent-resource",
      MAIL_GRANTS: JSON.stringify({
        "user:owner": { scopes: mailer.scopes, fromAddresses: mailer.fromAddresses },
        "user:other": { scopes: ["mail:read"], fromAddresses: [] },
        "user:sender": { scopes: ["mail:send"], fromAddresses: mailer.fromAddresses },
      }),
    };
    const owner = { ...mailer, id: "user:owner" };
    try {
      const sent = await dispatchMailTool(
        "send_email",
        {
          from_address: mailer.fromAddresses[0],
          to: ["recipient@example.invalid"],
          subject: "Synthetic sent record",
          payload: { text: "Synthetic" },
          idempotency_key: "synthetic-sent-resource",
        },
        ctx,
        owner,
        ctx.API_ORIGIN,
      );
      const get = async (subject: string, id: string) =>
        handleHttp(
          new Request(`${ctx.API_ORIGIN}/api/mail/${id}/body`, {
            headers: {
              "cf-access-jwt-assertion": await new SignJWT({ type: "app", sub: subject })
                .setProtectedHeader({ alg: "RS256", kid: "synthetic-sent-resource" })
                .setIssuer(issuer)
                .setAudience(ctx.ACCESS_AUDIENCE)
                .setIssuedAt()
                .setExpirationTime("5m")
                .sign(keys.privateKey),
            },
          }),
          ctx,
        );
      const id = `sent_${String(sent["operation_id"])}`;
      expect((await get("owner", id)).status).toBe(200);
      expect((await get("other", id)).status).toBe(200);
      // A missing record is an unavailable download, like inbound mail, never 500
      // internal_error. A caller without mail:read is refused before any record is read.
      const refused = await Promise.all([
        get("owner", "sent_send_synthetic-missing"),
        get("sender", id),
      ]);
      expect(refused.map((response) => response.status)).toEqual([404, 403]);
      expect(await Promise.all(refused.map(async (response) => response.json()))).toEqual([
        { error: { code: "mail_unavailable" } },
        { error: { code: "forbidden" } },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
  it("rejects cross-origin browser requests before protocol parsing", async () => {
    const response = await handleMcp(
      new Request("https://fumi.example.invalid/mcp", {
        method: "POST",
        headers: { origin: "https://untrusted.example.invalid" },
        body: "{}",
      }),
      context(),
      reader,
    );
    expect(response.status).toBe(403);
  });
  it("returns a single verified image block only for an explicit attachment request", async () => {
    const id = crypto.randomUUID();
    const key = `ingest/2026-11-11/${id}/raw.eml`;
    const file = `synthetic/image/${id}`;
    const sha = "a".repeat(64);
    const png = Uint8Array.fromBase64(
      "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMDIRjGR0hBg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAce2z8siG83n1EAAAAASUVORK5CYII=",
    );
    const svg = new TextEncoder().encode("<svg/>");
    const attachment = {
      key: file,
      index: 0,
      filename: "example.png",
      mimeType: "application/octet-stream",
      size: png.length,
      sha256: await digest(png),
    };
    const entries = [
      attachment,
      { ...attachment, index: 1, mimeType: "text/plain", filename: "plain.txt" },
      { ...attachment, index: 2, size: 4 * 1024 * 1024 + 1, filename: "large.png" },
      {
        ...attachment,
        index: 3,
        key: file + ".svg",
        filename: "fake.png",
        mimeType: "image/png",
        size: svg.length,
        sha256: await digest(svg),
      },
      { ...attachment, index: 4, filename: "body.png", representation: "mime-body-text-part" },
    ];
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES ('email_routing','ingress-v1',?,?,?,'2026-11-11T00:00:00.000Z','present','missing',?,0,0)`,
    )
      .bind(id, key, key + ".receipt", sha)
      .run();
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,body_json_key,manifest_key,updated_at) VALUES (?,'mime-v1',?,1,?,'complete','{}',?,?,?,0)`,
    )
      .bind(key, sha, id, JSON.stringify(entries), file + ".body", file + ".manifest")
      .run();
    await env.MAIL_ARCHIVE.put(file, png);
    await env.MAIL_ARCHIVE.put(file + ".svg", svg);
    const { client } = await clientFor();
    const name = "read_attachment";
    const message_id = `mail_${id}`;
    const call = (args: Record<string, unknown>) =>
      client.callTool({ name, arguments: { message_id, ...args } });
    const image = (attachment_id: string) => call({ attachment_id, include_image: true });
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === name);
      expect(tool?.inputSchema.properties).toHaveProperty("include_image");
      expect(tool?.outputSchema?.["properties"]).toHaveProperty("image_mime_type");
      const metadata = await call({ attachment_id: "part_0" });
      expect(metadata.content).toMatchObject([{ type: "text" }, { type: "resource_link" }]);
      expect(JSON.stringify(metadata)).not.toContain(png.toBase64());
      const descriptor = v.parse(toolOutputSchemas.read_attachment, metadata.structuredContent);
      const result = await image("part_0");
      expect(result.content).toEqual([
        { type: "text", text: JSON.stringify(result.structuredContent) },
        { type: "image", data: png.toBase64(), mimeType: "image/png" },
        expect.objectContaining({
          type: "resource_link",
          uri: descriptor.file_uri,
        }),
      ]);
      expect(result.structuredContent).toEqual({
        ...descriptor,
        image_mime_type: "image/png",
      });
      expect(JSON.stringify(result)).not.toContain(file);
      expect((await call({ filename: "example.png", include_image: true })).content).toEqual(
        result.content,
      );
      await expect(
        dispatchMailTool(
          name,
          { message_id, attachment_id: "part_0", include_image: true },
          context(),
          { ...reader, scopes: [] },
          "https://fumi.example.invalid",
        ),
      ).rejects.toThrow("forbidden");
      for (const [selector, code] of [
        ["part_1", "image_not_supported"],
        ["part_2", "image_too_large"],
        ["part_3", "image_not_supported"],
        ["part_4", "image_not_supported"],
        ["part_5", "attachment_not_found"],
        ["link_0", "image_not_supported"],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- Exercise one client request at a time.
        expect(await image(selector)).toMatchObject({
          isError: true,
          content: [{ type: "text" }],
          structuredContent: { error: { code } },
        });
      }
      const changed = png.slice();
      changed[12] = 0;
      await env.MAIL_ARCHIVE.put(file, changed);
      expect(await image("part_0")).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "content_unavailable" } },
      });
      await env.MAIL_ARCHIVE.delete(file);
      expect(await image("part_0")).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "content_unavailable" } },
      });
      await env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET raw_state='missing' WHERE raw_key=?",
      )
        .bind(key)
        .run();
      expect(await image("part_0")).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "extraction_incomplete" } },
      });
    } finally {
      await client.close();
    }
  });
  it("defaults replies to the trusted envelope recipient and honors explicit permitted overrides", async () => {
    const p = { ...mailer, fromAddresses: [], fromDomains: ["example.invalid"] };
    const id = crypto.randomUUID();
    const key = `ingest/2026-11-11/${id}/raw.eml`;
    const receipt = {
      schemaVersion: 1,
      ingestId: id,
      receivedAt: "2026-11-11T00:00:00.000Z",
      envelope: { from: "other@example.invalid", to: "captured@example.invalid" },
      reportedRawSize: 1,
      archive: { status: "stored", key, size: 1, sha256: "a".repeat(64) },
      forward: { status: "forwarded" },
    };
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,receipt_snapshot,forward_status,raw_state,receipt_state,observed_pass,observed_revision) VALUES ('email_routing','ingress-v1',?,?,?,'2026-11-11T00:00:00.000Z',?,'forwarded','present','valid',0,0)`,
    )
      .bind(id, key, `${key}.receipt`, JSON.stringify(receipt))
      .run();
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_sha256=? WHERE external_id=?")
      .bind("a".repeat(64), id)
      .run();
    const body = new TextEncoder().encode(JSON.stringify({ text: "Synthetic parent", html: null }));
    const bodyDigest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", body)),
      (n) => n.toString(16).padStart(2, "0"),
    ).join("");
    const bodyKey = `ingest/2026-11-11/${id}/body-json/${bodyDigest}`;
    await env.MAIL_ARCHIVE.put(bodyKey, body);
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,body_json_key,manifest_key,updated_at) VALUES (?,'mime-v1',?,1,?,'complete',?,'[]',?,?,0)`,
    )
      .bind(
        key,
        "a".repeat(64),
        id,
        JSON.stringify({
          messageId: "<parent@example.invalid>",
          to: [{ address: "untrusted@example.invalid" }],
        }),
        bodyKey,
        `synthetic/manifest/${id}`,
      )
      .run();
    const ctx = context();
    const { client } = await clientFor(p, ctx);
    try {
      const input = {
        to: ["recipient@example.invalid"],
        subject: "Synthetic reply",
        payload: { text: "Synthetic" },
        reply_message_id: `mail_${id}`,
      };
      const preview = await client.callTool({ name: "preview_email", arguments: input });
      expect(preview.structuredContent).toMatchObject({
        input: { from_address: "captured@example.invalid", reply_message_id: `mail_${id}` },
        submitted: false,
      });
      expect(preview.structuredContent).toMatchObject({
        input: {
          subject: "Synthetic reply",
          payload: { text: "Synthetic\n\n<unknown sender> wrote:\n\n> Synthetic parent\n" },
        },
      });
      expect(JSON.stringify(preview)).not.toContain(key);
      const override = await client.callTool({
        name: "preview_email",
        arguments: {
          ...input,
          from_address: "override@example.invalid",
          reply_to: "responses@example.invalid",
        },
      });
      expect(override.structuredContent).toMatchObject({
        input: { from_address: "override@example.invalid", reply_to: "responses@example.invalid" },
      });
      const forbidden = await client.callTool({
        name: "preview_email",
        arguments: { ...input, from_address: "sender@sub.example.invalid" },
      });
      expect(forbidden).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "sender_forbidden" } },
      });
      const { reply_message_id: _parent, ...newMail } = input;
      expect(await client.callTool({ name: "preview_email", arguments: newMail })).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "from_address_required" } },
      });
      expect(ctx.EMAIL.send).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
  it("does not advertise retired draft MCP Events capabilities", async () => {
    const response = await handleMcp(
      new Request("https://fumi.example.invalid/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "MCP-Method": "server/discover",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "server/discover",
          params: { _meta: requestMeta },
        }),
      }),
      context(),
      reader,
    );
    const payload = (await response.json()) as {
      result: { capabilities: Record<string, unknown> };
    };
    expect(payload.result.capabilities["events"]).toBeUndefined();
    expect(payload.result.capabilities["experimental"]).toBeUndefined();
  });
  it("keeps validation and wire JSON Schema authored from the same schema", async () => {
    const schema = bridge(toolSchemas.send_email);
    const json = schema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
    expect(json).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: expect.arrayContaining(["to", "payload", "idempotency_key"]),
    });
    expect(await schema["~standard"].validate({ to: [], subject: "Synthetic" })).toHaveProperty(
      "issues",
    );
  });
  it("lists attachment bytes as base64 so hosts can offer file references", async () => {
    const { client } = await clientFor(mailer);
    const { tools } = await client.listTools();
    const upload = tools.find((tool) => tool.name === "upload_attachment");
    expect(upload?.inputSchema).toMatchObject({
      properties: {
        content_base64: {
          type: "string",
          format: "byte",
          maxLength: 14_348_940,
          description: "The base64-encoded content of the attachment.",
        },
      },
    });
    // fumi sets no attachment count; only the provider's 32 is advertised.
    const send = tools.find((tool) => tool.name === "send_email");
    expect(send?.inputSchema).toMatchObject({
      properties: { payload: { properties: { attachments: { maxItems: 32 } } } },
    });
  });
  it("refuses a request body over the transport limit", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "upload_attachment", arguments: { content_base64: "" } },
    });
    const padded = body.replace('""', `"${"A".repeat(MAX_MCP_REQUEST_BYTES - body.length + 1)}"`);
    expect(padded.length).toBe(MAX_MCP_REQUEST_BYTES + 1);
    const response = await handleMcp(
      new Request("https://fumi.example.invalid/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: padded,
      }),
      context(),
      mailer,
    );
    expect(response.status).toBe(413);
  });
  it("accepts a 10 MiB attachment in one call and reports the limits", async () => {
    const { client } = await clientFor(mailer);
    // 10 MiB of zero bytes: 10,485,760 = 3 * 3,495,253 + 1, so one padded group ends it.
    const content_base64 = `${"A".repeat(13_981_012)}AA==`;
    const upload = await client.callTool({
      name: "upload_attachment",
      arguments: {
        filename: "synthetic.bin",
        content_type: "application/octet-stream",
        content_base64,
      },
    });
    expect(upload.isError).toBeFalsy();
    expect(upload.structuredContent).toMatchObject({ size: 10 * 1024 * 1024 });
    const profile = await client.callTool({ name: "get_profile", arguments: {} });
    expect(profile.structuredContent).toMatchObject({
      limits: {
        attachments: 32,
        inline_attachment_bytes: 10 * 1024 * 1024,
        attachment_bytes: 10 * 1024 * 1024,
        total_attachment_bytes: 16 * 1024 * 1024,
      },
    });
  });
});
