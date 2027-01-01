import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import * as v from "valibot";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchMailTool, handleMcp } from "../src/mcp/mcp.ts";
import { toolOutputSchemas } from "../src/mcp/mcp-schemas.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { readPolicy } from "../src/routing/routing-config-store.ts";
import { loadRoutingPolicy } from "../src/routing/routing-policy.ts";
import { changeRoutingPolicy } from "../src/routing/routing-policy-changes.ts";
import { clearRoutingConfiguration, storePolicy } from "./routing-store.ts";

// Synthetic policy only. The marker stands in for the private classifier prompt.
const PROMPT = "synthetic-classifier-instructions";
const NEW_PROMPT = "synthetic-replacement-instructions";
const policy = {
  schemaVersion: 1,
  enabled: true,
  provider: "anthropic",
  model: "claude-haiku-5-5",
  instructions: PROMPT,
  maxCallsPerDay: 300,
  minimumConfidence: 0.65,
  allowModelIgnore: true,
};
const operator: MailPrincipal = {
  id: "service:synthetic-operator",
  scopes: ["mail:routing", "mail:routing:write"],
  fromAddresses: [],
};
const routingReader: MailPrincipal = { ...operator, scopes: ["mail:routing"] };
const writeOnly: MailPrincipal = { ...operator, scopes: ["mail:routing:write"] };
const reader: MailPrincipal = {
  id: "service:synthetic-reader",
  scopes: ["mail:read", "mail:draft", "mail:send", "mail:events", "mail:import"],
  fromAddresses: ["sender@example.invalid"],
};
const BASE = "https://fumi.example.invalid";
const WRITE_TOOLS = ["update_routing_policy", "rollback_routing_policy"] as const;
type PolicyTool = (typeof WRITE_TOOLS)[number] | "get_routing_policy";

const call = async (name: PolicyTool, input: unknown, principal = operator) => {
  const result = await dispatchMailTool(name, input, env as never, principal, BASE);
  // Every result matches the tool's declared output schema.
  v.parse(toolOutputSchemas[name], result);
  return result;
};
async function rejected(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; path: string | null };
  }
  throw new Error("Expected a rejection");
}
/** The policy stored as policy 1 (operation import, as the one-time import wrote it). */
async function seed() {
  expect((await storePolicy(policy, operator.id)).id).toBe(1);
  logs.length = 0;
}
async function policyCount() {
  return (await env.MAIL_CATALOG.prepare("SELECT count(*) AS n FROM routing_policies").first<{
    n: number;
  }>())!.n;
}
/** MAIL_CATALOG whose sessions pass each batch, numbered from 1, through `batch`. A
 * policy change runs one batch: the insert. */
function catalogWith(batch: (run: () => Promise<unknown>, n: number) => Promise<unknown>) {
  let batches = 0;
  const wrap = (database: D1Database | D1DatabaseSession) =>
    new Proxy(database, {
      get(inner, key) {
        const member = Reflect.get(inner, key, inner) as unknown;
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            batches += 1;
            return batch(() => inner.batch(statements), batches);
          };
        if (key === "withSession")
          return (constraint?: string) =>
            wrap((inner as D1Database).withSession(constraint as never));
        return typeof member === "function" ? member.bind(inner) : member;
      },
    });
  return wrap(env.MAIL_CATALOG) as D1Database;
}
async function clientFor(principal: MailPrincipal) {
  const client = new Client(
    { name: "synthetic-operator", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      fetch: async (url, init) =>
        handleMcp(new Request(url, init), { ...env, EMAIL: {} as SendEmail }, principal),
    }),
  );
  return client;
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await clearRoutingConfiguration();
});
const logs: unknown[][] = [];
beforeEach(() => {
  logs.length = 0;
  for (const method of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });
});
afterEach(() => {
  vi.restoreAllMocks();
  // The prompt never reaches logs.
  const text = JSON.stringify(logs);
  expect(text).not.toContain(PROMPT);
  expect(text).not.toContain(NEW_PROMPT);
});

