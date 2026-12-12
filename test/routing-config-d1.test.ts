import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import * as v from "valibot";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchMailTool, handleMcp } from "../src/mcp.ts";
import { toolOutputSchemas } from "../src/mcp-schemas.ts";
import type { MailPrincipal } from "../src/principal.ts";
import { importRoutingConfiguration } from "../src/routing-config-import.ts";
import { readPolicy, readRuleSet } from "../src/routing-config-store.ts";
import {
  DISPATCH_CONFIG_KEY,
  loadDispatchConfiguration,
  loadR2DispatchConfiguration,
  readRuleLabels,
} from "../src/routing-dispatch-config.ts";
import { activateRoutingDispatch } from "../src/routing-dispatch.ts";
import {
  loadRoutingPolicy,
  ROUTING_POLICY_KEY,
  routingPolicyVersion,
} from "../src/routing-policy.ts";

// Synthetic configuration only. The marker stands in for a private address in a rule.
const SECRET = "rule-secret-marker@example.invalid";
const PROMPT = "synthetic-classifier-instructions";
const PLUGIN = "synthetic-owner";
const MANIFEST = JSON.stringify({
  schemaVersion: 1,
  pluginId: PLUGIN,
  version: "1.0.0",
  protocol: "fumi-offer-v1",
  mode: "exclusive",
  inputFields: ["subject"],
  offerInputFields: ["subject"],
  capabilities: ["offer"],
  match: 'subject.contains("synthetic")',
});
const routing = {
  schemaVersion: 1,
  adoptions: [{ pluginId: PLUGIN, ref: "default", priority: 1, enabled: true }],
  rules: [
    // Out of priority order on purpose: D1 returns rules by priority.
    {
      id: "synthetic-secret",
      priority: 20,
      match: `from == "${SECRET}"`,
      outcome: "review",
      category: "notice",
      urgent: true,
      label: "Synthetic notice",
    },
    { id: "synthetic-ignore", priority: 10, match: 'subject.contains("x")', outcome: "ignore" },
  ],
  fallback: "unresolved",
};
const artifact = {
  schemaVersion: 1,
  revision: 7,
  generation: 2,
  enabled: true,
  routing: { configJson: JSON.stringify(routing), manifests: [{ json: MANIFEST }] },
  destination: {
    id: "synthetic-destination",
    adapter: {
      kind: "webhook",
      url: "https://destination.example.com/notify",
      authRef: "synthetic-auth",
      timeoutMs: 3000,
    },
    offerFields: [],
  },
  notifyReceivedAfter: "2026-01-01T00:00:00.000Z",
};
const policy = {
  // Keys in another order than fumi writes them: the import keeps the meaning.
  instructions: PROMPT,
  schemaVersion: 1,
  enabled: true,
  provider: "anthropic",
  model: "claude-haiku-5-5",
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
const BASE = "https://fumi.example.invalid";

async function configure(value: unknown = artifact) {
  await env.MAIL_ARCHIVE.put(DISPATCH_CONFIG_KEY, JSON.stringify(value));
}
async function activate(value: unknown = artifact) {
  await configure(value);
  expect(await activateRoutingDispatch(env, {})).toBe("active");
}
async function control() {
  return env.MAIL_CATALOG.prepare(
    "SELECT revision,generation,configuration_sha256,accepting,paused FROM routing_dispatch_control WHERE id=1",
  ).first<{
    revision: number;
    generation: number;
    configuration_sha256: string;
    accepting: number;
    paused: number;
  }>();
}
async function rowCount(table: string) {
  return (await env.MAIL_CATALOG.prepare(`SELECT count(*) AS n FROM ${table}`).first<{
    n: number;
  }>())!.n;
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_ARCHIVE.delete([DISPATCH_CONFIG_KEY, ROUTING_POLICY_KEY]);
  await env.MAIL_CATALOG.batch(
    [
      "routing_destination_fields",
      "routing_rules",
      "routing_owners",
      "routing_rule_sets",
      "routing_policies",
      "routing_dispatch_control",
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
  // Rules, destinations and the prompt never reach logs.
  const text = JSON.stringify(logs);
  for (const value of [SECRET, PROMPT, "synthetic-secret", "destination.example.com"])
    expect(text).not.toContain(value);
});

describe("routing configuration import", () => {
  it("copies the active artifact into rows that rebuild the same configuration", async () => {
    await configure();
    expect(await activateRoutingDispatch(env, {})).toBe("active");
    const r2 = (await loadR2DispatchConfiguration(env.MAIL_ARCHIVE))!;
    expect((await control())?.configuration_sha256).toBe(r2.configurationSha256);

    const result = await importRoutingConfiguration(env, operator, Date.UTC(2026, 11, 12));
    expect(v.is(toolOutputSchemas.import_routing_configuration, result)).toBe(true);
    expect(result.rule_set).toMatchObject({
      status: "imported",
      rule_set_id: 7,
      previous_configuration_sha256: r2.configurationSha256,
    });
    expect(result.policy).toEqual({ status: "absent", policy_id: null });
    expect(logs).toContainEqual([
      JSON.stringify({
        event: "routing_configuration_import",
        principal_id: operator.id,
        rule_set: "imported",
        rule_set_id: 7,
        policy: "absent",
        policy_id: null,
      }),
    ]);

    const set = (await readRuleSet(env.MAIL_CATALOG))!;
    expect(set).toMatchObject({
      id: 7,
      createdBy: operator.id,
      operation: "import",
      generation: 2,
      fallback: "unresolved",
      notifyReceivedAfter: artifact.notifyReceivedAfter,
      destination: artifact.destination,
      owners: [
        { pluginId: PLUGIN, ref: "default", priority: 1, enabled: true, manifestJson: MANIFEST },
      ],
    });
    expect(set.rules.map((rule) => rule.id)).toEqual(["synthetic-ignore", "synthetic-secret"]);
    expect(set.rules[1]).toEqual({
      ...routing.rules[0],
      addedAt: null,
      changedAt: null,
    });

    // Dispatch now reads D1: the same decisions, the hash of the rows, and the control row
    // moved to that hash in the same write, so dispatch carries on without a drain.
    const loaded = (await loadDispatchConfiguration(env))!;
    expect(loaded.stored?.id).toBe(7);
    expect(loaded.etag).toBeNull();
    expect(loaded.destinationSha256).toBe(r2.destinationSha256);
    expect(loaded.artifact.revision).toBe(7);
    expect(loaded.configurationSha256).toBe(
      (result.rule_set as { configuration_sha256: string }).configuration_sha256,
    );
    expect(await control()).toMatchObject({
      revision: 7,
      configuration_sha256: loaded.configurationSha256,
      accepting: 1,
    });
    expect(await readRuleLabels(env)).toEqual(new Map([["synthetic-secret", "Synthetic notice"]]));

    // An edit to the R2 object no longer changes what dispatch reads.
    await configure({ ...artifact, enabled: false });
    expect((await loadDispatchConfiguration(env))!.artifact.enabled).toBe(true);
  });

  it("keeps an HTTPS destination with its offer fields in order", async () => {
    const destination = {
      id: "synthetic-https",
      adapter: {
        kind: "https",
        offerUrl: "https://destination.example.com/offer",
        statusUrl: "https://destination.example.com/status",
        authRef: "synthetic-auth",
        serviceRef: null,
        timeoutMs: 2000,
      },
      offerFields: ["text", "subject", "from"],
    };
    await activate({ ...artifact, destination });
    const r2 = (await loadR2DispatchConfiguration(env.MAIL_ARCHIVE))!;
    expect((await importRoutingConfiguration(env, operator)).rule_set.status).toBe("imported");
    const loaded = (await loadDispatchConfiguration(env))!;
    expect(loaded.artifact.destination).toEqual(destination);
    expect(loaded.destinationSha256).toBe(r2.destinationSha256);
  });

  it("keeps a disabled owner-only artifact without a cutoff", async () => {
    const value = { ...artifact, enabled: false, destination: null };
    delete (value as { notifyReceivedAfter?: string }).notifyReceivedAfter;
    await configure(value);
    // A disabled artifact is never activated, so its control row is seeded by hand.
    const r2 = (await loadR2DispatchConfiguration(env.MAIL_ARCHIVE))!;
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO routing_dispatch_control(id,revision,generation,configuration_sha256,destination_sha256,accepting,paused) VALUES(1,7,2,?,?,1,0)",
    )
      .bind(r2.configurationSha256, r2.destinationSha256)
      .run();
    expect((await importRoutingConfiguration(env, operator)).rule_set.status).toBe("imported");
    const loaded = (await loadDispatchConfiguration(env))!;
    expect(loaded.artifact).toMatchObject({ enabled: false, destination: null });
    expect(loaded.artifact.notifyReceivedAfter).toBeUndefined();
  });

  it("keeps the hash of owners listed out of order, so dispatch carries on", async () => {
    const second = MANIFEST.replace(`"${PLUGIN}"`, '"synthetic-alpha-owner"');
    const value = {
      ...artifact,
      routing: {
        configJson: JSON.stringify({
          ...routing,
          adoptions: [
            { pluginId: PLUGIN, ref: "default", priority: 5, enabled: true },
            { pluginId: "synthetic-alpha-owner", ref: "named", priority: 1, enabled: false },
          ],
        }),
        manifests: [{ json: MANIFEST }, { json: second }],
      },
    };
    await activate(value);
    expect((await importRoutingConfiguration(env, operator)).rule_set.status).toBe("imported");
    const loaded = (await loadDispatchConfiguration(env))!;
    expect(loaded.stored?.owners.map((owner) => owner.pluginId)).toEqual([
      "synthetic-alpha-owner",
      PLUGIN,
    ]);
    expect((await control())?.configuration_sha256).toBe(loaded.configurationSha256);
  });

  it("refuses rows the validator refuses: no labels shown, no destination of an unknown kind", async () => {
    await activate();
    await importRoutingConfiguration(env, operator);
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_rules SET label=? WHERE rule_id='synthetic-secret'",
    )
      .bind("bad\u202elabel")
      .run();
    expect(await readRuleLabels(env)).toEqual(new Map());
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_rule_sets SET destination_kind='synthetic-kind'",
    ).run();
    await expect(readRuleSet(env.MAIL_CATALOG)).rejects.toThrow("Invalid destination kind");
    await expect(loadDispatchConfiguration(env)).rejects.toThrow();
  });

  it("writes nothing the second time", async () => {
    await activate();
    await env.MAIL_ARCHIVE.put(ROUTING_POLICY_KEY, JSON.stringify(policy));
    expect((await importRoutingConfiguration(env, operator)).rule_set.status).toBe("imported");
    const again = await importRoutingConfiguration(env, operator);
    expect(again.rule_set).toEqual({ status: "already_imported", rule_set_id: 7 });
    expect(again.policy).toEqual({ status: "already_imported", policy_id: 1 });
    expect(await rowCount("routing_rule_sets")).toBe(1);
    expect(await rowCount("routing_policies")).toBe(1);
  });

  it("reports absent objects and writes no rows", async () => {
    const result = await importRoutingConfiguration(env, operator);
    expect(result.rule_set).toEqual({ status: "absent", rule_set_id: null });
    expect(result.policy).toEqual({ status: "absent", policy_id: null });
    expect(await rowCount("routing_rule_sets")).toBe(0);
    expect(await loadDispatchConfiguration(env)).toBeNull();
  });

  it("refuses an artifact that dispatch is not active on yet, writing nothing", async () => {
    // A pass that read the R2 artifact before the import could otherwise seed or activate
    // the control row under the R2 hash afterwards, and every later pass would be stale.
    await configure();
    await expect(importRoutingConfiguration(env, operator)).rejects.toMatchObject({
      code: "import_conflict",
    });
    expect(await control()).toBeNull();
    await activate({ ...artifact, revision: 6 });
    const before = await control();
    await configure();
    await expect(importRoutingConfiguration(env, operator)).rejects.toMatchObject({
      code: "import_conflict",
    });
    expect(await control()).toEqual(before);
    expect(await rowCount("routing_rule_sets")).toBe(0);
    expect(logs).toContainEqual([
      JSON.stringify({
        event: "routing_configuration_import",
        principal_id: operator.id,
        rule_set: "import_conflict",
        rule_set_id: null,
        policy: null,
        policy_id: null,
      }),
    ]);
  });

  it("refuses text that D1 cannot store as it is", async () => {
    await activate({
      ...artifact,
      routing: {
        ...artifact.routing,
        configJson: JSON.stringify({
          ...routing,
          rules: [{ ...routing.rules[0], label: "Synthetic \ud800 notice" }, routing.rules[1]],
        }),
      },
    });
    await expect(importRoutingConfiguration(env, operator)).rejects.toMatchObject({
      code: "import_mismatch",
    });
    expect(await rowCount("routing_rule_sets")).toBe(0);
  });

  it("refuses policy instructions that D1 cannot store as they are", async () => {
    await env.MAIL_ARCHIVE.put(
      ROUTING_POLICY_KEY,
      JSON.stringify({ ...policy, instructions: "synthetic \ud800 prompt" }),
    );
    await expect(importRoutingConfiguration(env, operator)).rejects.toMatchObject({
      code: "import_mismatch",
    });
    expect(await rowCount("routing_policies")).toBe(0);
  });

  it("refuses a pinned manifest that no adoption names, which rows cannot hold", async () => {
    await activate({
      ...artifact,
      routing: {
        configJson: JSON.stringify({ ...routing, adoptions: [] }),
        manifests: [{ json: MANIFEST }],
      },
    });
    await expect(importRoutingConfiguration(env, operator)).rejects.toMatchObject({
      code: "import_mismatch",
    });
    expect(await rowCount("routing_rule_sets")).toBe(0);
  });

  it("writes neither part when the policy is refused", async () => {
    await activate();
    await env.MAIL_ARCHIVE.put(ROUTING_POLICY_KEY, JSON.stringify({ ...policy, model: "gpt" }));
    await expect(importRoutingConfiguration(env, operator)).rejects.toMatchObject({
      code: "configuration_invalid",
    });
    expect(await rowCount("routing_rule_sets")).toBe(0);
    expect(await rowCount("routing_policies")).toBe(0);
  });

  it("refuses when the control row is past the artifact, writing nothing", async () => {
    await configure({ ...artifact, revision: 8 });
    expect(await activateRoutingDispatch(env, {})).toBe("active");
    const before = await control();
    await configure();
    await expect(importRoutingConfiguration(env, operator)).rejects.toMatchObject({
      code: "import_conflict",
    });
    expect(await rowCount("routing_rule_sets")).toBe(0);
    expect(await rowCount("routing_rules")).toBe(0);
    expect(await control()).toEqual(before);
  });

  it("refuses when the control row holds another configuration at the same revision", async () => {
    await configure({
      ...artifact,
      routing: {
        ...artifact.routing,
        configJson: JSON.stringify({ ...routing, fallback: "ignore" }),
      },
    });
    expect(await activateRoutingDispatch(env, {})).toBe("active");
    const before = await control();
    await configure();
    await expect(importRoutingConfiguration(env, operator)).rejects.toMatchObject({
      code: "import_conflict",
    });
    expect(await rowCount("routing_rule_sets")).toBe(0);
    expect(await control()).toEqual(before);
  });

  it("refuses an artifact the loader refuses", async () => {
    await env.MAIL_ARCHIVE.put(DISPATCH_CONFIG_KEY, "{");
    await expect(importRoutingConfiguration(env, operator)).rejects.toMatchObject({
      code: "configuration_invalid",
    });
    expect(await rowCount("routing_rule_sets")).toBe(0);
  });
});

