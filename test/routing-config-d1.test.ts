import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readPolicy, readRuleSet, ruleSetStatements } from "../src/routing/routing-config-store.ts";
import {
  compileRuleSet,
  DispatchConfigurationUnavailableError,
  loadDispatchConfiguration,
  readRuleLabels,
} from "../src/routing/routing-dispatch-config.ts";
import { activateRoutingDispatch } from "../src/routing/routing-dispatch-control.ts";
import { loadRoutingPolicy, routingPolicyVersion } from "../src/routing/routing-policy.ts";
import {
  clearRoutingConfiguration,
  fixtureRuleSet,
  storePolicy,
  storeRuleSet,
} from "./routing-store.ts";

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
  adoptions: [{ pluginId: PLUGIN, ref: "owner", priority: 1, enabled: true }],
  rules: [
    // Out of priority order on purpose: D1 returns rules by priority.
    {
      id: "synthetic-secret",
      priority: 20,
      match: `from == "${SECRET}"`,
      outcome: "notify",
      category: "notice",
      urgent: true,
      label: "Synthetic notice",
    },
    { id: "synthetic-ignore", priority: 10, match: 'subject.contains("x")', outcome: "ignore" },
  ],
  fallback: "unresolved",
};
const artifact = {
  revision: 7,
  generation: 2,
  enabled: true,
  routing: { configJson: JSON.stringify(routing), manifests: [{ json: MANIFEST }] },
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

/** As the manifests above, at another version and with the given fields. */
const goldenManifest = (pluginId: string, more: object) =>
  JSON.stringify({
    schemaVersion: 1,
    pluginId,
    version: "1.2.0",
    protocol: "fumi-offer-v1",
    mode: "exclusive",
    inputFields: ["subject"],
    capabilities: ["offer"],
    match: 'subject.contains("synthetic")',
    ...more,
  });

async function activate(value: unknown = artifact) {
  await storeRuleSet(value);
  expect(await activateRoutingDispatch(env)).toBe("active");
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
  for (const value of [SECRET, PROMPT, "synthetic-secret", "tayori.takuk.me"])
    expect(text).not.toContain(value);
});

