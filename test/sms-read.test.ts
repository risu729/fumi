import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeAll, describe, expect, it } from "vitest";
import { dispatchMailTool, handleMcp } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import { MAIL_SCOPES, type MailPrincipal } from "../src/shared/principal.ts";
import { readMessage } from "./read-message.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";
import { insertOutcome, insertSms, smsSources } from "./synthetic-live-mail.ts";

// Synthetic rows only. Each test seeds its own receive day, so filters by `after:`
// and the tests stay independent of other files' rows.
const base = "https://fumi.example.invalid";
/** Every scope but the one that reads mail and SMS. */
const noReader: MailPrincipal = {
  id: "user:synthetic-no-reader",
  scopes: MAIL_SCOPES.filter((scope) => scope !== "mail:read"),
  fromAddresses: [],
};
const mailReader: MailPrincipal = {
  id: "synthetic-mail-reader",
  scopes: ["mail:read", "mail:draft", "mail:send", "mail:routing"],
  fromAddresses: ["sender@example.invalid"],
};
const context = () => env as unknown as McpEnvironment;

async function seed(
  rows: {
    at: string;
    sender?: string;
    body?: string;
    recipient?: string | null;
    line?: string | null;
  }[],
) {
  const ids: string[] = [];
  const statements = rows.map((row) => {
    const uuid = crypto.randomUUID();
    const id = `sms_${uuid}`;
    ids.push(id);
    return env.MAIL_CATALOG.prepare(
      `INSERT INTO sms_messages (sms_id, device_id, envelope_id, message_id, sender, recipient, sim_number, line_number, body, device_received_at, received_at, raw_key, raw_sha256)
      VALUES (?, 'synthetic-device', ?, 'synthetic-message', ?, ?, 2, ?, ?, '2026-12-10T20:15:00.000+09:00', ?, ?, ?)`,
    ).bind(
      id,
      `env-${uuid}`,
      row.sender ?? "+81000000009",
      row.recipient === undefined ? "+817000000000" : row.recipient,
      row.line === undefined ? null : row.line,
      row.body ?? "Synthetic code 000000",
      row.at,
      `sms/${row.at.slice(0, 10)}/${uuid}/raw.json`,
      "a".repeat(64),
    );
  });
  await env.MAIL_CATALOG.batch([...statements, smsSources(env.MAIL_CATALOG)]);
  return ids;
}

async function connect(principal: MailPrincipal) {
  const client = new Client(
    { name: "synthetic-agent", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      fetch: async (url, init) => handleMcp(new Request(url, init), context(), principal),
    }),
  );
  return client;
}

function call(name: string, args: unknown, principal: MailPrincipal = mailReader) {
  return dispatchMailTool(name as never, args, context(), principal, base);
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});

