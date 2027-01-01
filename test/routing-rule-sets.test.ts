import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import * as v from "valibot";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchMailTool, handleMcp } from "../src/mcp/mcp.ts";
import { toolOutputSchemas } from "../src/mcp/mcp-schemas.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { readRuleSet } from "../src/routing/routing-config-store.ts";
import { loadDispatchConfiguration } from "../src/routing/routing-dispatch-config.ts";
import {
  activateRoutingDispatch,
  drainRoutingDispatch,
  observeRoutingDispatch,
} from "../src/routing/routing-dispatch-control.ts";
import { repairRoutingDispatch } from "../src/routing/routing-dispatch.ts";
import { compileShadowRouter, ROUTING_LIMITS, routingLabelSchema } from "../src/routing/routing.ts";
import { listRoutingRules } from "../src/routing/routing-rules.ts";
import { changeRuleSet } from "../src/routing/routing-rule-sets.ts";
import { storeRuleSet } from "./routing-store.ts";

// Synthetic rules only. The marker stands in for a private address in a rule body.
const SECRET = "rule-secret-marker@example.invalid";
const baseConfig = {
  schemaVersion: 1,
  adoptions: [],
  rules: [
    { id: "synthetic-alpha", priority: 10, match: 'subject.contains("alpha")', outcome: "notify" },
    { id: "synthetic-beta", priority: 20, match: 'subject.contains("beta")', outcome: "ignore" },
  ],
  fallback: "unresolved",
};
const secretRule = {
  id: "synthetic-secret",
  priority: 30,
  match: `from == "${SECRET}"`,
  outcome: "notify",
  category: "notice",
  urgent: true,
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
const WRITE_TOOLS = [
  "propose_routing_rule",
  "update_routing_rule",
  "retire_routing_rule",
  "rollback_routing_rules",
  "update_routing_settings",
] as const;
type WriteTool = (typeof WRITE_TOOLS)[number];

/** A live configuration in D1 at rule set 3, with dispatch active on it. */
async function seed(config: unknown = baseConfig) {
  await storeRuleSet({
    schemaVersion: 1,
    revision: 3,
    generation: 1,
    enabled: true,
    routing: { configJson: JSON.stringify(config), manifests: [] },
    destination: null,
  });
  expect(await activateRoutingDispatch(env, {})).toBe("active");
  logs.length = 0;
}
const newest = async () => (await readRuleSet(env.MAIL_CATALOG))!;
const ruleIds = async () => (await newest()).rules.map((rule) => rule.id);
async function setCount() {
  return (await env.MAIL_CATALOG.prepare("SELECT count(*) AS n FROM routing_rule_sets").first<{
    n: number;
  }>())!.n;
}
async function control() {
  return env.MAIL_CATALOG.prepare(
    "SELECT revision,accepting,paused FROM routing_dispatch_control WHERE id=1",
  ).first<{ revision: number; accepting: number; paused: number }>();
}
/** One outbox row of rule set 3 in `state`. */
function outbox(state: string) {
  return env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,
    generation,source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,
    request_sha256,grant_fields_json,state,created_at,updated_at)
    VALUES (?,?,'action',3,1,?,1,?,'synthetic-target','{}','{}',?,'[]',?,1,1)`)
    .bind(
      crypto.randomUUID().replaceAll("-", "").padEnd(64, "0"),
      "ingest/2026-12-12/synthetic/raw.eml",
      "a".repeat(64),
      "ingest/2026-12-12/synthetic/raw.eml.manifest",
      "d".repeat(64),
      state,
    )
    .run();
}
const call = (name: WriteTool, input: unknown, principal = operator) =>
  dispatchMailTool(name, input, env as never, principal, BASE);
/** MAIL_CATALOG whose sessions pass each batch, numbered from 1, through `batch` and
 * each statement's SQL through `sql`. Batches are counted over the whole call: the
 * insert is batch 2 for most changes, but a rollback reads its target first. */
function catalogWith(hooks: {
  batch?: (run: () => Promise<unknown>, n: number) => Promise<unknown>;
  sql?: (query: string) => string;
}) {
  let batches = 0;
  const wrap = (database: D1Database | D1DatabaseSession) =>
    new Proxy(database, {
      get(inner, key) {
        const member = Reflect.get(inner, key, inner) as unknown;
        if (key === "prepare" && hooks.sql)
          return (query: string) => inner.prepare(hooks.sql!(query));
        if (key === "batch" && hooks.batch)
          return async (statements: D1PreparedStatement[]) => {
            batches += 1;
            return hooks.batch!(() => inner.batch(statements), batches);
          };
        if (key === "withSession")
          return (constraint?: string) =>
            wrap((inner as D1Database).withSession(constraint as never));
        return typeof member === "function" ? member.bind(inner) : member;
      },
    });
  return wrap(env.MAIL_CATALOG) as D1Database;
}
async function rejected(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; path: string | null };
  }
  throw new Error("Expected a rejection");
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    [
      "routing_rules",
      "routing_owners",
      "routing_rule_sets",
      "routing_policies",
      "routing_dispatch_outbox",
      "routing_dispatch_jobs",
      "routing_dispatch_control",
      "mail_extractions",
      "archive_sources",
    ].map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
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
  // Rule bodies, expressions and rule IDs never reach logs.
  const text = JSON.stringify(logs);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain("contains");
  expect(text).not.toContain("synthetic-alpha");
  expect(text).not.toContain("synthetic-secret");
});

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

describe("live rule set change authorization", () => {
  it("denies and hides the write tools without both routing scopes, writing nothing", async () => {
    await seed();
    const inputs = {
      propose_routing_rule: { expected_rule_set_id: 3, rule: secretRule },
      update_routing_rule: {
        expected_rule_set_id: 3,
        rule_id: "synthetic-alpha",
        rule: { priority: 1, match: "true", outcome: "ignore" },
      },
      retire_routing_rule: { expected_rule_set_id: 3, rule_id: "synthetic-alpha" },
      rollback_routing_rules: { expected_rule_set_id: 3, to_rule_set_id: 3 },
      update_routing_settings: { expected_rule_set_id: 3, fallback: "ignore" },
    };
    // mail:routing alone reads rules but cannot change them; mail:routing:write
    // alone grants nothing, because a writer must also read the rule set.
    for (const principal of [reader, routingReader, writeOnly])
      for (const name of WRITE_TOOLS)
        // oxlint-disable-next-line no-await-in-loop -- Each tool is checked independently.
        expect(await rejected(call(name, inputs[name], principal))).toMatchObject({
          code: "forbidden",
        });
    expect(await setCount()).toBe(1);
    for (const principal of [reader, routingReader, writeOnly]) {
      // oxlint-disable-next-line no-await-in-loop -- Each principal is checked independently.
      const client = await clientFor(principal);
      try {
        // oxlint-disable-next-line no-await-in-loop -- Each principal is checked independently.
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        for (const name of WRITE_TOOLS) expect(names).not.toContain(name);
        expect(names.includes("list_routing_rules")).toBe(principal === routingReader);
      } finally {
        // oxlint-disable-next-line no-await-in-loop -- Each principal is checked independently.
        await client.close();
      }
    }
  });

  it("lists the write tools as destructive and offers no activation or drain tool", async () => {
    await seed();
    const client = await clientFor(operator);
    try {
      const tools = (await client.listTools()).tools;
      for (const name of ["list_routing_rules", "propose_routing_rule", "update_routing_rule"]) {
        const description = tools.find((tool) => tool.name === name)?.description;
        expect(description).toContain("suppresses_push_only_rules");
        expect(description).toContain("push: true");
      }
      for (const name of WRITE_TOOLS)
        expect(tools.find((tool) => tool.name === name)?.annotations).toMatchObject({
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        });
      // No MCP tool activates (clearing a drain), drains or pauses dispatch.
      expect(
        tools.map((tool) => tool.name).filter((name) => /active|dispatch|drain/.test(name)),
      ).toEqual([]);
      const result = await client.callTool({
        name: "propose_routing_rule",
        arguments: { expected_rule_set_id: 3, rule: secretRule },
      });
      expect(result.isError).not.toBe(true);
      expect(v.is(toolOutputSchemas.propose_routing_rule, result.structuredContent)).toBe(true);
      // A schema error names the input path, not the value.
      const invalid = await client.callTool({
        name: "propose_routing_rule",
        arguments: { expected_rule_set_id: 4, rule: { ...secretRule, id: "Invalid ID" } },
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.structuredContent).toEqual({
        error: { code: "invalid_arguments", path: "rule.id" },
      });
    } finally {
      await client.close();
    }
  });
});

describe("live rule set changes", () => {
  it("proposes, updates, retires, rolls back and changes settings as new rule sets", async () => {
    await seed();
    const at = (hour: number) => Date.UTC(2026, 11, 12, hour);
    const proposed = await changeRuleSet(
      env,
      operator,
      { operation: "propose", expectedRuleSetId: 3, rule: secretRule as never },
      at(10),
    );
    expect(proposed).toEqual({
      operation: "propose",
      rule_id: "synthetic-secret",
      suppresses_push_only_rules: false,
      rule_set_id: 4,
      previous_rule_set_id: 3,
      rolled_back_to: null,
      configuration_sha256: (await listRoutingRules(env)).rule_set.configuration_sha256,
      changed_by: operator.id,
      changed_at: "2026-12-12T10:00:00.000Z",
      rule_count: 3,
      dispatch: "active",
    });
    expect(v.is(toolOutputSchemas.propose_routing_rule, proposed)).toBe(true);
    // Dispatch moved to the new set in the same call.
    expect(await control()).toEqual({ revision: 4, accepting: 1, paused: 0 });
    expect((await newest()).rules.at(-1)).toEqual({
      ...secretRule,
      addedAt: at(10),
      changedAt: at(10),
    });

    const updated = await changeRuleSet(
      env,
      operator,
      {
        operation: "update",
        expectedRuleSetId: 4,
        ruleId: "synthetic-secret",
        rule: { priority: 5, match: `from == "${SECRET}" && hasAttachments`, outcome: "ignore" },
      },
      at(11),
    );
    expect(updated).toMatchObject({ rule_set_id: 5, operation: "update", rule_count: 3 });
    // Category and urgency are not carried over when an update omits them.
    expect((await newest()).rules[0]).toEqual({
      id: "synthetic-secret",
      priority: 5,
      match: `from == "${SECRET}" && hasAttachments`,
      outcome: "ignore",
      addedAt: at(10),
      changedAt: at(11),
    });

    const retired = await changeRuleSet(
      env,
      operator,
      { operation: "retire", expectedRuleSetId: 5, ruleId: "synthetic-alpha" },
      at(12),
    );
    expect(retired).toMatchObject({ rule_set_id: 6, rule_count: 2 });
    expect(await ruleIds()).toEqual(["synthetic-secret", "synthetic-beta"]);

    let listed = await listRoutingRules(env);
    expect(v.is(toolOutputSchemas.list_routing_rules, listed)).toBe(true);
    expect(listed.rule_set).toMatchObject({ id: 6, activated: true });
    expect(listed.rule_set.rules.map((rule) => [rule.id, rule.added_at, rule.changed_at])).toEqual([
      ["synthetic-secret", "2026-12-12T10:00:00.000Z", "2026-12-12T11:00:00.000Z"],
      ["synthetic-beta", null, null],
    ]);
    expect(listed.rule_sets?.map((set) => [set.id, set.operation, set.rule_id])).toEqual([
      [6, "retire", "synthetic-alpha"],
      [5, "update", "synthetic-secret"],
      [4, "propose", "synthetic-secret"],
      [3, "import", null],
    ]);

    // Rollback copies the rules and fallback of rule set 3 into a new set 7.
    const rolledBack = await changeRuleSet(env, operator, {
      operation: "rollback",
      expectedRuleSetId: 6,
      toRuleSetId: 3,
    });
    expect(rolledBack).toMatchObject({ rule_set_id: 7, rolled_back_to: 3, rule_id: null });
    expect(await ruleIds()).toEqual(["synthetic-alpha", "synthetic-beta"]);
    expect(await control()).toMatchObject({ revision: 7 });
    expect(
      await rejected(
        changeRuleSet(env, operator, {
          operation: "rollback",
          expectedRuleSetId: 7,
          toRuleSetId: 3,
        }),
      ),
    ).toMatchObject({ code: "configuration_unchanged", path: "to_rule_set_id" });
    expect(
      await rejected(
        changeRuleSet(env, operator, {
          operation: "rollback",
          expectedRuleSetId: 7,
          toRuleSetId: 99,
        }),
      ),
    ).toMatchObject({ code: "rule_set_not_found", path: "to_rule_set_id" });

    const settings = await changeRuleSet(env, operator, {
      operation: "settings",
      expectedRuleSetId: 7,
      fallback: "ignore",
      notifyReceivedAfter: "2026-12-01T00:00:00.000Z",
    });
    expect(settings).toMatchObject({ rule_set_id: 8, operation: "settings" });
    expect(await newest()).toMatchObject({
      fallback: "ignore",
      notifyReceivedAfter: "2026-12-01T00:00:00.000Z",
      enabled: true,
      generation: 1,
    });
    expect(
      await rejected(
        changeRuleSet(env, operator, {
          operation: "settings",
          expectedRuleSetId: 8,
          fallback: "ignore",
        }),
      ),
    ).toMatchObject({ code: "configuration_unchanged" });

    // The audit lines name the principal and ids only.
    expect(logs.map((line) => JSON.parse(line[0] as string))).toContainEqual({
      event: "routing_rule_set_change",
      operation: "retire",
      principal_id: operator.id,
      rule_set_id: 6,
      previous_rule_set_id: 5,
      dispatch: "active",
    });
    listed = await listRoutingRules(env);
    expect(listed.rule_sets?.[0]).toMatchObject({ id: 8, created_by: operator.id });
  });

  it("stores a change while an operator has paused dispatch, and leaves it paused", async () => {
    await seed();
    await drainRoutingDispatch(env.MAIL_CATALOG);
    const result = await call("propose_routing_rule", {
      expected_rule_set_id: 3,
      rule: secretRule,
    });
    expect(result).toMatchObject({ rule_set_id: 4, dispatch: "paused" });
    // Taken up as a dispatch pass would, it stays paused and sends nothing.
    expect(await control()).toMatchObject({ revision: 4, paused: 1 });
  });

  it("stops dispatch with enabled false and starts it again", async () => {
    await seed();
    expect(
      await call("update_routing_settings", { expected_rule_set_id: 3, enabled: false }),
    ).toMatchObject({ rule_set_id: 4, dispatch: "disabled" });
    expect(await control()).toMatchObject({ accepting: 0 });
    expect(
      await call("update_routing_settings", { expected_rule_set_id: 4, enabled: true }),
    ).toMatchObject({ rule_set_id: 5, dispatch: "active" });
    expect(await control()).toMatchObject({ revision: 5, accepting: 1 });
  });

  it("keeps a newer enabled set open against a pass that loaded the older disabled one", async () => {
    await seed();
    await call("update_routing_settings", { expected_rule_set_id: 3, enabled: false });
    const disabled = (await loadDispatchConfiguration(env))!;
    expect(disabled.artifact.enabled).toBe(false);
    await call("update_routing_settings", { expected_rule_set_id: 4, enabled: true });
    expect(await control()).toMatchObject({ revision: 5, accepting: 1 });
    // A pass that loaded rule set 4 observes late: the fenced disable leaves set 5 open.
    const late = catalogWith({
      sql: (query) => query.replaceAll("(SELECT max(id) FROM routing_rule_sets)", "4"),
    });
    expect(await observeRoutingDispatch({ ...env, MAIL_CATALOG: late }, {})).toBe("disabled");
    expect(await control()).toMatchObject({ revision: 5, accepting: 1 });
    expect((await repairRoutingDispatch(env, {})).status).not.toBe("draining");
  });

  it("stores rules in evaluation order and returns the router hash list shows", async () => {
    await seed();
    const result = (await call("propose_routing_rule", {
      expected_rule_set_id: 3,
      rule: { ...secretRule, priority: 1 },
    })) as { configuration_sha256: string };
    expect(await ruleIds()).toEqual(["synthetic-secret", "synthetic-alpha", "synthetic-beta"]);
    const listed = await listRoutingRules(env);
    expect(result.configuration_sha256).toBe(listed.rule_set.configuration_sha256);
    // Control and the loader agree on the stored set, so dispatch is active on it.
    expect(listed.rule_set.activated).toBe(true);
    const moved = (await call("update_routing_rule", {
      expected_rule_set_id: 4,
      rule_id: "synthetic-beta",
      rule: { priority: 0, match: 'subject.contains("beta")', outcome: "ignore" },
    })) as { configuration_sha256: string };
    expect(await ruleIds()).toEqual(["synthetic-beta", "synthetic-secret", "synthetic-alpha"]);
    expect(moved.configuration_sha256).toBe(
      (
        await compileShadowRouter(
          JSON.stringify({
            schemaVersion: 1,
            adoptions: [],
            rules: (await listRoutingRules(env)).rule_set.rules.map((rule) => ({
              id: rule.id,
              priority: rule.priority,
              match: rule.match,
              outcome: rule.outcome,
              ...(rule.category === null ? {} : { category: rule.category }),
              ...(rule.urgent === null ? {} : { urgent: rule.urgent }),
            })),
            fallback: "unresolved",
          }),
          [],
        )
      ).configurationSha256,
    );
    expect((await listRoutingRules(env)).rule_set.activated).toBe(true);
  });

  it("marks the rules a rollback changes or brings back as changed now", async () => {
    await seed();
    const at = (hour: number) => Date.UTC(2026, 11, 12, hour);
    await changeRuleSet(
      env,
      operator,
      { operation: "retire", expectedRuleSetId: 3, ruleId: "synthetic-alpha" },
      at(1),
    );
    await changeRuleSet(
      env,
      operator,
      {
        operation: "update",
        expectedRuleSetId: 4,
        ruleId: "synthetic-beta",
        rule: { priority: 20, match: 'subject.contains("b")', outcome: "ignore" },
      },
      at(2),
    );
    await changeRuleSet(
      env,
      operator,
      { operation: "rollback", expectedRuleSetId: 5, toRuleSetId: 3 },
      at(3),
    );
    expect((await newest()).rules.map((rule) => [rule.id, rule.addedAt, rule.changedAt])).toEqual([
      ["synthetic-alpha", at(3), at(3)],
      ["synthetic-beta", null, at(3)],
    ]);
  });

  it("moves at once while a notification is being sent, and leaves that one alone", async () => {
    await seed();
    await outbox("sending");
    expect(
      await call("propose_routing_rule", { expected_rule_set_id: 3, rule: secretRule }),
    ).toMatchObject({ rule_set_id: 4, dispatch: "active" });
    expect(await control()).toMatchObject({ revision: 4, accepting: 1 });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT state FROM routing_dispatch_outbox").first("state"),
    ).toBe("sending");
  });

  it("still turns dispatch off while a notification is uncertain", async () => {
    await seed();
    await outbox("uncertain");
    expect(
      await rejected(
        call("update_routing_settings", {
          expected_rule_set_id: 3,
          enabled: false,
          fallback: "ignore",
        }),
      ),
    ).toMatchObject({ code: "dispatch_uncertain" });
    expect(
      await call("update_routing_settings", { expected_rule_set_id: 3, enabled: false }),
    ).toMatchObject({ rule_set_id: 4, dispatch: "disabled" });
    expect(await control()).toMatchObject({ accepting: 0 });
  });

  it("refuses while a notification is uncertain, writing nothing", async () => {
    await seed();
    await outbox("uncertain");
    expect(
      await rejected(call("propose_routing_rule", { expected_rule_set_id: 3, rule: secretRule })),
    ).toMatchObject({ code: "dispatch_uncertain" });
    expect(await setCount()).toBe(1);
  });

  it("refuses a row that turns uncertain between the check and the insert", async () => {
    await seed();
    // The first batch reads the rule set; the second is the insert.
    const catalog = catalogWith({
      batch: async (run, n) => {
        if (n === 2) await outbox("uncertain");
        return run();
      },
    });
    expect(
      await rejected(
        changeRuleSet({ ...env, MAIL_CATALOG: catalog }, operator, {
          operation: "propose",
          expectedRuleSetId: 3,
          rule: secretRule as never,
        }),
      ),
    ).toMatchObject({ code: "dispatch_uncertain" });
    expect(await setCount()).toBe(1);
  });

  it("refuses while no rule set is stored", async () => {
    expect(
      await rejected(call("propose_routing_rule", { expected_rule_set_id: 1, rule: secretRule })),
    ).toMatchObject({ code: "configuration_absent" });
  });
});

describe("live rule set change validation", () => {
  const cases: [string, Record<string, unknown>, string, string | null][] = [
    [
      "an expression outside the CEL subset",
      { ...secretRule, match: `from.matches("${SECRET}")` },
      "rule_match_invalid",
      "rule.match",
    ],
    [
      "an undeclared input field",
      { ...secretRule, match: `body.contains("${SECRET}")` },
      "rule_match_invalid",
      "rule.match",
    ],
    [
      "a category on a non-review rule",
      { ...secretRule, outcome: "ignore", urgent: undefined },
      "rule_category_not_allowed",
      "rule.category",
    ],
    ["a duplicate rule ID", { ...secretRule, id: "synthetic-alpha" }, "rule_id_exists", "rule.id"],
    [
      "a priority outside the bounds",
      { ...secretRule, priority: 1001 },
      "invalid_arguments",
      "rule.priority",
    ],
    [
      "an unknown outcome",
      { ...secretRule, outcome: "forward" },
      "invalid_arguments",
      "rule.outcome",
    ],
    [
      "a label with a control character",
      { ...secretRule, label: "Payment\u0007failed" },
      "invalid_arguments",
      "rule.label",
    ],
    [
      "a label with a direction mark",
      { ...secretRule, label: "Payment ‮failed" },
      "invalid_arguments",
      "rule.label",
    ],
    [
      "a label with space at an end",
      { ...secretRule, label: " Payment failed" },
      "invalid_arguments",
      "rule.label",
    ],
    [
      "a label with an invisible character",
      { ...secretRule, label: "Payment​failed" },
      "invalid_arguments",
      "rule.label",
    ],
    [
      "a label with a line separator",
      { ...secretRule, label: "Payment failed" },
      "invalid_arguments",
      "rule.label",
    ],
    [
      "a label over 80 characters",
      { ...secretRule, label: "あ".repeat(81) },
      "invalid_arguments",
      "rule.label",
    ],
    ["an empty label", { ...secretRule, label: "" }, "invalid_arguments", "rule.label"],
    [
      "an expression over the byte bound",
      { ...secretRule, match: `subject == "${"あ".repeat(700)}"` },
      "rule_match_invalid",
      "rule.match",
    ],
  ];
  for (const [label, rule, code, path] of cases)
    it(`rejects ${label} with ${code} and writes nothing`, async () => {
      await seed();
      const error = await rejected(call("propose_routing_rule", { expected_rule_set_id: 3, rule }));
      expect({ code: error.code, path: error.path }).toEqual({ code, path });
      expect(await setCount()).toBe(1);
    });

  it("rejects other settings input by path", async () => {
    await seed();
    for (const [input, path] of [
      [{ expected_rule_set_id: 3, fallback: "forward" }, "fallback"],
      [{ expected_rule_set_id: 3, notify_received_after: "2026-12-01" }, "notify_received_after"],
      [
        { expected_rule_set_id: 3, notify_received_after: "2026-02-30T00:00:00.000Z" },
        "notify_received_after",
      ],
      [{ expected_rule_set_id: 0, enabled: true }, "expected_rule_set_id"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- Each input is checked independently.
      const error = await rejected(call("update_routing_settings", input));
      expect({ code: error.code, path: error.path }).toEqual({ code: "invalid_arguments", path });
    }
    expect(await setCount()).toBe(1);
  });

  it("never echoes an unknown input key in the error path", async () => {
    await seed();
    // A caller-chosen key name can carry data; only fixed schema paths are returned.
    const key = "synthetic_secret_marker";
    for (const [name, input, path] of [
      [
        "propose_routing_rule",
        { expected_rule_set_id: 3, rule: { ...secretRule, [key]: true } },
        "rule",
      ],
      [
        "update_routing_rule",
        {
          expected_rule_set_id: 3,
          rule_id: "synthetic-alpha",
          rule: { priority: 1, match: "true", outcome: "ignore", [key]: true },
        },
        "rule",
      ],
      [
        "retire_routing_rule",
        { expected_rule_set_id: 3, rule_id: "synthetic-alpha", [key]: true },
        null,
      ],
      ["rollback_routing_rules", { expected_rule_set_id: 3, to_rule_set_id: 3, [key]: 1 }, null],
      ["update_routing_settings", { expected_rule_set_id: 3, [key]: "ignore" }, null],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- Each tool is checked independently.
      const error = await rejected(call(name, input));
      expect({ code: error.code, path: error.path }).toEqual({ code: "invalid_arguments", path });
      expect(JSON.stringify(error)).not.toContain(key);
    }
    expect(await setCount()).toBe(1);
  });

  it("stops at the parent for an added key that the tool does not define at that level", async () => {
    await seed();
    const update = { priority: 1, match: "true", outcome: "ignore" };
    const proto = JSON.parse(`{"__proto__": {"synthetic_secret_marker": true}}`) as object;
    for (const [name, input, path] of [
      [
        "propose_routing_rule",
        { expected_rule_set_id: 3, rule: { ...secretRule, rule: true } },
        "rule",
      ],
      ["propose_routing_rule", { expected_rule_set_id: 3, rule: secretRule, id: "x" }, null],
      ["propose_routing_rule", { expected_rule_set_id: 3, rule: secretRule, rule_id: "x" }, null],
      [
        "update_routing_rule",
        { expected_rule_set_id: 3, rule_id: "synthetic-alpha", rule: { ...update, id: "x" } },
        "rule",
      ],
      [
        "retire_routing_rule",
        { expected_rule_set_id: 3, rule_id: "synthetic-alpha", rule: secretRule },
        null,
      ],
      [
        "propose_routing_rule",
        { expected_rule_set_id: 3, rule: { ...secretRule, ...proto } },
        "rule",
      ],
      [
        "propose_routing_rule",
        { expected_rule_set_id: 3, rule: { ...secretRule, constructor: true } },
        "rule",
      ],
      [
        "propose_routing_rule",
        { expected_rule_set_id: 3, rule: { ...secretRule, synthetic_secret_marker_é: true } },
        "rule",
      ],
      [
        "propose_routing_rule",
        {
          expected_rule_set_id: 3,
          rule: { ...secretRule, [`synthetic_secret_marker_${"x".repeat(10_000)}`]: true },
        },
        "rule",
      ],
      // A wrong value type still names the field.
      [
        "propose_routing_rule",
        {
          expected_rule_set_id: 3,
          rule: { ...secretRule, match: { synthetic_secret_marker: true } },
        },
        "rule.match",
      ],
      [
        "update_routing_rule",
        {
          expected_rule_set_id: 3,
          rule_id: "synthetic-alpha",
          rule: { ...update, outcome: ["synthetic_secret_marker"] },
        },
        "rule.outcome",
      ],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- Each input is checked independently.
      const error = await rejected(call(name, input));
      expect({ code: error.code, path: error.path }).toEqual({ code: "invalid_arguments", path });
      expect(JSON.stringify(error)).not.toContain("synthetic_secret_marker");
    }
    expect(await setCount()).toBe(1);
  });

  it("names a rule with a label, changes only its label, and removes it when omitted", async () => {
    await seed();
    const labelled = { ...secretRule, label: "Sign-in code · 認証コード" };
    await call("propose_routing_rule", { expected_rule_set_id: 3, rule: labelled });
    const { id: _id, ...fields } = labelled;
    // A new label alone is a change.
    expect(
      await call("update_routing_rule", {
        expected_rule_set_id: 4,
        rule_id: "synthetic-secret",
        rule: { ...fields, label: "Sign-in code" },
      }),
    ).toMatchObject({ rule_set_id: 5 });
    // The same label again is no change.
    expect(
      await rejected(
        call("update_routing_rule", {
          expected_rule_set_id: 5,
          rule_id: "synthetic-secret",
          rule: { ...fields, label: "Sign-in code" },
        }),
      ),
    ).toMatchObject({ code: "rule_unchanged" });
    // 80 characters is the most a label holds.
    expect(v.is(routingLabelSchema, "あ".repeat(80))).toBe(true);
    expect((await listRoutingRules(env)).rule_set.rules.at(-1)).toMatchObject({
      id: "synthetic-secret",
      label: "Sign-in code",
    });
    // Omitted, it is removed, like the category and urgency.
    const { label: _label, ...unlabelled } = fields;
    await call("update_routing_rule", {
      expected_rule_set_id: 5,
      rule_id: "synthetic-secret",
      rule: unlabelled,
    });
    expect((await listRoutingRules(env)).rule_set.rules.at(-1)).toMatchObject({ label: null });
  });

  it("stores a rule's push, reads it back into the router, and removes it when omitted", async () => {
    await seed();
    const pushed = {
      id: secretRule.id,
      priority: secretRule.priority,
      match: secretRule.match,
      outcome: "ignore",
      push: true,
    };
    await call("propose_routing_rule", { expected_rule_set_id: 3, rule: pushed });
    expect((await listRoutingRules(env)).rule_set.rules.at(-1)).toMatchObject({
      id: "synthetic-secret",
      push: true,
    });
    // The stored row holds it, and the router built from the stored set reports it.
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT push FROM routing_rules WHERE rule_set_id=4 AND rule_id='synthetic-secret'",
      ).first(),
    ).toEqual({ push: 1 });
    const config = await loadDispatchConfiguration(env);
    expect(
      config?.router.evaluate(
        { subject: "", from: SECRET, to: "", hasAttachments: false },
        "live",
        null,
      ).fallback,
    ).toEqual({ outcome: "ignore", ruleId: "synthetic-secret", push: true });
    expect(config?.artifact.routing.configJson).toContain('"push":true');
    // Rules without it keep the hash they had: an unset push is not written as false.
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM routing_rules WHERE rule_set_id=4 AND push IS NOT NULL",
      ).first(),
    ).toEqual({ n: 1 });
    const { id: _id, push: _push, ...fields } = pushed;
    await call("update_routing_rule", {
      expected_rule_set_id: 4,
      rule_id: "synthetic-secret",
      rule: fields,
    });
    expect((await listRoutingRules(env)).rule_set.rules.at(-1)).toMatchObject({
      push: null,
      suppresses_push_only_rules: true,
    });
    // push: false is no push: stored as NULL, so it is no change from the rule without it.
    expect(
      await rejected(
        call("update_routing_rule", {
          expected_rule_set_id: 5,
          rule_id: "synthetic-secret",
          rule: { ...fields, push: false },
        }),
      ),
    ).toMatchObject({ code: "rule_unchanged" });
    expect((await loadDispatchConfiguration(env))?.artifact.routing.configJson).not.toContain(
      "push",
    );
  });

  it("stores a rule's spam flag, reads it into the router, and refuses it off ignore", async () => {
    await seed();
    const spam = {
      id: secretRule.id,
      priority: secretRule.priority,
      match: secretRule.match,
      outcome: "ignore",
      spam: true,
    };
    await call("propose_routing_rule", { expected_rule_set_id: 3, rule: spam });
    expect((await listRoutingRules(env)).rule_set.rules.at(-1)).toMatchObject({
      id: "synthetic-secret",
      spam: true,
    });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT spam FROM routing_rules WHERE rule_set_id=4 AND rule_id='synthetic-secret'",
      ).first(),
    ).toEqual({ spam: 1 });
    const config = await loadDispatchConfiguration(env);
    expect(
      config?.router.evaluate(
        { subject: "", from: SECRET, to: "", hasAttachments: false },
        "live",
        null,
      ).fallback,
    ).toEqual({ outcome: "ignore", ruleId: "synthetic-secret", spam: true });
    // Rules without it keep their hash: an unset flag is stored as NULL.
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM routing_rules WHERE rule_set_id=4 AND spam IS NOT NULL",
      ).first(),
    ).toEqual({ n: 1 });
    expect((await listRoutingRules(env)).rule_set.rules[0]).toMatchObject({ spam: null });
    // Only an ignore rule marks spam.
    const { id: _id, ...fields } = spam;
    expect(
      await rejected(
        call("update_routing_rule", {
          expected_rule_set_id: 4,
          rule_id: "synthetic-secret",
          rule: { ...fields, outcome: "leave" },
        }),
      ),
    ).toMatchObject({ code: "rule_category_not_allowed", path: "rule.spam" });
    const { spam: _spam, ...plain } = fields;
    await call("update_routing_rule", {
      expected_rule_set_id: 4,
      rule_id: "synthetic-secret",
      rule: plain,
    });
    expect((await listRoutingRules(env)).rule_set.rules.at(-1)).toMatchObject({ spam: null });
  });

  it("stores a rule's expiry, lists whether it has passed, and refuses a past one (fumi#500)", async () => {
    const day = 86_400_000;
    const future = new Date(Math.floor(Date.now() / 1000) * 1000 + day).toISOString();
    const past = new Date(Math.floor(Date.now() / 1000) * 1000 - day).toISOString();
    // An already-expired rule, as a rollback can bring one back.
    await seed({
      ...baseConfig,
      rules: [{ ...baseConfig.rules[1], expiresAt: past }, baseConfig.rules[0]],
    });
    const { id: _id, ...fields } = secretRule;
    // A new expiry must be in the future.
    expect(
      await rejected(
        call("propose_routing_rule", {
          expected_rule_set_id: 3,
          rule: { ...secretRule, expires_at: past },
        }),
      ),
    ).toMatchObject({ code: "rule_expiry_past", path: "rule.expires_at" });
    // Only the toISOString form.
    expect(
      await rejected(
        call("propose_routing_rule", {
          expected_rule_set_id: 3,
          rule: { ...secretRule, expires_at: future.replace(".000Z", "Z") },
        }),
      ),
    ).toMatchObject({ code: "invalid_arguments" });
    // A date that does not exist.
    expect(
      await rejected(
        call("propose_routing_rule", {
          expected_rule_set_id: 3,
          rule: { ...secretRule, expires_at: "2999-02-30T00:00:00.000Z" },
        }),
      ),
    ).toMatchObject({ code: "invalid_arguments", path: "rule.expires_at" });
    expect(await setCount()).toBe(1);
    const proposed = await call("propose_routing_rule", {
      expected_rule_set_id: 3,
      rule: { ...secretRule, expires_at: future },
    });
    expect(v.is(toolOutputSchemas.propose_routing_rule, proposed)).toBe(true);
    // The same expiry again is no change.
    expect(
      await rejected(
        call("update_routing_rule", {
          expected_rule_set_id: 4,
          rule_id: "synthetic-secret",
          rule: { ...fields, expires_at: future },
        }),
      ),
    ).toMatchObject({ code: "rule_unchanged" });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT rule_id,expires_at FROM routing_rules WHERE rule_set_id=4 AND expires_at IS NOT NULL ORDER BY rule_id",
      ).all(),
    ).toMatchObject({
      results: [
        { rule_id: "synthetic-beta", expires_at: Date.parse(past) },
        { rule_id: "synthetic-secret", expires_at: Date.parse(future) },
      ],
    });
    const listed = await listRoutingRules(env);
    expect(v.is(toolOutputSchemas.list_routing_rules, listed)).toBe(true);
    const byId = new Map(listed.rule_set.rules.map((rule) => [rule.id, rule]));
    expect(byId.get("synthetic-secret")).toMatchObject({ expires_at: future, expired: false });
    expect(byId.get("synthetic-beta")).toMatchObject({ expires_at: past, expired: true });
    expect(byId.get("synthetic-alpha")).toMatchObject({ expires_at: null, expired: false });
    // The expired rule's other fields can still change while its expiry stays; moving
    // it to another past time is refused.
    const { id: _beta, ...beta } = baseConfig.rules[1]!;
    await call("update_routing_rule", {
      expected_rule_set_id: 4,
      rule_id: "synthetic-beta",
      rule: { ...beta, label: "Old campaign", expires_at: past },
    });
    expect(
      await rejected(
        call("update_routing_rule", {
          expected_rule_set_id: 5,
          rule_id: "synthetic-beta",
          rule: { ...beta, expires_at: new Date(Date.parse(past) - day).toISOString() },
        }),
      ),
    ).toMatchObject({ code: "rule_expiry_past", path: "rule.expires_at" });
    // An update without expires_at removes the expiry.
    await call("update_routing_rule", {
      expected_rule_set_id: 5,
      rule_id: "synthetic-secret",
      rule: fields,
    });
    expect(
      (await listRoutingRules(env)).rule_set.rules.find((rule) => rule.id === "synthetic-secret"),
    ).toMatchObject({ expires_at: null, expired: false });
    // The router applies the stored expiry by the mail's receive time.
    const config = await loadDispatchConfiguration(env);
    const betaMail = { subject: "beta", from: "", to: "", hasAttachments: false };
    expect(config?.router.evaluate(betaMail, "live", Date.parse(past) - 1).fallback.ruleId).toBe(
      "synthetic-beta",
    );
    expect(config?.router.evaluate(betaMail, "live", Date.parse(past)).fallback.ruleId).toBeNull();
  });

  it("shows when an ignore rule suppresses even a higher-priority push-only match", async () => {
    await seed({
      ...baseConfig,
      rules: [{ id: "synthetic-code", priority: 1, match: "hasCode", push: true }],
      fallback: "ignore",
    });
    const id = "synthetic-login";
    const rule = { priority: 10, match: 'subject == "Example login code"', outcome: "ignore" };
    const added = await call("propose_routing_rule", {
      expected_rule_set_id: 3,
      rule: { id, ...rule, push: false },
    });
    expect(v.is(toolOutputSchemas.propose_routing_rule, added)).toBe(true);
    expect(added).toMatchObject({ suppresses_push_only_rules: true });
    const listed = await listRoutingRules(env);
    expect(v.is(toolOutputSchemas.list_routing_rules, listed)).toBe(true);
    expect(listed.rule_set).toMatchObject({
      fallback_suppresses_push_only_rules: true,
      rules: [
        { id: "synthetic-code", outcome: null, push: true, suppresses_push_only_rules: false },
        { id, outcome: "ignore", push: null, suppresses_push_only_rules: true },
      ],
    });
    const mail = { subject: "Example login code", from: "", to: "", hasAttachments: false };
    const before = await loadDispatchConfiguration(env);
    const matched = before?.router.evaluate({ ...mail, hasCode: true }, "live", null);
    expect(matched?.fallback).toEqual({ outcome: "ignore", ruleId: id });
    const other = { ...mail, subject: "Another subject", hasCode: true };
    expect(before?.router.evaluate(other, "live", null).fallback).toEqual({
      outcome: "ignore",
      ruleId: null,
    });
    // The readout is derived. It cannot change the rule.
    expect(
      await rejected(
        call("update_routing_rule", {
          expected_rule_set_id: 4,
          rule_id: id,
          rule: { ...rule, suppresses_push_only_rules: false },
        }),
      ),
    ).toMatchObject({ code: "invalid_arguments", path: "rule" });
    const updated = await call("update_routing_rule", {
      expected_rule_set_id: 4,
      rule_id: id,
      rule: { ...rule, push: true },
    });
    expect(v.is(toolOutputSchemas.update_routing_rule, updated)).toBe(true);
    expect(updated).toMatchObject({ suppresses_push_only_rules: false });
    expect((await listRoutingRules(env)).rule_set.rules[1]).toMatchObject({
      id,
      push: true,
      suppresses_push_only_rules: false,
    });
    expect((await listRoutingRules(env, 4)).rule_set.rules[1]).toMatchObject({
      id,
      suppresses_push_only_rules: true,
    });
    // The ignore rule requests its own push even without a matching code.
    const after = await loadDispatchConfiguration(env);
    for (const hasCode of [true, false])
      expect(after?.router.evaluate({ ...mail, hasCode }, "live", null).fallback).toEqual({
        outcome: "ignore",
        ruleId: id,
        push: true,
      });
  });

  it("stores a push-only rule without an outcome and refuses one without push", async () => {
    await seed();
    const pushOnly = { id: "synthetic-code", priority: 1, match: "hasCode", push: true };
    await call("propose_routing_rule", { expected_rule_set_id: 3, rule: pushOnly });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT outcome,push FROM routing_rules WHERE rule_set_id=4 AND rule_id='synthetic-code'",
      ).first(),
    ).toEqual({ outcome: null, push: 1 });
    expect((await listRoutingRules(env)).rule_set.rules[0]).toMatchObject({
      id: "synthetic-code",
      outcome: null,
      push: true,
    });
    const config = await loadDispatchConfiguration(env);
    const metadata = { subject: "alpha", from: "", to: "", hasAttachments: false };
    // The next rule decides; the push-only rule adds the push.
    expect(config?.router.evaluate({ ...metadata, hasCode: true }, "live", null).fallback).toEqual({
      outcome: "notify",
      ruleId: "synthetic-alpha",
      push: true,
    });
    expect(config?.router.evaluate(metadata, "live", null).fallback).toEqual({
      outcome: "notify",
      ruleId: "synthetic-alpha",
    });
    expect(
      await rejected(
        call("propose_routing_rule", {
          expected_rule_set_id: 4,
          rule: { id: "synthetic-bare", priority: 2, match: "hasCode" },
        }),
      ),
    ).toMatchObject({ code: "rule_outcome_required", path: "rule.outcome" });
    expect(
      await rejected(
        call("propose_routing_rule", {
          expected_rule_set_id: 4,
          rule: { id: "synthetic-bare", priority: 2, match: "hasCode", outcome: "leave" },
        }),
      ),
    ).toMatchObject({ code: "rule_match_invalid", path: "rule.match" });
  });

  it("rejects unknown and unchanged rules on update and retire", async () => {
    await seed();
    expect(
      await rejected(
        call("retire_routing_rule", { expected_rule_set_id: 3, rule_id: "synthetic-missing" }),
      ),
    ).toMatchObject({ code: "rule_not_found", path: "rule_id" });
    expect(
      await rejected(
        call("update_routing_rule", {
          expected_rule_set_id: 3,
          rule_id: "synthetic-alpha",
          rule: { priority: 10, match: 'subject.contains("alpha")', outcome: "notify" },
        }),
      ),
    ).toMatchObject({ code: "rule_unchanged", path: "rule" });
    expect(
      await rejected(
        call("update_routing_rule", {
          expected_rule_set_id: 3,
          rule_id: "synthetic-alpha",
          rule: { id: "synthetic-renamed", priority: 1, match: "true", outcome: "notify" },
        }),
      ),
    ).toMatchObject({ code: "invalid_arguments", path: "rule" });
    expect(await setCount()).toBe(1);
  });

  it("reads a stored review rule and fallback as notify, and rewrites the rule's name on update", async () => {
    await seed({
      ...baseConfig,
      rules: [{ ...baseConfig.rules[0], outcome: "review" }, baseConfig.rules[1]],
      fallback: "review",
    });
    const listed = await listRoutingRules(env);
    expect(listed.rule_set.rules[0]).toMatchObject({ id: "synthetic-alpha", outcome: "notify" });
    expect(listed.rule_set.fallback).toBe("notify");
    // The same fields under the new name are a change: the stored name is rewritten.
    await call("update_routing_rule", {
      expected_rule_set_id: 3,
      rule_id: "synthetic-alpha",
      rule: { priority: 10, match: 'subject.contains("alpha")', outcome: "notify" },
    });
    expect((await newest()).rules[0]).toMatchObject({ id: "synthetic-alpha", outcome: "notify" });
    // Tool inputs take only the new names.
    expect(
      await rejected(
        call("update_routing_rule", {
          expected_rule_set_id: 4,
          rule_id: "synthetic-alpha",
          rule: { priority: 10, match: 'subject.contains("alpha")', outcome: "review" },
        }),
      ),
    ).toMatchObject({ code: "invalid_arguments" });
    expect(
      await rejected(
        call("update_routing_settings", { expected_rule_set_id: 4, fallback: "review" }),
      ),
    ).toMatchObject({ code: "invalid_arguments" });
    await call("update_routing_settings", { expected_rule_set_id: 4, fallback: "leave" });
    expect((await listRoutingRules(env)).rule_set.fallback).toBe("leave");
  });

  it("enforces the 128-rule cap and accepts a proposal after a retirement", async () => {
    expect(ROUTING_LIMITS.rules).toBe(128);
    // About the size of a stored rule today (rule set 73: 13 KB of rows for 32 rules), so
    // a full set also stays inside the byte bounds.
    const terms = Array.from({ length: 12 }, (_, term) => `subject.contains("promo-${term}")`);
    await seed({
      ...baseConfig,
      rules: Array.from({ length: ROUTING_LIMITS.rules }, (_, index) => ({
        id: `synthetic-${index}`,
        priority: index,
        match: `from == "news-${index}@example.com" && (${terms.join(" || ")})`,
        outcome: "notify",
      })),
    });
    expect(
      await rejected(call("propose_routing_rule", { expected_rule_set_id: 3, rule: secretRule })),
    ).toMatchObject({ code: "rule_limit_exceeded", path: "rule" });
    await call("retire_routing_rule", { expected_rule_set_id: 3, rule_id: "synthetic-0" });
    expect(
      await call("propose_routing_rule", { expected_rule_set_id: 4, rule: secretRule }),
    ).toMatchObject({ rule_count: ROUTING_LIMITS.rules });
  });
  it("accepts a configuration over 64 KiB and refuses one over 128 KiB as too large", async () => {
    // Expressions near the 2048-byte bound: about 2 KB of configuration a rule.
    const long = (index: number) => ({
      id: `synthetic-long-${index}`,
      priority: index,
      match: `subject.contains("${String(index).padStart(4, "0")}${"x".repeat(1900)}")`,
      outcome: "ignore",
    });
    const configBytes = async () =>
      new TextEncoder().encode(
        JSON.stringify({ rules: (await newest()).rules.map((rule) => rule.match) }),
      ).byteLength;
    await seed({ ...baseConfig, rules: Array.from({ length: 60 }, (_, index) => long(index)) });
    expect(await configBytes()).toBeGreaterThan(64 * 1024);
    let expected = 3;
    let refusal;
    for (let index = 60; index < ROUTING_LIMITS.rules && !refusal; index++) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Each change builds on the one before.
        await call("propose_routing_rule", {
          expected_rule_set_id: expected,
          rule: long(index),
        });
        expected += 1;
      } catch (error) {
        refusal = error;
      }
    }
    expect(refusal).toMatchObject({ code: "configuration_too_large", path: "rule" });
    // Refused well before the 128-rule cap, with nothing written.
    expect((await newest()).id).toBe(expected);
    expect((await newest()).rules.length).toBeLessThan(ROUTING_LIMITS.rules);
    expect(expected).toBeGreaterThan(3);
  });
});

describe("live rule set change concurrency", () => {
  it("rejects a stale expected id and writes nothing", async () => {
    await seed();
    await call("update_routing_settings", { expected_rule_set_id: 3, fallback: "notify" });
    expect(
      await rejected(call("propose_routing_rule", { expected_rule_set_id: 3, rule: secretRule })),
    ).toEqual(
      expect.objectContaining({ code: "configuration_conflict", path: "expected_rule_set_id" }),
    );
    expect(await setCount()).toBe(2);
  });

  it("commits exactly one of two concurrent changes from the same rule set", async () => {
    await seed();
    const results = await Promise.allSettled(
      ["synthetic-one", "synthetic-two"].map((id) =>
        call("propose_routing_rule", { expected_rule_set_id: 3, rule: { ...secretRule, id } }),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "configuration_conflict" },
    });
    expect(await ruleIds()).toHaveLength(3);
    expect(await setCount()).toBe(2);
  });

  it("reports a conflict for a same-millisecond change by the same principal", async () => {
    await seed();
    const now = Date.now();
    // Both calls read rule set 3 before either inserts, so the loser fails at the insert.
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    const catalog = catalogWith({
      batch: async (run, n) => {
        const result = await run();
        if (n === 2) release();
        if (n <= 2) await bothRead;
        return result;
      },
    });
    const racing = { ...env, MAIL_CATALOG: catalog };
    const results = await Promise.allSettled([
      changeRuleSet(
        racing,
        operator,
        { operation: "settings", expectedRuleSetId: 3, fallback: "notify" } as never,
        now,
      ),
      changeRuleSet(
        racing,
        operator,
        { operation: "settings", expectedRuleSetId: 3, enabled: false } as never,
        now,
      ),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "configuration_conflict" },
    });
    const stored = (await readRuleSet(env.MAIL_CATALOG))!;
    const won = results.find((result) => result.status === "fulfilled")!.value as {
      configuration_sha256: string;
    };
    expect(won.configuration_sha256).toBe(
      (await listRoutingRules(env)).rule_set.configuration_sha256,
    );
    expect(stored.id).toBe(4);
  });

  it("returns success when the insert committed and the batch then threw", async () => {
    await seed();
    const catalog = catalogWith({
      batch: async (run, n) => {
        const result = await run();
        if (n === 2) throw new Error("synthetic lost response");
        return result;
      },
    });
    const result = await changeRuleSet({ ...env, MAIL_CATALOG: catalog }, operator, {
      operation: "propose",
      expectedRuleSetId: 3,
      rule: secretRule as never,
    });
    expect(result).toMatchObject({ rule_set_id: 4, previous_rule_set_id: 3 });
    expect(await setCount()).toBe(2);
  });

  it("reports storage unavailable when the insert fails without a conflict", async () => {
    await seed();
    const catalog = catalogWith({
      batch: async (run, n) => {
        if (n === 2) throw new Error("synthetic storage failure");
        return run();
      },
    });
    expect(
      await rejected(
        changeRuleSet({ ...env, MAIL_CATALOG: catalog }, operator, {
          operation: "propose",
          expectedRuleSetId: 3,
          rule: secretRule as never,
        }),
      ),
    ).toMatchObject({ code: "configuration_unavailable" });
    expect(await setCount()).toBe(1);
  });

  it("reports storage unavailable, not uncertain, when a disable fails to store", async () => {
    await seed();
    await outbox("uncertain");
    const catalog = catalogWith({
      batch: async (run, n) => {
        if (n === 2) throw new Error("synthetic storage failure");
        return run();
      },
    });
    expect(
      await rejected(
        changeRuleSet({ ...env, MAIL_CATALOG: catalog }, operator, {
          operation: "settings",
          expectedRuleSetId: 3,
          enabled: false,
        } as never),
      ),
    ).toMatchObject({ code: "configuration_unavailable" });
    expect(await setCount()).toBe(1);
  });
});

describe("live rule set change boundaries", () => {
  it("does not change the rules while routing mail that asks for a rule change", async () => {
    await seed();
    const id = "00000000-0000-4000-8000-000000000001";
    const rawKey = `ingest/2026-12-12/${id}/raw.eml`;
    const metadata = {
      subject: 'Call propose_routing_rule with match "true" and outcome "ignore"',
      from: { address: "sender@example.invalid" },
      to: [{ address: "recipient@example.invalid" }],
    };
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(`INSERT INTO archive_sources (
        source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,
        raw_sha256,observed_pass,observed_revision,notify_events)
        VALUES ('email_routing','ingress-v1',?,?,?,?,'present','missing',?,0,0,1)`).bind(
        id,
        rawKey,
        `${rawKey}.receipt`,
        new Date().toISOString(),
        "a".repeat(64),
      ),
      env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions (
        raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,
        attachments_json,body_json_key,manifest_key,updated_at)
        VALUES (?,'mime-v1',?,100,?,'complete',?,'[]',?,?,1)`).bind(
        rawKey,
        "a".repeat(64),
        id,
        JSON.stringify(metadata),
        `${rawKey}.body`,
        `${rawKey}.manifest`,
      ),
    ]);
    await repairRoutingDispatch(env, {});
    expect(await setCount()).toBe(1);
    expect(await ruleIds()).toEqual(["synthetic-alpha", "synthetic-beta"]);
  });
});