describe("rule sets in D1", () => {
  it("stores a rule set as rows that give the same configuration", async () => {
    const original = await compileRuleSet(fixtureRuleSet(artifact as never));
    await activate();
    const set = (await readRuleSet(env.MAIL_CATALOG))!;
    expect(set).toMatchObject({
      id: 7,
      operation: "import",
      generation: 2,
      fallback: "unresolved",
      notifyReceivedAfter: artifact.notifyReceivedAfter,
      owners: [
        { pluginId: PLUGIN, ref: "owner", priority: 1, enabled: true, manifestJson: MANIFEST },
      ],
    });
    // Rules come back in evaluation order.
    expect(set.rules.map((rule) => rule.id)).toEqual(["synthetic-ignore", "synthetic-secret"]);
    expect(set.rules[1]).toEqual({ ...routing.rules[0], addedAt: null, changedAt: null });
    const loaded = (await loadDispatchConfiguration(env))!;
    expect(loaded.stored.id).toBe(7);
    expect(loaded.configurationSha256).toBe(original.configurationSha256);
    expect(loaded.adoptions).toEqual(original.adoptions);
    // A Worker of before reads the receiver here, and checks the hash (#806).
    expect(
      await env.MAIL_CATALOG.prepare(`SELECT destination_id,destination_kind,destination_url,
        destination_auth_ref,destination_timeout_ms FROM routing_rule_sets WHERE id=7`)
        .raw()
        .then((found) => found[0]),
    ).toEqual(["tayori", "webhook", "https://tayori.takuk.me/in/fumi", "tayori-fumi", 5000]);
    expect(await control()).toEqual({
      revision: 7,
      configuration_sha256: loaded.configurationSha256,
    });
    expect(await readRuleLabels(env)).toEqual(new Map([["synthetic-secret", "Synthetic notice"]]));
  });

  it("names the stored rows by the digests of the configuration object they replaced", async () => {
    // Taken from the code that still built that object and parsed it again (fumi#771). The
    // control row holds the first two: another value for the same rows would stop dispatch.
    const golden = {
      ...artifact,
      routing: {
        configJson: JSON.stringify({
          schemaVersion: 1,
          adoptions: [
            { pluginId: PLUGIN, ref: "owner", priority: 2, enabled: true },
            { pluginId: "synthetic-observer", ref: "observer", priority: 1, enabled: false },
          ],
          rules: [
            {
              id: "synthetic-push",
              priority: 1,
              match: "hasCode || hasSignInLink",
              label: "Synthetic code",
              push: true,
            },
            {
              id: "synthetic-notify",
              priority: 20,
              match: 'from == "sender@example.com"',
              outcome: "notify",
              category: "notice",
              urgent: true,
              label: "Synthetic notice",
            },
            {
              id: "synthetic-spam",
              priority: 10,
              match: 'subject.contains("x")',
              outcome: "ignore",
              spam: true,
              expiresAt: "2027-02-01T00:00:00.000Z",
            },
            {
              id: "synthetic-leave",
              priority: 10,
              match: 'dmarc == "fail"',
              outcome: "leave",
              push: true,
            },
          ],
          fallback: "unresolved",
        }),
        manifests: [
          { json: goldenManifest(PLUGIN, { offerInputFields: ["subject", "signIn"] }) },
          { json: goldenManifest("synthetic-observer", { mode: "observer" }) },
        ],
      },
    };
    await storeRuleSet(golden);
    const loaded = (await loadDispatchConfiguration(env))!;
    expect([loaded.configurationSha256, loaded.router.configurationSha256]).toEqual([
      "a54b558bd5f36d6ac62ea7a960762aeeae54f379e557cf12e33f02e7a1b22399",
      "e3908d9b36797cd87078e401a6148f56d326ee947827b505c385b678669c7364",
    ]);
    await storeRuleSet({
      revision: 8,
      generation: 3,
      enabled: false,
      routing: {
        configJson: JSON.stringify({
          schemaVersion: 1,
          adoptions: [],
          rules: [],
          fallback: "leave",
        }),
        manifests: [],
      },
    });
    const ownerOnly = (await loadDispatchConfiguration(env))!;
    expect([ownerOnly.configurationSha256, ownerOnly.router.configurationSha256]).toEqual([
      "faee2232df3c61b8560c949e20a36e044bf31b7d05a1e8f245094ea1a7526e42",
      "f552113f2f601ebba4213ae4ada1820aeb6534317354dc78dae105091796da97",
    ]);
  });

  it("compiles a rule set once, and a newer one at once", async () => {
    await activate();
    const first = (await loadDispatchConfiguration(env))!;
    expect(await loadDispatchConfiguration(env)).toBe(first);
    // Nobody may change what the next caller gets.
    for (const rule of [first.stored.rules[0]!, first.router.config.rules[0]!])
      expect(() => {
        rule.match = "true";
      }).toThrow(TypeError);
    const { stored } = first;
    const next = { ...stored, id: 8, createdAt: stored.createdAt + 1, fallback: "leave" as const };
    await env.MAIL_CATALOG.batch(ruleSetStatements(env.MAIL_CATALOG, next, 7));
    const second = (await loadDispatchConfiguration(env))!;
    expect(second).not.toBe(first);
    expect(second.stored).toMatchObject({ id: 8, fallback: "leave" });
    // What is kept is no answer while D1 cannot say which set is the newest.
    vi.spyOn(env.MAIL_CATALOG, "withSession").mockImplementation(() => {
      throw new Error("Synthetic outage");
    });
    await expect(loadDispatchConfiguration(env)).rejects.toThrow(
      DispatchConfigurationUnavailableError,
    );
  });

  it("keeps a disabled owner-only rule set without a cutoff", async () => {
    const value = { ...artifact, enabled: false };
    delete (value as { notifyReceivedAfter?: string }).notifyReceivedAfter;
    await storeRuleSet(value);
    const loaded = (await loadDispatchConfiguration(env))!;
    expect(loaded.stored).toMatchObject({
      enabled: false,
      notifyReceivedAfter: null,
    });
  });

  it("orders owners by priority, so the hash is the same however they were listed", async () => {
    const second = MANIFEST.replace(`"${PLUGIN}"`, '"synthetic-alpha-owner"');
    const value = {
      ...artifact,
      routing: {
        configJson: JSON.stringify({
          ...routing,
          adoptions: [
            { pluginId: PLUGIN, ref: "owner", priority: 5, enabled: true },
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

  it("shows no label that the validator refuses", async () => {
    await activate();
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_rules SET label=? WHERE rule_id='synthetic-secret'",
    )
      .bind("bad\u202elabel")
      .run();
    expect(await readRuleLabels(env)).toEqual(new Map());
  });

  it("names no rule when the labels cannot be read, and logs why without the configuration", async () => {
    await activate();
    const failing = {
      withSession: () => {
        throw new TypeError(SECRET);
      },
    } as unknown as D1Database;
    expect(await readRuleLabels({ MAIL_CATALOG: failing })).toEqual(new Map());
    expect(logs).toContainEqual([
      JSON.stringify({ event: "rule_labels_read_failed", error: "TypeError" }),
    ]);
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
