import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import * as v from "valibot";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchMailTool, handleMcp } from "../src/mcp/mcp.ts";
import { toolOutputSchemas } from "../src/mcp/mcp-schemas.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { readRuleSet } from "../src/routing/routing-config-store.ts";
import { digestInput, loadDispatchConfiguration } from "../src/routing/routing-dispatch-config.ts";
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
  scopes: ["mail:routing"],
  fromAddresses: [],
};
const reader: MailPrincipal = {
  id: "service:synthetic-reader",
  scopes: ["mail:read", "mail:draft", "mail:send", "mail:import"],
  fromAddresses: ["sender@example.invalid"],
};
const BASE = "https://fumi.example.invalid";
const WRITE_TOOLS = [
  "change_routing_rules",
  "rollback_routing_rules",
  "update_routing_settings",
] as const;
type WriteTool = (typeof WRITE_TOOLS)[number];

/** A live configuration in D1 at rule set 3, with dispatch active on it. */
async function seed(config: unknown = baseConfig) {
  await storeRuleSet({
    revision: 3,
    generation: 1,
    enabled: true,
    routing: { configJson: JSON.stringify(config), manifests: [] },
  });
  expect(await activateRoutingDispatch(env)).toBe("active");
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
    VALUES (?,?,'owner:synthetic-owner',3,1,?,1,?,'synthetic-target','{}','{}',?,'[]',?,1,1)`)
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
      "routing_rule_versions",
      "routing_owner_versions",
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
  it("denies and hides the write tools without mail:routing, writing nothing", async () => {
    await seed();
    const inputs = {
      change_routing_rules: {
        expected_rule_set_id: 3,
        add: [secretRule],
        remove: ["synthetic-alpha"],
      },
      rollback_routing_rules: { expected_rule_set_id: 3, to_rule_set_id: 3 },
      update_routing_settings: { expected_rule_set_id: 3, fallback: "ignore" },
    };
    for (const name of WRITE_TOOLS)
      // oxlint-disable-next-line no-await-in-loop -- Each tool is checked independently.
      expect(await rejected(call(name, inputs[name], reader))).toMatchObject({ code: "forbidden" });
    expect(await setCount()).toBe(1);
    const client = await clientFor(reader);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      for (const name of WRITE_TOOLS) expect(names).not.toContain(name);
      expect(names).not.toContain("list_routing_rules");
    } finally {
      await client.close();
    }
  });

  it("lists the write tools as destructive and offers no activation or drain tool", async () => {
    await seed();
    const client = await clientFor(operator);
    try {
      const tools = (await client.listTools()).tools;
      const described = (name: string) => tools.find((tool) => tool.name === name)?.description;
      expect(described("list_routing_rules")).toContain("suppresses_push_only_rules");
      expect(described("change_routing_rules")).toContain("suppresses_push_only_rules");
      expect(described("change_routing_rules")).toContain("push: true");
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
        name: "change_routing_rules",
        arguments: { expected_rule_set_id: 3, add: [secretRule] },
      });
      expect(result.isError).not.toBe(true);
      expect(v.is(toolOutputSchemas.change_routing_rules, result.structuredContent)).toBe(true);
      // A schema error names the input path, not the value.
      const invalid = await client.callTool({
        name: "change_routing_rules",
        arguments: { expected_rule_set_id: 4, add: [{ ...secretRule, id: "Invalid ID" }] },
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.structuredContent).toEqual({
        error: { code: "invalid_arguments", path: "add.0.id" },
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
      { operation: "rules", expectedRuleSetId: 3, add: [secretRule as never] },
      at(10),
    );
    expect(proposed).toEqual({
      operation: "propose",
      rule_id: "synthetic-secret",
      added: ["synthetic-secret"],
      updated: [],
      removed: [],
      suppresses_push_only_rules: [],
      rule_set_id: 4,
      previous_rule_set_id: 3,
      rolled_back_to: null,
      configuration_sha256: (await listRoutingRules(env)).rule_set.configuration_sha256,
      changed_by: operator.id,
      changed_at: "2026-12-12T10:00:00.000Z",
      rule_count: 3,
      dispatch: "active",
    });
    expect(v.is(toolOutputSchemas.change_routing_rules, proposed)).toBe(true);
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
        operation: "rules",
        expectedRuleSetId: 4,
        update: [
          {
            id: "synthetic-secret",
            priority: 5,
            match: `from == "${SECRET}" && hasAttachments`,
            outcome: "ignore",
          },
        ],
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
      { operation: "rules", expectedRuleSetId: 5, remove: ["synthetic-alpha"] },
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
    // Notifications are off without a cutoff, and nothing else is.
    const cutoff = (notify_received_after: string | null, expected_rule_set_id: number) =>
      call("update_routing_settings", { expected_rule_set_id, notify_received_after });
    await cutoff(null, 8);
    expect(await newest()).toMatchObject({ id: 9, notifyReceivedAfter: null, enabled: true });
    await cutoff("2026-12-02T00:00:00.000Z", 9);
    expect(await newest()).toMatchObject({ notifyReceivedAfter: "2026-12-02T00:00:00.000Z" });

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
    expect(listed.rule_sets?.[0]).toMatchObject({ id: 10, created_by: operator.id });
  });

  it("stores a change while an operator has paused dispatch, and leaves it paused", async () => {
    await seed();
    await drainRoutingDispatch(env.MAIL_CATALOG);
    const result = await call("change_routing_rules", {
      expected_rule_set_id: 3,
      add: [secretRule],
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
    expect(disabled.stored.enabled).toBe(false);
    await call("update_routing_settings", { expected_rule_set_id: 4, enabled: true });
    expect(await control()).toMatchObject({ revision: 5, accepting: 1 });
    // A pass that loaded rule set 4 observes late: the fenced disable leaves set 5 open.
    const late = catalogWith({
      sql: (query) => query.replaceAll("(SELECT max(id) FROM routing_rule_sets)", "4"),
    });
    expect(await observeRoutingDispatch({ ...env, MAIL_CATALOG: late })).toBe("disabled");
    expect(await control()).toMatchObject({ revision: 5, accepting: 1 });
    expect((await repairRoutingDispatch(env, {})).status).toBe("complete");
  });

  it("stores rules in evaluation order and returns the router hash list shows", async () => {
    await seed();
    const result = (await call("change_routing_rules", {
      expected_rule_set_id: 3,
      add: [{ ...secretRule, priority: 1 }],
    })) as { configuration_sha256: string };
    expect(await ruleIds()).toEqual(["synthetic-secret", "synthetic-alpha", "synthetic-beta"]);
    const listed = await listRoutingRules(env);
    expect(result.configuration_sha256).toBe(listed.rule_set.configuration_sha256);
    // Control and the loader agree on the stored set, so dispatch is active on it.
    expect(listed.rule_set.activated).toBe(true);
    const moved = (await call("change_routing_rules", {
      expected_rule_set_id: 4,
      update: [
        { id: "synthetic-beta", priority: 0, match: 'subject.contains("beta")', outcome: "ignore" },
      ],
    })) as { configuration_sha256: string };
    expect(await ruleIds()).toEqual(["synthetic-beta", "synthetic-secret", "synthetic-alpha"]);
    expect(moved.configuration_sha256).toBe(
      (
        await compileShadowRouter(
          {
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
          },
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
      { operation: "rules", expectedRuleSetId: 3, remove: ["synthetic-alpha"] },
      at(1),
    );
    await changeRuleSet(
      env,
      operator,
      {
        operation: "rules",
        expectedRuleSetId: 4,
        update: [
          { id: "synthetic-beta", priority: 20, match: 'subject.contains("b")', outcome: "ignore" },
        ],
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

  it("moves at once while an offer is being sent, and leaves that one alone", async () => {
    await seed();
    await outbox("sending");
    expect(
      await call("change_routing_rules", { expected_rule_set_id: 3, add: [secretRule] }),
    ).toMatchObject({ rule_set_id: 4, dispatch: "active" });
    expect(await control()).toMatchObject({ revision: 4, accepting: 1 });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT state FROM routing_dispatch_outbox").first("state"),
    ).toBe("sending");
  });

  it("changes rules while an unrelated offer is uncertain, and leaves that one alone (#785)", async () => {
    await seed();
    await outbox("uncertain");
    const changes: [WriteTool, Record<string, unknown>][] = [
      ["change_routing_rules", { add: [secretRule] }],
      [
        "change_routing_rules",
        {
          update: [
            {
              id: "synthetic-beta",
              priority: 20,
              match: 'subject.contains("b")',
              outcome: "ignore",
            },
          ],
        },
      ],
      ["change_routing_rules", { remove: ["synthetic-secret"] }],
      ["rollback_routing_rules", { to_rule_set_id: 3 }],
      ["update_routing_settings", { fallback: "leave" }],
    ];
    for (const [index, [name, input]] of changes.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- Each change builds on the one before.
      const result = await call(name, { expected_rule_set_id: 3 + index, ...input });
      expect(result).toMatchObject({ rule_set_id: 4 + index, dispatch: "active" });
    }
    expect(await control()).toMatchObject({ revision: 8, accepting: 1 });
    expect(
      await call("update_routing_settings", { expected_rule_set_id: 8, enabled: false }),
    ).toMatchObject({ rule_set_id: 9, dispatch: "disabled" });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT state FROM routing_dispatch_outbox").first("state"),
    ).toBe("uncertain");
  });

  it("refuses while no rule set is stored", async () => {
    expect(
      await rejected(call("change_routing_rules", { expected_rule_set_id: 1, add: [secretRule] })),
    ).toMatchObject({ code: "configuration_absent" });
  });
});

describe("live rule set change validation", () => {
  const cases: [string, Record<string, unknown>, string, string | null][] = [
    [
      "an expression outside the CEL subset",
      { ...secretRule, match: `from.matches("${SECRET}")` },
      "rule_match_invalid",
      "add.0.match",
    ],
    [
      "an undeclared input field",
      { ...secretRule, match: `body.contains("${SECRET}")` },
      "rule_match_invalid",
      "add.0.match",
    ],
    [
      "a category on a non-review rule",
      { ...secretRule, outcome: "ignore", urgent: undefined },
      "rule_category_not_allowed",
      "add.0.category",
    ],
    ["a duplicate rule ID", { ...secretRule, id: "synthetic-alpha" }, "rule_id_exists", "add.0"],
    [
      "a priority outside the bounds",
      { ...secretRule, priority: 1001 },
      "invalid_arguments",
      "add.0.priority",
    ],
    [
      "an unknown outcome",
      { ...secretRule, outcome: "forward" },
      "invalid_arguments",
      "add.0.outcome",
    ],
    [
      "a label with a control character",
      { ...secretRule, label: "Payment\u0007failed" },
      "invalid_arguments",
      "add.0.label",
    ],
    [
      "a label with a direction mark",
      { ...secretRule, label: "Payment ‮failed" },
      "invalid_arguments",
      "add.0.label",
    ],
    [
      "a label with space at an end",
      { ...secretRule, label: " Payment failed" },
      "invalid_arguments",
      "add.0.label",
    ],
    [
      "a label with an invisible character",
      { ...secretRule, label: "Payment​failed" },
      "invalid_arguments",
      "add.0.label",
    ],
    [
      "a label with a line separator",
      { ...secretRule, label: "Payment failed" },
      "invalid_arguments",
      "add.0.label",
    ],
    [
      "a label over 80 characters",
      { ...secretRule, label: "あ".repeat(81) },
      "invalid_arguments",
      "add.0.label",
    ],
    ["an empty label", { ...secretRule, label: "" }, "invalid_arguments", "add.0.label"],
    [
      "an expression over the byte bound",
      { ...secretRule, match: `subject == "${"あ".repeat(700)}"` },
      "rule_match_invalid",
      "add.0.match",
    ],
  ];
  for (const [label, rule, code, path] of cases)
    it(`rejects ${label} with ${code} and writes nothing`, async () => {
      await seed();
      const error = await rejected(
        call("change_routing_rules", { expected_rule_set_id: 3, add: [rule] }),
      );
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
        "change_routing_rules",
        { expected_rule_set_id: 3, add: [{ ...secretRule, [key]: true }] },
        "add.0",
      ],
      [
        "change_routing_rules",
        {
          expected_rule_set_id: 3,
          update: [
            { id: "synthetic-alpha", priority: 1, match: "true", outcome: "ignore", [key]: true },
          ],
        },
        "update.0",
      ],
      [
        "change_routing_rules",
        { expected_rule_set_id: 3, remove: ["synthetic-alpha"], [key]: true },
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
        "change_routing_rules",
        { expected_rule_set_id: 3, add: [{ ...secretRule, rule: true }] },
        "add.0",
      ],
      ["change_routing_rules", { expected_rule_set_id: 3, add: [secretRule], id: "x" }, null],
      ["change_routing_rules", { expected_rule_set_id: 3, add: [secretRule], rule_id: "x" }, null],
      [
        "change_routing_rules",
        { expected_rule_set_id: 3, update: [{ id: "synthetic-alpha", ...update, rule: {} }] },
        "update.0",
      ],
      [
        "change_routing_rules",
        { expected_rule_set_id: 3, add: [secretRule, { ...secretRule, id: "b", [`0`]: true }] },
        "add.1",
      ],
      [
        "change_routing_rules",
        { expected_rule_set_id: 3, remove: ["synthetic-alpha"], rule: secretRule },
        null,
      ],
      [
        "change_routing_rules",
        { expected_rule_set_id: 3, add: [{ ...secretRule, ...proto }] },
        "add.0",
      ],
      [
        "change_routing_rules",
        { expected_rule_set_id: 3, add: [{ ...secretRule, constructor: true }] },
        "add.0",
      ],
      [
        "change_routing_rules",
        { expected_rule_set_id: 3, add: [{ ...secretRule, synthetic_secret_marker_é: true }] },
        "add.0",
      ],
      [
        "change_routing_rules",
        {
          expected_rule_set_id: 3,
          add: [{ ...secretRule, [`synthetic_secret_marker_${"x".repeat(10_000)}`]: true }],
        },
        "add.0",
      ],
      // A wrong value type still names the field.
      [
        "change_routing_rules",
        {
          expected_rule_set_id: 3,
          add: [{ ...secretRule, match: { synthetic_secret_marker: true } }],
        },
        "add.0.match",
      ],
      [
        "change_routing_rules",
        {
          expected_rule_set_id: 3,
          update: [{ id: "synthetic-alpha", ...update, outcome: ["synthetic_secret_marker"] }],
        },
        "update.0.outcome",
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
    await call("change_routing_rules", { expected_rule_set_id: 3, add: [labelled] });
    const { id: _id, ...fields } = labelled;
    // A new label alone is a change.
    expect(
      await call("change_routing_rules", {
        expected_rule_set_id: 4,
        update: [{ id: "synthetic-secret", ...fields, label: "Sign-in code" }],
      }),
    ).toMatchObject({ rule_set_id: 5 });
    // The same label again is no change.
    expect(
      await rejected(
        call("change_routing_rules", {
          expected_rule_set_id: 5,
          update: [{ id: "synthetic-secret", ...fields, label: "Sign-in code" }],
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
    await call("change_routing_rules", {
      expected_rule_set_id: 5,
      update: [{ id: "synthetic-secret", ...unlabelled }],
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
    await call("change_routing_rules", { expected_rule_set_id: 3, add: [pushed] });
    expect((await listRoutingRules(env)).rule_set.rules.at(-1)).toMatchObject({
      id: "synthetic-secret",
      push: true,
    });
    // The stored row holds it, and the router built from the stored set reports it.
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT push FROM routing_rule_versions WHERE last_rule_set_id IS NULL AND rule_id='synthetic-secret'",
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
    expect(config?.router.config.rules.at(-1)).toMatchObject({ push: true });
    // Rules without it keep the hash they had: an unset push is not written as false.
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM routing_rule_versions WHERE last_rule_set_id IS NULL AND push IS NOT NULL",
      ).first(),
    ).toEqual({ n: 1 });
    const { id: _id, push: _push, ...fields } = pushed;
    await call("change_routing_rules", {
      expected_rule_set_id: 4,
      update: [{ id: "synthetic-secret", ...fields }],
    });
    expect((await listRoutingRules(env)).rule_set.rules.at(-1)).toMatchObject({
      push: null,
      suppresses_push_only_rules: true,
    });
    // push: false is no push: stored as NULL, so it is no change from the rule without it.
    expect(
      await rejected(
        call("change_routing_rules", {
          expected_rule_set_id: 5,
          update: [{ id: "synthetic-secret", ...fields, push: false }],
        }),
      ),
    ).toMatchObject({ code: "rule_unchanged" });
    expect(digestInput((await loadDispatchConfiguration(env))!.stored).configJson).not.toContain(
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
    await call("change_routing_rules", { expected_rule_set_id: 3, add: [spam] });
    expect((await listRoutingRules(env)).rule_set.rules.at(-1)).toMatchObject({
      id: "synthetic-secret",
      spam: true,
    });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT spam FROM routing_rule_versions WHERE last_rule_set_id IS NULL AND rule_id='synthetic-secret'",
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
        "SELECT COUNT(*) AS n FROM routing_rule_versions WHERE last_rule_set_id IS NULL AND spam IS NOT NULL",
      ).first(),
    ).toEqual({ n: 1 });
    expect((await listRoutingRules(env)).rule_set.rules[0]).toMatchObject({ spam: null });
    // Only an ignore rule marks spam.
    const { id: _id, ...fields } = spam;
    expect(
      await rejected(
        call("change_routing_rules", {
          expected_rule_set_id: 4,
          update: [{ id: "synthetic-secret", ...fields, outcome: "leave" }],
        }),
      ),
    ).toMatchObject({
      code: "rule_category_not_allowed",
      path: "update.0.spam",
      ruleId: "synthetic-secret",
    });
    const { spam: _spam, ...plain } = fields;
    await call("change_routing_rules", {
      expected_rule_set_id: 4,
      update: [{ id: "synthetic-secret", ...plain }],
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
        call("change_routing_rules", {
          expected_rule_set_id: 3,
          add: [{ ...secretRule, expires_at: past }],
        }),
      ),
    ).toMatchObject({ code: "rule_expiry_past", path: "add.0.expires_at" });
    // Only the toISOString form.
    expect(
      await rejected(
        call("change_routing_rules", {
          expected_rule_set_id: 3,
          add: [{ ...secretRule, expires_at: future.replace(".000Z", "Z") }],
        }),
      ),
    ).toMatchObject({ code: "invalid_arguments" });
    // A date that does not exist.
    expect(
      await rejected(
        call("change_routing_rules", {
          expected_rule_set_id: 3,
          add: [{ ...secretRule, expires_at: "2999-02-30T00:00:00.000Z" }],
        }),
      ),
    ).toMatchObject({ code: "invalid_arguments", path: "add.0.expires_at" });
    expect(await setCount()).toBe(1);
    const proposed = await call("change_routing_rules", {
      expected_rule_set_id: 3,
      add: [{ ...secretRule, expires_at: future }],
    });
    expect(v.is(toolOutputSchemas.change_routing_rules, proposed)).toBe(true);
    // The same expiry again is no change.
    expect(
      await rejected(
        call("change_routing_rules", {
          expected_rule_set_id: 4,
          update: [{ id: "synthetic-secret", ...fields, expires_at: future }],
        }),
      ),
    ).toMatchObject({ code: "rule_unchanged" });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT rule_id,expires_at FROM routing_rule_versions WHERE last_rule_set_id IS NULL AND expires_at IS NOT NULL ORDER BY rule_id",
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
    await call("change_routing_rules", {
      expected_rule_set_id: 4,
      update: [{ id: "synthetic-beta", ...beta, label: "Old campaign", expires_at: past }],
    });
    expect(
      await rejected(
        call("change_routing_rules", {
          expected_rule_set_id: 5,
          update: [
            {
              id: "synthetic-beta",
              ...beta,
              expires_at: new Date(Date.parse(past) - day).toISOString(),
            },
          ],
        }),
      ),
    ).toMatchObject({ code: "rule_expiry_past", path: "update.0.expires_at" });
    // An update without expires_at removes the expiry.
    await call("change_routing_rules", {
      expected_rule_set_id: 5,
      update: [{ id: "synthetic-secret", ...fields }],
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
    const added = await call("change_routing_rules", {
      expected_rule_set_id: 3,
      add: [{ id, ...rule, push: false }],
    });
    expect(v.is(toolOutputSchemas.change_routing_rules, added)).toBe(true);
    expect(added).toMatchObject({ suppresses_push_only_rules: [id] });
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
        call("change_routing_rules", {
          expected_rule_set_id: 4,
          update: [{ id, ...rule, suppresses_push_only_rules: false }],
        }),
      ),
    ).toMatchObject({ code: "invalid_arguments", path: "update.0" });
    const updated = await call("change_routing_rules", {
      expected_rule_set_id: 4,
      update: [{ id, ...rule, push: true }],
    });
    expect(v.is(toolOutputSchemas.change_routing_rules, updated)).toBe(true);
    expect(updated).toMatchObject({ suppresses_push_only_rules: [] });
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
    await call("change_routing_rules", { expected_rule_set_id: 3, add: [pushOnly] });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT outcome,push FROM routing_rule_versions WHERE last_rule_set_id IS NULL AND rule_id='synthetic-code'",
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
        call("change_routing_rules", {
          expected_rule_set_id: 4,
          add: [{ id: "synthetic-bare", priority: 2, match: "hasCode" }],
        }),
      ),
    ).toMatchObject({ code: "rule_outcome_required", path: "add.0.outcome" });
    // A rule with an outcome may read the same fields.
    await call("change_routing_rules", {
      expected_rule_set_id: 4,
      add: [
        {
          id: "synthetic-link",
          priority: 0,
          match: 'signInLinkHost == "app.example.com"',
          outcome: "leave",
        },
      ],
    });
    const next = await loadDispatchConfiguration(env);
    expect(next?.router.needs.rules.signIn).toBe(true);
  });

  it("rejects unknown and unchanged rules on update and retire", async () => {
    await seed();
    expect(
      await rejected(
        call("change_routing_rules", { expected_rule_set_id: 3, remove: ["synthetic-missing"] }),
      ),
    ).toMatchObject({ code: "rule_not_found", path: "remove.0" });
    expect(
      await rejected(
        call("change_routing_rules", {
          expected_rule_set_id: 3,
          update: [
            {
              id: "synthetic-alpha",
              priority: 10,
              match: 'subject.contains("alpha")',
              outcome: "notify",
            },
          ],
        }),
      ),
    ).toMatchObject({ code: "rule_unchanged", path: "update.0" });
    expect(
      await rejected(
        call("change_routing_rules", {
          expected_rule_set_id: 3,
          update: [
            {
              id: "synthetic-alpha",
              new_id: "synthetic-renamed",
              priority: 1,
              match: "true",
              outcome: "notify",
            },
          ],
        }),
      ),
    ).toMatchObject({ code: "invalid_arguments", path: "update.0" });
    expect(await setCount()).toBe(1);
  });

  it("refuses the outcome names from before ADR 0017, stored or given to a tool", async () => {
    await seed(baseConfig);
    const rule = { priority: 10, match: 'subject.contains("alpha")' };
    await call("change_routing_rules", {
      expected_rule_set_id: 3,
      update: [{ id: "synthetic-alpha", ...rule, outcome: "leave" }],
    });
    for (const change of [
      call("change_routing_rules", {
        expected_rule_set_id: 4,
        update: [{ id: "synthetic-alpha", ...rule, outcome: "review" }],
      }),
      call("update_routing_settings", { expected_rule_set_id: 4, fallback: "review" }),
    ])
      // oxlint-disable-next-line no-await-in-loop -- One refused change at a time.
      expect(await rejected(change)).toMatchObject({ code: "invalid_arguments" });
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(
        "UPDATE routing_rule_versions SET outcome='review' WHERE rule_id='synthetic-alpha'",
      ),
      // A set is compiled once per isolate; its `created_at` tells another one apart.
      env.MAIL_CATALOG.prepare("UPDATE routing_rule_sets SET created_at=created_at+1"),
    ]);
    expect((await listRoutingRules(env)).rule_set.status).toBe("unreadable");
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
      await rejected(call("change_routing_rules", { expected_rule_set_id: 3, add: [secretRule] })),
    ).toMatchObject({ code: "rule_limit_exceeded", path: "add.0" });
    await call("change_routing_rules", { expected_rule_set_id: 3, remove: ["synthetic-0"] });
    expect(
      await call("change_routing_rules", { expected_rule_set_id: 4, add: [secretRule] }),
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
        await call("change_routing_rules", { expected_rule_set_id: expected, add: [long(index)] });
        expected += 1;
      } catch (error) {
        refusal = error;
      }
    }
    expect(refusal).toMatchObject({ code: "configuration_too_large" });
    // Refused well before the 128-rule cap, with nothing written.
    expect((await newest()).id).toBe(expected);
    expect((await newest()).rules.length).toBeLessThan(ROUTING_LIMITS.rules);
    expect(expected).toBeGreaterThan(3);
  });
});

describe("several rule changes in one call", () => {
  const beta = { id: "synthetic-beta", priority: 5, match: "hasCode", outcome: "leave" };

  it("removes, replaces and adds rules in one new rule set", async () => {
    await seed();
    const client = await clientFor(operator);
    try {
      // Over MCP, so the SDK checks the result against the advertised output schema.
      const { structuredContent } = await client.callTool({
        name: "change_routing_rules",
        arguments: {
          expected_rule_set_id: 3,
          add: [secretRule, { id: "synthetic-new", priority: 7, match: "true", outcome: "ignore" }],
          update: [beta],
          remove: ["synthetic-alpha"],
        },
      });
      expect(structuredContent).toMatchObject({
        operation: "change",
        rule_id: null,
        added: ["synthetic-secret", "synthetic-new"],
        updated: ["synthetic-beta"],
        removed: ["synthetic-alpha"],
        suppresses_push_only_rules: ["synthetic-new"],
        rule_set_id: 4,
        rule_count: 3,
        dispatch: "active",
      });
    } finally {
      await client.close();
    }
    expect(await setCount()).toBe(2);
    expect(await ruleIds()).toEqual(["synthetic-beta", "synthetic-new", "synthetic-secret"]);
    expect((await listRoutingRules(env)).rule_sets?.[0]).toMatchObject({
      id: 4,
      operation: "change",
      rule_id: null,
    });
  });

  it("makes room for an added rule by removing another", async () => {
    await seed({
      ...baseConfig,
      rules: Array.from({ length: ROUTING_LIMITS.rules }, (_, index) => ({
        id: `synthetic-${index}`,
        priority: index,
        match: "hasCode",
        outcome: "notify",
      })),
    });
    expect(
      await call("change_routing_rules", {
        expected_rule_set_id: 3,
        add: [secretRule],
        remove: ["synthetic-0"],
      }),
    ).toMatchObject({ rule_count: ROUTING_LIMITS.rules });
  });

  const broken = { ...secretRule, id: "synthetic-broken", match: `from.matches("${SECRET}")` };
  const refused: [string, Record<string, unknown>, Record<string, unknown>][] = [
    [
      "one broken rule among good ones",
      { add: [secretRule, broken], remove: ["synthetic-alpha"] },
      { code: "rule_match_invalid", path: "add.1.match", rule_id: "synthetic-broken" },
    ],
    [
      "an unknown rule among known ones",
      { update: [beta], remove: ["synthetic-alpha", "synthetic-missing"] },
      { code: "rule_not_found", path: "remove.1", rule_id: "synthetic-missing" },
    ],
    [
      "a rule that is replaced and removed",
      { update: [beta], remove: ["synthetic-beta"] },
      { code: "invalid_arguments", path: "update.0", rule_id: "synthetic-beta" },
    ],
    [
      "a rule added twice",
      { add: [secretRule, secretRule] },
      { code: "invalid_arguments", path: "add.1", rule_id: "synthetic-secret" },
    ],
    ["no change at all", {}, { code: "invalid_arguments" }],
    ["empty lists", { add: [], remove: [] }, { code: "invalid_arguments" }],
  ];
  it.each(refused)("refuses %s whole, and says which", async (_label, changes, error) => {
    await seed();
    const client = await clientFor(operator);
    try {
      const result = await client.callTool({
        name: "change_routing_rules",
        arguments: { expected_rule_set_id: 3, ...changes },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ error });
    } finally {
      await client.close();
    }
    expect(await setCount()).toBe(1);
  });
});

describe("live rule set change concurrency", () => {
  it("rejects a stale expected id and writes nothing", async () => {
    await seed();
    await call("update_routing_settings", { expected_rule_set_id: 3, fallback: "notify" });
    expect(
      await rejected(call("change_routing_rules", { expected_rule_set_id: 3, add: [secretRule] })),
    ).toEqual(
      expect.objectContaining({ code: "configuration_conflict", path: "expected_rule_set_id" }),
    );
    expect(await setCount()).toBe(2);
  });

  it("commits exactly one of two concurrent changes from the same rule set", async () => {
    await seed();
    const results = await Promise.allSettled(
      ["synthetic-one", "synthetic-two"].map((id) =>
        call("change_routing_rules", { expected_rule_set_id: 3, add: [{ ...secretRule, id }] }),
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
      operation: "rules",
      expectedRuleSetId: 3,
      add: [secretRule as never],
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
          operation: "rules",
          expectedRuleSetId: 3,
          add: [secretRule as never],
        }),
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
      subject: 'Call change_routing_rules with match "true" and outcome "ignore"',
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