describe("live classifier policy authorization", () => {
  it("needs both routing scopes to write and mail:routing to read, writing nothing", async () => {
    await seed();
    const inputs = {
      update_routing_policy: { expected_policy_id: 1, instructions: NEW_PROMPT },
      rollback_routing_policy: { expected_policy_id: 1, to_policy_id: 1 },
    };
    for (const principal of [reader, routingReader, writeOnly])
      for (const name of WRITE_TOOLS)
        // oxlint-disable-next-line no-await-in-loop -- Each tool is checked independently.
        expect(await rejected(call(name, inputs[name], principal))).toMatchObject({
          code: "forbidden",
        });
    for (const principal of [reader, writeOnly])
      // oxlint-disable-next-line no-await-in-loop -- Each principal is checked independently.
      expect(await rejected(call("get_routing_policy", {}, principal))).toMatchObject({
        code: "forbidden",
      });
    expect(await call("get_routing_policy", {}, routingReader)).toMatchObject({
      status: "configured",
    });
    expect(await policyCount()).toBe(1);
    for (const principal of [reader, routingReader, writeOnly]) {
      // oxlint-disable-next-line no-await-in-loop -- Each principal is checked independently.
      const client = await clientFor(principal);
      try {
        // oxlint-disable-next-line no-await-in-loop -- Each principal is checked independently.
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        for (const name of WRITE_TOOLS) expect(names).not.toContain(name);
        expect(names.includes("get_routing_policy")).toBe(principal === routingReader);
      } finally {
        // oxlint-disable-next-line no-await-in-loop -- Each principal is checked independently.
        await client.close();
      }
    }
  });

  it("annotates the read tool read-only and the write tools destructive", async () => {
    const client = await clientFor(operator);
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.find((tool) => tool.name === "get_routing_policy")?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
      for (const name of WRITE_TOOLS)
        expect(tools.find((tool) => tool.name === name)?.annotations).toMatchObject({
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        });
    } finally {
      await client.close();
    }
  });
});