describe("classifier policy in D1", () => {
  it("serves the imported policy with the same meaning and a new version", async () => {
    await env.MAIL_ARCHIVE.put(ROUTING_POLICY_KEY, JSON.stringify(policy));
    const r2 = (await loadRoutingPolicy(env))!;
    expect(r2.object.etag).toMatch(/^r2:/);
    expect((await routingPolicyVersion(env))?.etag).toBe(r2.object.etag);

    expect((await importRoutingConfiguration(env, operator)).policy).toEqual({
      status: "imported",
      policy_id: 1,
    });
    expect(await readPolicy(env.MAIL_CATALOG)).toMatchObject({
      id: 1,
      operation: "import",
      instructions: PROMPT,
      linkSelectionEnabled: null,
    });
    const d1 = (await loadRoutingPolicy(env))!;
    expect(d1.object.etag).toBe("d1:1");
    expect((await routingPolicyVersion(env))?.etag).toBe("d1:1");
    expect(JSON.parse(d1.input.text)).toEqual(policy);
    expect(d1.input.bytes).toEqual(new TextEncoder().encode(d1.input.text));

    // A later R2 edit has no effect.
    await env.MAIL_ARCHIVE.put(ROUTING_POLICY_KEY, JSON.stringify({ ...policy, enabled: false }));
    expect(JSON.parse((await loadRoutingPolicy(env))!.input.text).enabled).toBe(true);
  });

  it("keeps the link selection switch", async () => {
    await env.MAIL_ARCHIVE.put(
      ROUTING_POLICY_KEY,
      JSON.stringify({ ...policy, linkSelection: { enabled: false } }),
    );
    await importRoutingConfiguration(env, operator);
    expect(JSON.parse((await loadRoutingPolicy(env))!.input.text).linkSelection).toEqual({
      enabled: false,
    });
  });

  it("refuses a policy the schema refuses", async () => {
    await env.MAIL_ARCHIVE.put(ROUTING_POLICY_KEY, JSON.stringify({ ...policy, model: "gpt" }));
    await expect(importRoutingConfiguration(env, operator)).rejects.toMatchObject({
      code: "configuration_invalid",
    });
    expect(await rowCount("routing_policies")).toBe(0);
    expect(logs).toContainEqual([
      JSON.stringify({
        event: "routing_configuration_import",
        principal_id: operator.id,
        rule_set: null,
        rule_set_id: null,
        policy: "configuration_invalid",
        policy_id: null,
      }),
    ]);
  });
});