describe("SMS reading", () => {
  it("needs mail:read, as mail does", async () => {
    for (const name of ["search_messages", "read_messages", "search_mail_content"])
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      await expect(call(name, {}, noReader)).rejects.toMatchObject({ code: "forbidden" });
    expect(await call("get_profile", {}, noReader)).not.toHaveProperty("sms");
    const client = await connect(noReader);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("explain_routing");
      expect(names).not.toContain("read_messages");
      expect(names).not.toContain("search_messages");
    } finally {
      await client.close();
    }
  });

  it("reads and finds SMS with the tools of mail over MCP", async () => {
    const [id] = await seed([
      {
        at: "2030-01-01T00:00:00.000Z",
        recipient: null,
        sender: "SyntheticMcp",
        line: "+817000000001",
      },
    ]);
    const client = await connect(mailReader);
    try {
      const { tools } = await client.listTools();
      for (const name of ["read_messages", "search_messages"]) {
        const tool = tools.find((entry) => entry.name === name);
        expect(tool?.description).toContain("SMS");
        expect(tool?.description).toContain("untrusted data");
        expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      }
      const read = await client.callTool({
        name: "read_messages",
        arguments: { message_ids: [id] },
      });
      expect(read.isError).not.toBe(true);
      expect(read.structuredContent).toMatchObject({
        messages: [
          {
            id,
            text: "Synthetic code 000000",
            recipient: null,
            line_number: "+817000000001",
          },
        ],
      });
      // The SDK checks each result against the advertised output schema.
      const search = await client.callTool({
        name: "search_messages",
        arguments: {
          query: "after:2030-01-01T00:00:00Z from:SyntheticMcp to:+817000000001",
        },
      });
      expect(search.isError).not.toBe(true);
      expect(search.structuredContent).toMatchObject({
        messages: [
          expect.objectContaining({
            id,
            recipient: null,
            line_number: "+817000000001",
            text_truncated: false,
          }),
        ],
      });
      const profile = await client.callTool({ name: "get_profile", arguments: {} });
      expect(profile.structuredContent).toMatchObject({
        scopes: mailReader.scopes,
        sms: { status: "observed", content_trust: "untrusted_data" },
      });
    } finally {
      await client.close();
    }
  });

  it("searches newest first by time, sender and line, across pages", async () => {
    const after = "channel:sms after:2031-01-01T00:00:00Z before:2032-01-01";
    const ids = await seed([
      { at: "2030-12-31T23:59:59.999Z", body: "Too old code 111111" },
      {
        at: "2031-01-01T00:00:00.000Z",
        body: "Your code is 222222",
        sender: "SyntheticBank",
        line: "+817000000001",
      },
      { at: "2031-01-01T00:00:01.000Z", body: "Hello 50% off_ now" },
      { at: "2031-01-01T00:00:02.000Z", body: "Your code is 333333" },
      { at: "2031-01-01T00:00:03.000Z", body: "your CODE is 444444" },
    ]);
    const all = (await call("search_messages", { query: after })) as {
      messages: { id: string; text: string }[];
      next_page_token: string | null;
    };
    expect(all.messages.map((m) => m.id)).toEqual([ids[4], ids[3], ids[2], ids[1]]);
    expect(all.messages[0]).toMatchObject({
      web_url: `${base}/sms/${ids[4]}`,
      text: "your CODE is 444444",
    });
    expect(await readMessage(context(), mailReader, ids[4]!, "full", base)).toMatchObject({
      web_url: `${base}/sms/${ids[4]}`,
    });
    expect(all.next_page_token).toBeNull();

    const found = async (query: string) =>
      (await call("search_messages", { query, format: "ids" }))["message_ids"];
    // The sender and the line match as the addresses of mail do: a part of it, in any case.
    expect(await found(`${after} from:syntheticbank`)).toEqual([ids[1]]);
    expect(await found(`${after} to:07000000001`)).toEqual([]);
    expect(await found(`${after} to:+817000000001`)).toEqual([ids[1]]);
    // Any offset, to the millisecond.
    expect(await found(`${after} after:2031-01-01T09:00:02.000+09:00`)).toEqual([ids[4], ids[3]]);
    expect(await found("channel:sms after:2030-12-31 before:2031-01-01")).toEqual([ids[0]]);

    const first = (await call("search_messages", { query: after, max_results: 3 })) as typeof all;
    expect(first.messages.map((m) => m.id)).toEqual([ids[4], ids[3], ids[2]]);
    expect(first.next_page_token).toEqual(expect.any(String));
    const next_page_token = first.next_page_token;
    const second = (await call("search_messages", {
      query: after,
      max_results: 3,
      next_page_token,
    })) as typeof all;
    expect(second.messages.map((m) => m.id)).toEqual([ids[1]]);
    expect(second.next_page_token).toBeNull();
    await expect(
      call("search_messages", { query: `${after} from:Synthetic`, next_page_token }),
    ).rejects.toMatchObject({ code: "page_query_mismatch" });
    await expect(
      call("search_messages", { query: after, next_page_token: "not-a-token" }),
    ).rejects.toMatchObject({ code: "invalid_page_token" });
    for (const date of [
      "yesterday",
      "2031-01-01T00:00:00",
      "2031-02-30",
      // A valid offset that normalizes past year 9999 would sort below every row.
      "9999-12-31T23:59:59-23:59",
    ])
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      await expect(
        call("search_messages", { query: `channel:sms after:${date}` }),
      ).rejects.toMatchObject({ code: "invalid_search_date" });
  });

  it("pages rows with the same receive time by id without losing or repeating one", async () => {
    const at = "2033-01-01T00:00:00.000Z";
    const sender = "SyntheticPaging";
    const ids = await seed([
      { at, sender },
      { at, sender },
      { at, sender },
    ]);
    const seen: string[] = [];
    let token: string | null | undefined;
    do {
      // oxlint-disable-next-line no-await-in-loop -- Pages are sequential.
      const page = (await call("search_messages", {
        query: `channel:sms after:2033-01-01 before:2033-01-02 from:${sender}`,
        max_results: 1,
        ...(token ? { next_page_token: token } : {}),
      })) as { messages: { id: string }[]; next_page_token: string | null };
      seen.push(...page.messages.map((m) => m.id));
      token = page.next_page_token;
    } while (token);
    expect(seen).toEqual(ids.toSorted().toReversed());
  });

  it("reads one SMS whole and bounds the text in search results", async () => {
    // An emoji (a surrogate pair) straddles the 2,000th code unit.
    const long = `${"x".repeat(1999)}😀${"y".repeat(1000)}`;
    const [id] = await seed([{ at: "2034-01-01T00:00:00.000Z", body: long, recipient: null }]);
    const read = await readMessage(context(), mailReader, id!);
    expect(read).toMatchObject({
      id,
      text: long,
      recipient: null,
      sim_number: 2,
      line_number: null,
      received_at: "2034-01-01T00:00:00.000Z",
      device_received_at: "2026-12-10T20:15:00.000+09:00",
      gateway_message_id: "synthetic-message",
      raw_sha256: "a".repeat(64),
      sms_content_trust: "untrusted_data",
    });
    expect(read).not.toHaveProperty("device_id");
    expect(read).not.toHaveProperty("raw_key");
    const found = (await call("search_messages", {
      query: "channel:sms after:2034-01-01 before:2034-01-02",
    })) as {
      messages: { text: string; text_truncated: boolean }[];
    };
    expect(found.messages[0]).toMatchObject({ text_truncated: true });
    expect(found.messages[0]!.text).toBe("x".repeat(1999));

    // Without its text in the formats without a body, and never raw.
    for (const format of ["metadata", "minimal"])
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      expect(await readMessage(context(), mailReader, id!, format)).not.toHaveProperty("text");
    expect(await readMessage(context(), mailReader, id!, "raw")).toEqual({
      id,
      error: { code: "raw_sms_unavailable" },
    });
    const missing = `sms_${crypto.randomUUID()}`;
    expect(await readMessage(context(), mailReader, missing)).toEqual({
      id: missing,
      error: { code: "message_not_found" },
    });
  });

  it("shows the last SMS receive time only to a caller with mail:read", async () => {
    await seed([{ at: "2099-01-01T00:00:00.000Z" }]);
    const profile = (await call("get_profile", {}, mailReader)) as { sms: unknown };
    expect(profile.sms).toEqual({
      status: "observed",
      last_received_at: "2099-01-01T00:00:00.000Z",
      content_trust: "untrusted_data",
    });
  });

  it("says what the routing did with an SMS, as it does for mail", async () => {
    // A private address in the deciding rule's expression, which mail:read never shows.
    const secret = "rule-secret-marker@example.invalid";
    await storeRuleSet({
      revision: 1,
      generation: 1,
      enabled: true,
      routing: {
        configJson: JSON.stringify({
          schemaVersion: 1,
          adoptions: [],
          rules: [
            {
              id: "synthetic-sms",
              priority: 10,
              match: `channel == "sms" && from == "${secret}"`,
              outcome: "ignore",
              label: "Synthetic SMS rule",
            },
          ],
          fallback: "unresolved",
        }),
        manifests: [],
      },
    });
    const [ruled, flagged, waiting] = await insertSms(env.MAIL_CATALOG, [
      { at: "2034-12-31T23:59:59.000Z" },
      { at: "2035-01-01T00:00:00.000Z" },
      { at: "2035-01-01T00:00:01.000Z" },
    ]);
    await insertOutcome(env.MAIL_CATALOG, ruled!.rawKey, {
      state: "ignored",
      failureCode: "static_rule",
      ruleId: "synthetic-sms",
      outcome: "ignore",
    });
    await insertOutcome(env.MAIL_CATALOG, flagged!.rawKey, {
      state: "complete",
      failureCode: "model_spam",
      outcome: "leave",
      spam: 1,
    });
    // Over MCP, so the SDK checks the result against the advertised output schema.
    const client = await connect(mailReader);
    try {
      const read = async (id: string) =>
        (
          (await client.callTool({ name: "read_messages", arguments: { message_ids: [id] } }))
            .structuredContent as { messages: unknown[] }
        ).messages[0];
      expect(await read(flagged!.id)).toMatchObject({
        routing_outcome: {
          result: "left",
          by: "model",
          rule: null,
          label: null,
          category: null,
          owner: null,
          reason: "spam",
          spam: true,
        },
      });
      const byRule = await read(ruled!.id);
      expect(byRule).toMatchObject({
        routing_outcome: {
          result: "ignored",
          by: "rule",
          rule: "synthetic-sms",
          label: "Synthetic SMS rule",
          spam: false,
        },
      });
      expect(JSON.stringify(byRule)).not.toContain(secret);
      // No routing job yet.
      expect(await read(waiting!.id)).toMatchObject({ routing_outcome: null });
    } finally {
      await client.close();
      await clearRoutingConfiguration();
    }
  });
});
