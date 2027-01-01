import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveGrant } from "../src/shared/auth.ts";
import { dispatchMailTool, handleMcp } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";
import { insertOutcome, insertSms } from "./synthetic-live-mail.ts";

// Synthetic rows only. Each test seeds its own receive day, so filters by `since`
// and the tests stay independent of other files' rows.
const base = "https://fumi.example.invalid";
const smsReader: MailPrincipal = {
  id: "user:synthetic-sms-reader",
  scopes: ["sms:read"],
  fromAddresses: [],
};
const mailReader: MailPrincipal = {
  id: "synthetic-mail-reader",
  scopes: ["mail:read", "mail:draft", "mail:send", "mail:routing"],
  fromAddresses: ["sender@example.invalid"],
};
const both: MailPrincipal = {
  ...mailReader,
  id: "synthetic-both",
  scopes: ["mail:read", "sms:read"],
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
  await env.MAIL_CATALOG.batch(statements);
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

function call(name: string, args: unknown, principal: MailPrincipal = smsReader) {
  return dispatchMailTool(name as never, args, context(), principal, base);
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});

describe("SMS reading", () => {
  it("is a scope of its own: sms:read is a valid grant and mail scopes reach no SMS", async () => {
    const grants = JSON.stringify({
      [smsReader.id]: { scopes: ["sms:read"], fromAddresses: [] },
    });
    expect(resolveGrant(grants, smsReader.id)).toMatchObject({ scopes: ["sms:read"] });

    for (const name of ["search_sms", "read_sms"]) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      await expect(call(name, {}, mailReader)).rejects.toMatchObject({ code: "forbidden" });
    }
    // sms:read reaches no mail.
    await expect(call("search_emails", {}, smsReader)).rejects.toMatchObject({ code: "forbidden" });
    await expect(call("get_mail_health", {}, smsReader)).rejects.toMatchObject({
      code: "forbidden",
    });

    const mailProfile = await call("get_profile", {}, mailReader);
    expect(mailProfile).not.toHaveProperty("sms");
    const client = await connect(mailReader);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("read_email");
      expect(names).not.toContain("search_sms");
      expect(names).not.toContain("read_sms");
    } finally {
      await client.close();
    }
  });

  it("lists only the SMS tools and the profile to an SMS-only principal over MCP", async () => {
    const [id] = await seed([
      {
        at: "2030-01-01T00:00:00.000Z",
        recipient: null,
        sender: "SyntheticMcp",
        line: "+817000000001",
      },
    ]);
    const client = await connect(smsReader);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).toSorted()).toEqual([
        "get_profile",
        "read_sms",
        "search_sms",
      ]);
      for (const tool of tools.filter((t) => t.name.endsWith("_sms"))) {
        expect(tool.description).toContain("untrusted data");
        expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      }
      const read = await client.callTool({ name: "read_sms", arguments: { sms_id: id } });
      expect(read.isError).not.toBe(true);
      expect(read.structuredContent).toMatchObject({
        id,
        text: "Synthetic code 000000",
        recipient: null,
        line_number: "+817000000001",
      });
      // The SDK checks each result against the advertised output schema.
      const search = await client.callTool({
        name: "search_sms",
        arguments: {
          since: "2030-01-01T00:00:00.000Z",
          sender: "SyntheticMcp",
          line_number: "+817000000001",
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
        scopes: ["sms:read"],
        sms: { status: "observed", content_trust: "untrusted_data" },
      });
    } finally {
      await client.close();
    }
  });

  it("searches newest first with since, exact sender and literal text, across pages", async () => {
    const since = "2031-01-01T00:00:00.000Z";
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
    const all = (await call("search_sms", { since })) as {
      messages: { id: string; text: string }[];
      next_page_token: string | null;
      sms_content_trust: string;
    };
    expect(all.messages.map((m) => m.id)).toEqual([ids[4], ids[3], ids[2], ids[1]]);
    expect(all.messages[0]).toMatchObject({ web_url: `${base}/sms/${ids[4]}` });
    expect(await call("read_sms", { sms_id: ids[4] })).toMatchObject({
      web_url: `${base}/sms/${ids[4]}`,
    });
    expect(all.next_page_token).toBeNull();
    expect(all.sms_content_trust).toBe("untrusted_data");

    const code = (await call("search_sms", { since, text: "code is" })) as typeof all;
    expect(code.messages.map((m) => m.id)).toEqual([ids[3], ids[1]]);
    // Literal: % and _ are not wildcards.
    const literal = (await call("search_sms", { since, text: "50% off_" })) as typeof all;
    expect(literal.messages.map((m) => m.id)).toEqual([ids[2]]);
    const none = (await call("search_sms", { since, text: "_%" })) as typeof all;
    expect(none.messages).toEqual([]);
    const bank = (await call("search_sms", { since, sender: "SyntheticBank" })) as typeof all;
    expect(bank.messages.map((m) => m.id)).toEqual([ids[1]]);
    const line = (await call("search_sms", { since, line_number: "+817000000001" })) as typeof all;
    expect(line.messages.map((m) => m.id)).toEqual([ids[1]]);
    for (const invalid of ["07000000001", "+0700000001", "+8170000000000000"])
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      await expect(call("search_sms", { since, line_number: invalid })).rejects.toThrow();

    const first = (await call("search_sms", { since, max_results: 3 })) as typeof all;
    expect(first.messages.map((m) => m.id)).toEqual([ids[4], ids[3], ids[2]]);
    expect(first.next_page_token).toEqual(expect.any(String));
    const second = (await call("search_sms", {
      since,
      max_results: 3,
      next_page_token: first.next_page_token,
    })) as typeof all;
    expect(second.messages.map((m) => m.id)).toEqual([ids[1]]);
    expect(second.next_page_token).toBeNull();
    await expect(
      call("search_sms", { since, text: "code", next_page_token: first.next_page_token }),
    ).rejects.toMatchObject({ code: "page_query_mismatch" });
    await expect(
      call("search_sms", {
        since,
        line_number: "+817000000001",
        next_page_token: first.next_page_token,
      }),
    ).rejects.toMatchObject({ code: "page_query_mismatch" });
    await expect(
      call("search_sms", { since, next_page_token: "not-a-token" }),
    ).rejects.toMatchObject({ code: "invalid_page_token" });
    await expect(call("search_sms", { since: "yesterday" })).rejects.toMatchObject({
      code: "invalid_arguments",
    });
    // A valid offset that normalizes past year 9999 would sort below every row.
    await expect(call("search_sms", { since: "9999-12-31T23:59:59-23:59" })).rejects.toMatchObject({
      code: "invalid_search_date",
    });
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
      const page = (await call("search_sms", {
        since: at,
        sender,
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
    const read = (await call("read_sms", { sms_id: id })) as Record<string, unknown>;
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
    const found = (await call("search_sms", { since: "2034-01-01T00:00:00.000Z" })) as {
      messages: { text: string; text_truncated: boolean }[];
    };
    expect(found.messages[0]).toMatchObject({ text_truncated: true });
    expect(found.messages[0]!.text).toBe("x".repeat(1999));

    await expect(call("read_sms", { sms_id: "mail_x" })).rejects.toMatchObject({
      code: "invalid_message_id",
    });
    await expect(call("read_sms", { sms_id: `sms_${crypto.randomUUID()}` })).rejects.toMatchObject({
      code: "message_not_found",
    });
  });

  it("shows the last SMS receive time only to a caller with sms:read", async () => {
    await seed([{ at: "2099-01-01T00:00:00.000Z" }]);
    const profile = (await call("get_profile", {}, both)) as { sms: unknown };
    expect(profile.sms).toEqual({
      status: "observed",
      last_received_at: "2099-01-01T00:00:00.000Z",
      content_trust: "untrusted_data",
    });
    expect(await call("get_profile", {}, mailReader)).not.toHaveProperty("sms");
  });

  it("says what the routing did with an SMS, as read_email does for mail", async () => {
    // A private address in the deciding rule's expression, which sms:read never shows.
    const secret = "rule-secret-marker@example.invalid";
    await storeRuleSet({
      schemaVersion: 1,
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
      destination: null,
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
    const client = await connect(smsReader);
    try {
      const read = async (id: string) =>
        (await client.callTool({ name: "read_sms", arguments: { sms_id: id } })).structuredContent;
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