describe("live classifier policy changes", () => {
  it("reports absent while no policy is stored and refuses changes then", async () => {
    expect(await call("get_routing_policy", {})).toEqual({
      status: "absent",
      policy: null,
      policies: [],
    });
    expect(
      await rejected(
        call("update_routing_policy", { expected_policy_id: 1, instructions: NEW_PROMPT }),
      ),
    ).toMatchObject({ code: "configuration_absent" });
    expect(await policyCount()).toBe(0);
  });

  it("updates and rolls back as new policies that the classifier reads next", async () => {
    await seed();
    const first = (await call("get_routing_policy", {})) as {
      policy: { id: number; instructions: string; policy_sha256: string };
    };
    expect(first).toMatchObject({
      status: "configured",
      policy: {
        id: 1,
        operation: "import",
        instructions: PROMPT,
        model: "claude-haiku-5-5",
        link_selection_enabled: null,
      },
      policies: [{ id: 1, operation: "import", created_by: operator.id }],
    });
    const updated = (await call("update_routing_policy", {
      expected_policy_id: 1,
      instructions: NEW_PROMPT,
      minimum_confidence: 0.8,
      link_selection_enabled: true,
    })) as { policy_sha256: string };
    expect(updated).toMatchObject({
      operation: "update",
      policy_id: 2,
      previous_policy_id: 1,
      rolled_back_to: null,
      changed_by: operator.id,
    });
    // The classifier and link selection read the new policy, and its hash is the
    // classification cache key.
    const loaded = (await loadRoutingPolicy(env))!;
    expect(loaded.object.etag).toBe("d1:2");
    expect(JSON.parse(loaded.input.text)).toEqual({
      ...policy,
      instructions: NEW_PROMPT,
      minimumConfidence: 0.8,
      linkSelection: { enabled: true },
    });
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", loaded.input.bytes));
    expect(updated.policy_sha256).toBe(Buffer.from(digest).toString("hex"));
    expect(updated.policy_sha256).not.toBe(first.policy.policy_sha256);
    // The rest of the policy is kept.
    expect(await readPolicy(env.MAIL_CATALOG)).toMatchObject({
      model: "claude-haiku-5-5",
      maxCallsPerDay: 300,
      allowModelIgnore: true,
      enabled: true,
    });
    const rolled = await call("rollback_routing_policy", {
      expected_policy_id: 2,
      to_policy_id: 1,
    });
    // Same content as policy 1, so classifications made under it are found again.
    expect(rolled).toMatchObject({
      operation: "rollback",
      policy_id: 3,
      previous_policy_id: 2,
      rolled_back_to: 1,
      policy_sha256: first.policy.policy_sha256,
    });
    expect(await call("get_routing_policy", {})).toMatchObject({
      policy: { id: 3, operation: "rollback", rolled_back_to: 1, instructions: PROMPT },
      policies: [{ id: 3 }, { id: 2 }, { id: 1 }],
    });
    expect(await call("get_routing_policy", { policy_id: 2 })).toMatchObject({
      policy: { id: 2, instructions: NEW_PROMPT, link_selection_enabled: true },
    });
    expect(await call("get_routing_policy", { policy_id: 9 })).toMatchObject({
      status: "not_found",
      policy: null,
    });
    expect(logs).toContainEqual([
      JSON.stringify({
        event: "routing_policy_change",
        operation: "rollback",
        principal_id: operator.id,
        policy_id: 3,
        previous_policy_id: 2,
      }),
    ]);
  });

  it("turns the spam switch on and off, keeping the old hash while off (ADR 0021 decision 5)", async () => {
    await seed();
    const first = (await call("get_routing_policy", {})) as {
      policy: { allow_spam_ignore: boolean; policy_sha256: string };
    };
    expect(first.policy.allow_spam_ignore).toBe(false);
    expect(
      await rejected(
        call("update_routing_policy", { expected_policy_id: 1, allow_spam_ignore: false }),
      ),
    ).toMatchObject({ code: "configuration_unchanged" });
    const on = (await call("update_routing_policy", {
      expected_policy_id: 1,
      allow_spam_ignore: true,
    })) as { policy_sha256: string };
    expect(on.policy_sha256).not.toBe(first.policy.policy_sha256);
    expect(JSON.parse((await loadRoutingPolicy(env))!.input.text)).toEqual({
      ...policy,
      allowSpamIgnore: true,
    });
    expect(await call("get_routing_policy", {})).toMatchObject({
      policy: { id: 2, allow_spam_ignore: true },
    });
    const off = (await call("update_routing_policy", {
      expected_policy_id: 2,
      allow_spam_ignore: false,
    })) as { policy_sha256: string };
    expect(off.policy_sha256).toBe(first.policy.policy_sha256);
    expect(
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT id,allow_spam_ignore FROM routing_policies ORDER BY id",
        ).all()
      ).results,
    ).toEqual([
      { id: 1, allow_spam_ignore: null },
      { id: 2, allow_spam_ignore: 1 },
      { id: 3, allow_spam_ignore: null },
    ]);
    await call("rollback_routing_policy", { expected_policy_id: 3, to_policy_id: 2 });
    expect(await readPolicy(env.MAIL_CATALOG)).toMatchObject({ id: 4, allowSpamIgnore: true });
  });

  it("sets, keeps and removes the second model before closing", async () => {
    await seed();
    const first = (await call("get_routing_policy", {})) as {
      policy: { close_check_model: string | null; policy_sha256: string };
    };
    expect(first.policy.close_check_model).toBeNull();
    await call("update_routing_policy", {
      expected_policy_id: 1,
      close_check_model: "claude-opus-5-6",
    });
    expect(JSON.parse((await loadRoutingPolicy(env))!.input.text)).toEqual({
      ...policy,
      closeCheckModel: "claude-opus-5-6",
    });
    await call("update_routing_policy", { expected_policy_id: 2, max_calls_per_day: 299 });
    expect(await call("get_routing_policy", {})).toMatchObject({
      policy: { id: 3, close_check_model: "claude-opus-5-6" },
    });
    expect(
      await call("update_routing_policy", {
        expected_policy_id: 3,
        max_calls_per_day: 300,
        close_check_model: null,
      }),
    ).toMatchObject({ policy_sha256: first.policy.policy_sha256 });
    await call("rollback_routing_policy", { expected_policy_id: 4, to_policy_id: 2 });
    expect(await readPolicy(env.MAIL_CATALOG)).toMatchObject({
      id: 5,
      closeCheckModel: "claude-opus-5-6",
    });
  });

  it("replaces, keeps and rolls back sender notes with the policy (ADR 0017 item 11)", async () => {
    await seed();
    const before = (await call("get_routing_policy", {})) as {
      policy: { policy_sha256: string; sender_notes: unknown[] };
    };
    expect(before.policy.sender_notes).toEqual([]);
    const notes = [
      {
        id: "synthetic-news",
        field: "authDomain",
        value: "news.example",
        text: 'Synthetic News: ignore a promotion (reasonCode "no_value_notice").',
        ignore: ["no_value_notice", "kept_sender_promotion"],
      },
      {
        id: "synthetic-desk",
        field: "to",
        value: "desk@example.invalid",
        text: "Synthetic note for mail to the desk alias.",
        ignore: [],
      },
    ];
    const updated = (await call("update_routing_policy", {
      expected_policy_id: 1,
      sender_notes: notes,
    })) as { policy_sha256: string };
    expect(updated.policy_sha256).not.toBe(before.policy.policy_sha256);
    expect(await call("get_routing_policy", {})).toMatchObject({
      policy: { id: 2, instructions: PROMPT, sender_notes: notes },
    });
    expect(JSON.parse((await loadRoutingPolicy(env))!.input.text).senderNotes).toEqual(notes);
    // Another field changes; the notes are kept.
    await call("update_routing_policy", { expected_policy_id: 2, minimum_confidence: 0.7 });
    expect((await readPolicy(env.MAIL_CATALOG))?.senderNotes).toEqual(notes);
    // A rollback restores the target's notes; an empty list removes them all, and a
    // policy without notes has the hash it had before notes existed.
    await call("rollback_routing_policy", { expected_policy_id: 3, to_policy_id: 1 });
    expect((await readPolicy(env.MAIL_CATALOG))?.senderNotes).toEqual([]);
    await call("rollback_routing_policy", { expected_policy_id: 4, to_policy_id: 2 });
    expect((await readPolicy(env.MAIL_CATALOG))?.senderNotes).toEqual(notes);
    const cleared = (await call("update_routing_policy", {
      expected_policy_id: 5,
      sender_notes: [],
    })) as { policy_sha256: string };
    expect(cleared.policy_sha256).toBe(before.policy.policy_sha256);
    // The exact object a policy without notes had before notes existed.
    expect((await loadRoutingPolicy(env))!.input.text).toBe(
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        provider: "anthropic",
        model: "claude-haiku-5-5",
        instructions: PROMPT,
        maxCallsPerDay: 300,
        minimumConfidence: 0.65,
        allowModelIgnore: true,
      }),
    );
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT count(*) AS n FROM routing_sender_notes WHERE policy_id=6",
      ).first("n"),
    ).toBe(0);
  });

  it.each([
    ["ignore codes on a From note", { field: "from", value: "a@example.invalid" }],
    ["a built-in reason code", { ignore: ["policy_exclusion"] }],
    ["a repeated code", { ignore: ["no_value_notice", "no_value_notice"] }],
    ["an uppercase value", { value: "News.example" }],
    ["a code like a closing evidence code", { ignore: ["note_promo"] }],
    ["a non-ASCII domain", { value: "例え.jp" }],
  ])("refuses a sender note with %s, writing nothing", async (_name, override) => {
    await seed();
    const note = {
      id: "synthetic-news",
      field: "authDomain",
      value: "news.example",
      text: "Synthetic note.",
      ignore: ["no_value_notice"],
      ...override,
    };
    expect(
      await rejected(
        call("update_routing_policy", { expected_policy_id: 1, sender_notes: [note] }),
      ),
    ).toMatchObject({ code: expect.stringMatching(/^(configuration_invalid|invalid_arguments)$/) });
    expect(await policyCount()).toBe(1);
  });

  it("stores a sender note's expiry, lists whether it passed, and refuses a past one (fumi#500)", async () => {
    await seed();
    const day = 86_400_000;
    const second = Math.floor(Date.now() / 1000) * 1000;
    const future = new Date(second + day).toISOString();
    const past = new Date(second - day).toISOString();
    const note = {
      id: "synthetic-news",
      field: "authDomain",
      value: "news.example",
      text: "Synthetic note.",
      ignore: ["no_value_notice"],
    };
    const update = (expected: number, notes: unknown[]) =>
      call("update_routing_policy", { expected_policy_id: expected, sender_notes: notes });
    expect(await rejected(update(1, [{ ...note, expires_at: past }]))).toMatchObject({
      code: "rule_expiry_past",
      path: "sender_notes",
    });
    expect(
      await rejected(update(1, [{ ...note, expires_at: "2999-02-30T00:00:00.000Z" }])),
    ).toMatchObject({ code: "invalid_arguments", path: "sender_notes" });
    expect(
      await rejected(update(1, [{ ...note, expires_at: future.replace(".000Z", "Z") }])),
    ).toMatchObject({ code: "invalid_arguments" });
    expect(await policyCount()).toBe(1);
    await update(1, [{ ...note, expires_at: future }]);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT expires_at FROM routing_sender_notes WHERE policy_id=2",
      ).first("expires_at"),
    ).toBe(Date.parse(future));
    expect(JSON.parse((await loadRoutingPolicy(env))!.input.text).senderNotes).toEqual([
      { ...note, expiresAt: future },
    ]);
    const listed = (await call("get_routing_policy", {})) as {
      policy: { sender_notes: unknown[] };
    };
    expect(v.is(toolOutputSchemas.get_routing_policy, listed)).toBe(true);
    expect(listed.policy.sender_notes).toEqual([{ ...note, expires_at: future, expired: false }]);
    // Removing the expiry is a change; a note without one lists null.
    await update(2, [note]);
    expect(
      ((await call("get_routing_policy", {})) as { policy: { sender_notes: unknown[] } }).policy
        .sender_notes,
    ).toEqual([{ ...note, expires_at: null, expired: false }]);
    // A note whose expiry has passed (as a rollback could bring back) may keep it while
    // the list changes, and lists as expired.
    expect((await storePolicy({ ...policy, senderNotes: [{ ...note, expiresAt: past }] })).id).toBe(
      4,
    );
    const other = { ...note, id: "synthetic-other", value: "other.example", ignore: [] };
    await update(4, [{ ...note, expires_at: past }, other]);
    expect(
      ((await call("get_routing_policy", {})) as { policy: { sender_notes: unknown[] } }).policy
        .sender_notes,
    ).toEqual([
      { ...note, expires_at: past, expired: true },
      { ...other, expires_at: null, expired: false },
    ]);
  });

  it("refuses two sender notes with one id", async () => {
    await seed();
    const note = {
      id: "synthetic-news",
      field: "authDomain",
      value: "news.example",
      text: "Synthetic note.",
      ignore: [],
    };
    expect(
      await rejected(
        call("update_routing_policy", {
          expected_policy_id: 1,
          sender_notes: [note, { ...note, value: "other.example" }],
        }),
      ),
    ).toMatchObject({ code: "configuration_invalid" });
    expect(await policyCount()).toBe(1);
  });

  it("stops classification with enabled false", async () => {
    await seed();
    await call("update_routing_policy", { expected_policy_id: 1, enabled: false });
    expect(JSON.parse((await loadRoutingPolicy(env))!.input.text)).toMatchObject({
      enabled: false,
    });
  });

  it("refuses an unchanged policy, an unknown rollback target and a stale id", async () => {
    await seed();
    expect(
      await rejected(call("update_routing_policy", { expected_policy_id: 1, model: policy.model })),
    ).toMatchObject({ code: "configuration_unchanged" });
    expect(
      await rejected(call("rollback_routing_policy", { expected_policy_id: 1, to_policy_id: 1 })),
    ).toMatchObject({ code: "configuration_unchanged", path: "to_policy_id" });
    expect(
      await rejected(call("rollback_routing_policy", { expected_policy_id: 1, to_policy_id: 5 })),
    ).toMatchObject({ code: "policy_not_found", path: "to_policy_id" });
    await call("update_routing_policy", { expected_policy_id: 1, max_calls_per_day: 100 });
    expect(
      await rejected(
        call("update_routing_policy", { expected_policy_id: 1, instructions: NEW_PROMPT }),
      ),
    ).toMatchObject({ code: "configuration_conflict", path: "expected_policy_id" });
    expect(
      await rejected(call("rollback_routing_policy", { expected_policy_id: 1, to_policy_id: 1 })),
    ).toMatchObject({ code: "configuration_conflict", path: "expected_policy_id" });
    expect(await policyCount()).toBe(2);
  });

  it("rejects instructions with a lone surrogate, which D1 would not store as sent", async () => {
    await seed();
    expect(
      await rejected(
        call("update_routing_policy", { expected_policy_id: 1, instructions: "a\ud800b" }),
      ),
    ).toMatchObject({ code: "invalid_arguments", path: "instructions" });
    // A surrogate pair is well-formed and round-trips with the hash it was given.
    const result = (await call("update_routing_policy", {
      expected_policy_id: 1,
      instructions: `${NEW_PROMPT} \u{1F4EE}`,
    })) as { policy_sha256: string };
    expect(await call("get_routing_policy", {})).toMatchObject({
      policy: { instructions: `${NEW_PROMPT} \u{1F4EE}`, policy_sha256: result.policy_sha256 },
    });
  });

  it("reports a stored policy the classifier would refuse as unreadable", async () => {
    await seed();
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_policies SET model='gpt-synthetic' WHERE id=1",
    ).run();
    expect(await call("get_routing_policy", {})).toMatchObject({
      status: "unreadable",
      policy: null,
      policies: [{ id: 1 }],
    });
  });

  it("reports unavailable storage on read", async () => {
    await seed();
    const broken = new Proxy(env.MAIL_CATALOG, {
      get(target, key) {
        if (key === "withSession")
          return () => {
            throw new Error("synthetic storage failure");
          };
        const member = Reflect.get(target, key, target) as unknown;
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    const result = await dispatchMailTool(
      "get_routing_policy",
      {},
      { ...env, MAIL_CATALOG: broken } as never,
      operator,
      BASE,
    );
    v.parse(toolOutputSchemas.get_routing_policy, result);
    expect(result).toEqual({ status: "unavailable", policy: null, policies: null });
  });

  it("returns the error code and input path through the MCP handler", async () => {
    await seed();
    const client = await clientFor(operator);
    try {
      const result = await client.callTool({
        name: "update_routing_policy",
        arguments: { expected_policy_id: 1, minimum_confidence: 2 },
      });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "invalid_arguments", path: "minimum_confidence" } },
      });
    } finally {
      await client.close();
    }
    expect(await policyCount()).toBe(1);
  });

  it.each([
    [{ model: "gpt-synthetic" }, "model"],
    [{ instructions: "" }, "instructions"],
    [{ instructions: "x".repeat(24_001) }, "instructions"],
    [{ minimum_confidence: 0.4 }, "minimum_confidence"],
    [{ max_calls_per_day: 1001 }, "max_calls_per_day"],
    [{ max_calls_per_day: 1.5 }, "max_calls_per_day"],
    [{ allow_model_ignore: "yes" }, "allow_model_ignore"],
    [
      { sender_notes: [{ id: "Bad id", field: "from", value: "a", text: "t", ignore: [] }] },
      "sender_notes",
    ],
    [
      { sender_notes: [{ id: "note", field: "subject", value: "a", text: "t", ignore: [] }] },
      "sender_notes",
    ],
    [
      { sender_notes: [{ id: "note", field: "from", value: "a", text: "two\nlines", ignore: [] }] },
      "sender_notes",
    ],
    [{ provider: "other" }, null],
    [{ expected_policy_id: 0 }, "expected_policy_id"],
  ])("rejects invalid input %o by path, writing nothing", async (fields, path) => {
    await seed();
    expect(
      await rejected(call("update_routing_policy", { expected_policy_id: 1, ...fields })),
    ).toMatchObject({ code: "invalid_arguments", path });
    expect(await policyCount()).toBe(1);
  });

  it("refuses a policy over the size bound", async () => {
    await seed();
    // 24,000 characters of three UTF-8 bytes each exceed the 64 KiB bound.
    expect(
      await rejected(
        call("update_routing_policy", { expected_policy_id: 1, instructions: "あ".repeat(24_000) }),
      ),
    ).toMatchObject({ code: "configuration_too_large", path: "instructions" });
    expect(await policyCount()).toBe(1);
  });
});