describe("import tool", () => {
  async function clientFor(principal: MailPrincipal) {
    const client = new Client({ name: "synthetic-operator", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        fetch: async (url, init) =>
          handleMcp(new Request(url, init), { ...env, EMAIL: {} as SendEmail }, principal),
      }),
    );
    return client;
  }

  it("needs both routing scopes", async () => {
    await configure();
    await expect(
      dispatchMailTool("import_routing_configuration", {}, env as never, routingReader, BASE),
    ).rejects.toMatchObject({ code: "forbidden" });
    const client = await clientFor(routingReader);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).not.toContain("import_routing_configuration");
    } finally {
      await client.close();
    }
    expect(await rowCount("routing_rule_sets")).toBe(0);
  });

  it("imports for an operator and returns codes for refusals", async () => {
    await configure({ ...artifact, revision: 8 });
    expect(await activateRoutingDispatch(env, {})).toBe("active");
    await configure();
    const client = await clientFor(operator);
    try {
      const tool = (await client.listTools()).tools.find(
        (entry) => entry.name === "import_routing_configuration",
      );
      expect(tool?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      });
      const refused = await client.callTool({
        name: "import_routing_configuration",
        arguments: {},
      });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toEqual({ error: { code: "import_conflict" } });

      await env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_control").run();
      await activate();
      const result = await client.callTool({ name: "import_routing_configuration", arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        rule_set: { status: "imported", rule_set_id: 7 },
        imported_by: operator.id,
      });
    } finally {
      await client.close();
    }
  });
});
