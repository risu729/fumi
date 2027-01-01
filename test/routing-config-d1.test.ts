import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readPolicy, readRuleSet } from "../src/routing/routing-config-store.ts";
import {
  loadDispatchConfiguration,
  parseDispatchArtifact,
  readRuleLabels,
} from "../src/routing/routing-dispatch-config.ts";
import { activateRoutingDispatch } from "../src/routing/routing-dispatch.ts";
import { loadRoutingPolicy, routingPolicyVersion } from "../src/routing/routing-policy.ts";
import { clearRoutingConfiguration, storePolicy, storeRuleSet } from "./routing-store.ts";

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
  // Keys in another order than fumi writes them: storing keeps the meaning.
  instructions: PROMPT,
  schemaVersion: 1,
  enabled: true,
  provider: "anthropic",
  model: "claude-haiku-5-5",
  maxCallsPerDay: 300,
  minimumConfidence: 0.65,
  allowModelIgnore: true,
};

async function activate(value: unknown = artifact) {
  await storeRuleSet(value);
  expect(await activateRoutingDispatch(env, {})).toBe("active");
}
async function control() {
  return env.MAIL_CATALOG.prepare(
    "SELECT revision,configuration_sha256 FROM routing_dispatch_control WHERE id=1",
  ).first<{ revision: number; configuration_sha256: string }>();
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await clearRoutingConfiguration();
  await env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_control").run();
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

describe("rule sets in D1", () => {
  it("stores an artifact as rows that rebuild the same configuration", async () => {
    const original = await parseDispatchArtifact(JSON.stringify(artifact));
    await activate();
    const set = (await readRuleSet(env.MAIL_CATALOG))!;
    expect(set).toMatchObject({
      id: 7,
      operation: "import",
      generation: 2,
      fallback: "unresolved",
      notifyReceivedAfter: artifact.notifyReceivedAfter,
      destination: artifact.destination,
      owners: [
        { pluginId: PLUGIN, ref: "default", priority: 1, enabled: true, manifestJson: MANIFEST },
      ],
    });
    // Rules come back in evaluation order.
    expect(set.rules.map((rule) => rule.id)).toEqual(["synthetic-ignore", "synthetic-secret"]);
    expect(set.rules[1]).toEqual({ ...routing.rules[0], addedAt: null, changedAt: null });
    const loaded = (await loadDispatchConfiguration(env))!;
    expect(loaded.stored.id).toBe(7);
    expect(loaded.destinationSha256).toBe(original.destinationSha256);
    expect(loaded.artifact.revision).toBe(7);
    expect(loaded.adoptions).toEqual(original.adoptions);
    // Dispatch activates on the hash of the rows.
    expect(await control()).toEqual({
      revision: 7,
      configuration_sha256: loaded.configurationSha256,
    });
    expect(await readRuleLabels(env)).toEqual(new Map([["synthetic-secret", "Synthetic notice"]]));
  });

  it("keeps an RPC destination with its offer fields in order and rejects retired https/service kinds", async () => {
    const destination = {
      id: "synthetic-rpc",
      adapter: {
        kind: "rpc" as const,
        serviceRef: "default",
        timeoutMs: 2000,
      },
      offerFields: ["text", "subject", "from"],
    };
    const value = { ...artifact, destination };
    const original = await parseDispatchArtifact(JSON.stringify(value));
    await activate(value);
    const loaded = (await loadDispatchConfiguration(env))!;
    expect(loaded.artifact.destination).toEqual(destination);
    expect(loaded.destinationSha256).toBe(original.destinationSha256);

    await Promise.all(
      (["https", "service"] as const).map((kind) =>
        expect(
          parseDispatchArtifact(
            JSON.stringify({
              ...artifact,
              destination: {
                id: `synthetic-${kind}`,
                adapter: {
                  kind,
                  offerUrl: "https://destination.example.com/offer",
                  statusUrl: "https://destination.example.com/status",
                  authRef: "synthetic-auth",
                  serviceRef: kind === "service" ? "default" : null,
                  timeoutMs: 2000,
                },
                offerFields: [],
              },
            }),
          ),
        ).rejects.toThrow(),
      ),
    );
  });

  it("keeps a disabled owner-only artifact without a cutoff", async () => {
    const value = { ...artifact, enabled: false, destination: null };
    delete (value as { notifyReceivedAfter?: string }).notifyReceivedAfter;
    await storeRuleSet(value);
    const loaded = (await loadDispatchConfiguration(env))!;
    expect(loaded.artifact).toMatchObject({ enabled: false, destination: null });
    expect(loaded.artifact.notifyReceivedAfter).toBeUndefined();
  });

  it("orders owners by priority, so the hash is the same however they were listed", async () => {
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
    const loaded = (await loadDispatchConfiguration(env))!;
    expect(loaded.stored.owners.map((owner) => owner.pluginId)).toEqual([
      "synthetic-alpha-owner",
      PLUGIN,
    ]);
    expect((await control())?.configuration_sha256).toBe(loaded.configurationSha256);
  });

  it("refuses rows the validator refuses: no labels shown, no destination of an unknown kind", async () => {
    await activate();
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_rules SET label=? WHERE rule_id='synthetic-secret'",
    )
      .bind("bad\u202elabel")
      .run();
    expect(await readRuleLabels(env)).toEqual(new Map());
    for (const kind of ["synthetic-kind", "https", "service"]) {
      // oxlint-disable-next-line no-await-in-loop -- Each update mutates the same singleton row in place.
      await env.MAIL_CATALOG.prepare("UPDATE routing_rule_sets SET destination_kind=?")
        .bind(kind)
        .run();
      // oxlint-disable-next-line no-await-in-loop -- Must assert immediately after each row mutation.
      await expect(readRuleSet(env.MAIL_CATALOG)).rejects.toThrow("Invalid destination kind");
      // oxlint-disable-next-line no-await-in-loop -- Must assert immediately after each row mutation.
      await expect(loadDispatchConfiguration(env)).rejects.toThrow();
    }
  });

  it("has no configuration while no rule set is stored", async () => {
    expect(await loadDispatchConfiguration(env)).toBeNull();
    expect(await readRuleLabels(env)).toEqual(new Map());
  });
});

describe("classifier policy in D1", () => {
  it("serves the newest policy in the policy object's form, versioned by its id", async () => {
    expect(await loadRoutingPolicy(env)).toBeNull();
    expect(await routingPolicyVersion(env)).toBeNull();
    await storePolicy(policy);
    expect(await readPolicy(env.MAIL_CATALOG)).toMatchObject({
      id: 1,
      instructions: PROMPT,
      linkSelectionEnabled: null,
    });
    const loaded = (await loadRoutingPolicy(env))!;
    expect(loaded.object.etag).toBe("d1:1");
    expect((await routingPolicyVersion(env))?.etag).toBe("d1:1");
    expect(JSON.parse(loaded.input.text)).toEqual(policy);
    expect(loaded.input.bytes).toEqual(new TextEncoder().encode(loaded.input.text));
    await storePolicy({ ...policy, enabled: false });
    expect((await routingPolicyVersion(env))?.etag).toBe("d1:2");
    expect(JSON.parse((await loadRoutingPolicy(env))!.input.text).enabled).toBe(false);
  });

  it("keeps the link selection switch", async () => {
    await storePolicy({ ...policy, linkSelection: { enabled: false } });
    expect(JSON.parse((await loadRoutingPolicy(env))!.input.text).linkSelection).toEqual({
      enabled: false,
    });
  });
});