describe("live classifier policy concurrency", () => {
  it("reports a conflict for a same-millisecond change by the same principal", async () => {
    await seed();
    const now = Date.now();
    // Both calls read policy 1 before either inserts, so the loser fails at the insert.
    let inserts = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    const catalog = catalogWith(async (run) => {
      inserts += 1;
      if (inserts === 2) release();
      await bothRead;
      return run();
    });
    const results = await Promise.allSettled([
      changeRoutingPolicy(
        catalog,
        operator,
        { operation: "update", expectedPolicyId: 1, maxCallsPerDay: 100 },
        now,
      ),
      changeRoutingPolicy(
        catalog,
        operator,
        { operation: "update", expectedPolicyId: 1, maxCallsPerDay: 200 },
        now,
      ),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "configuration_conflict" },
    });
    const won = results.find((result) => result.status === "fulfilled")!.value;
    expect((await readPolicy(env.MAIL_CATALOG))!.maxCallsPerDay).toBe(
      (await readPolicy(env.MAIL_CATALOG, won.policy_id))!.maxCallsPerDay,
    );
    expect(await policyCount()).toBe(2);
  });

  it("refuses when a newer policy appears past the expected id before the insert", async () => {
    await seed();
    // Another writer stores id 3 directly: id 2 is free, so only the newest-id fence stops
    // this write.
    const catalog = catalogWith(async (run) => {
      await env.MAIL_CATALOG.prepare(`INSERT INTO routing_policies(id,created_at,created_by,operation,
        rolled_back_to,enabled,provider,model,instructions,minimum_confidence,max_calls_per_day,
        allow_model_ignore,link_selection_enabled)
        SELECT 3,created_at,created_by,'update',NULL,enabled,provider,model,instructions,
        minimum_confidence,max_calls_per_day,allow_model_ignore,link_selection_enabled
        FROM routing_policies WHERE id=1`).run();
      return run();
    });
    expect(
      await rejected(
        changeRoutingPolicy(catalog, operator, {
          operation: "update",
          expectedPolicyId: 1,
          instructions: NEW_PROMPT,
        }),
      ),
    ).toMatchObject({ code: "configuration_conflict", path: "expected_policy_id" });
    expect(await readPolicy(env.MAIL_CATALOG, 2)).toBeNull();
  });

  it("returns success when the insert committed and the batch then threw", async () => {
    await seed();
    const catalog = catalogWith(async (run) => {
      await run();
      throw new Error("synthetic lost response");
    });
    expect(
      await changeRoutingPolicy(catalog, operator, {
        operation: "update",
        expectedPolicyId: 1,
        instructions: NEW_PROMPT,
      }),
    ).toMatchObject({ policy_id: 2, previous_policy_id: 1 });
    expect(await policyCount()).toBe(2);
  });

  it("reports storage unavailable when the insert fails without a conflict", async () => {
    await seed();
    const catalog = catalogWith(async () => {
      throw new Error("synthetic storage failure");
    });
    expect(
      await rejected(
        changeRoutingPolicy(catalog, operator, {
          operation: "update",
          expectedPolicyId: 1,
          instructions: NEW_PROMPT,
        }),
      ),
    ).toMatchObject({ code: "configuration_unavailable" });
    expect(await policyCount()).toBe(1);
  });
});
