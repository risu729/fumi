import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchDigest } from "../src/plugin-offer.ts";
import type { MailPrincipal } from "../src/principal.ts";
import { importRoutingConfiguration } from "../src/routing-config-import.ts";
import { readRuleSet } from "../src/routing-config-store.ts";
import { DISPATCH_CONFIG_KEY, loadDispatchConfiguration } from "../src/routing-dispatch-config.ts";
import {
  activateRoutingDispatch,
  drainRoutingDispatch,
  repairRoutingDispatch,
  routingDispatchStatus,
} from "../src/routing-dispatch.ts";
import {
  compareManifestVersions,
  repinOwnerManifests,
  SIGHTING_MAX_AGE_MS,
} from "../src/routing-owner-repin.ts";
import { OWNER_MANIFEST_PRINCIPAL, RULE_REVISION_PREFIX } from "../src/routing-rule-changes.ts";
import { ROUTING_CONFIG_KEY } from "../src/routing-shadow-runtime.ts";

// Synthetic owners only.
const PLUGIN = "synthetic-owner";
function manifest(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    pluginId: PLUGIN,
    version: "1.0.0",
    protocol: "fumi-offer-v1",
    mode: "exclusive",
    inputFields: ["subject"],
    offerInputFields: ["subject"],
    capabilities: ["offer"],
    match: 'subject.contains("synthetic")',
    ...overrides,
  });
}
const PINNED = manifest();
const NEXT = manifest({ version: "1.1.0", offerInputFields: ["subject", "text"] });
const rules = (ref: string, enabled = true) =>
  JSON.stringify({
    schemaVersion: 1,
    adoptions: [{ pluginId: PLUGIN, ref, priority: 1, enabled }],
    rules: [{ id: "synthetic-review", priority: 1, match: "true", outcome: "review" }],
    fallback: "unresolved",
  });
function artifact(ref = "default", enabled = true) {
  return {
    schemaVersion: 1,
    revision: 4,
    generation: 2,
    enabled: true,
    routing: { configJson: rules(ref, enabled), manifests: [{ json: PINNED }] },
    destination: null,
  };
}

/** An owner whose `manifest()` returns the queued bytes in turn, the last one repeated. */
function owner(...publications: (string | Error)[]) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async manifest() {
      const next = publications[Math.min(calls, publications.length - 1)]!;
      calls += 1;
      if (next instanceof Error) throw next;
      return { json: next, sha256: await dispatchDigest(next) };
    },
  };
}
function environment(binding: unknown, bucket: R2Bucket = env.MAIL_ARCHIVE) {
  const value = {
    MAIL_ARCHIVE: bucket,
    MAIL_CATALOG: env.MAIL_CATALOG,
    ROUTING_DISPATCH_RPC: binding,
    ROUTING_RPC_OWNERS: JSON.stringify([{ ref: "named", identity: "synthetic" }]),
    ROUTING_OWNER_RPC_0: binding,
  };
  return value;
}
async function configure(config: unknown = artifact(), activate = true) {
  await env.MAIL_ARCHIVE.put(DISPATCH_CONFIG_KEY, JSON.stringify(config));
  if (activate) expect(await activateRoutingDispatch(env, {})).toBe("active");
}
async function stored() {
  return (await loadDispatchConfiguration(env))!;
}
async function sightings() {
  return (
    await env.MAIL_CATALOG.prepare(
      "SELECT plugin_id,sha256 FROM routing_owner_manifest_sightings",
    ).all<{ plugin_id: string; sha256: string }>()
  ).results;
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_ARCHIVE.delete([DISPATCH_CONFIG_KEY, ROUTING_CONFIG_KEY]);
  const revisions = await env.MAIL_ARCHIVE.list({ prefix: RULE_REVISION_PREFIX });
  if (revisions.objects.length)
    await env.MAIL_ARCHIVE.delete(revisions.objects.map((object) => object.key));
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_outbox"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_jobs"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_control"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_owner_manifest_sightings"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_destination_fields"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_rules"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_owners"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_rule_sets"),
  ]);
});

describe("manifest versions", () => {
  it.each([
    ["1.0.0", "1.0.0", 0],
    ["1.10.0", "1.9.0", 1],
    ["1.0.0", "1.0.1", -1],
    ["2", "1.9.9", 1],
    ["1.0", "1.0.0", 0],
    ["1.0.0-beta", "1.0.0-alpha", 1],
    ["1.0.0", "1.0.0-rc.1", 1],
    ["1.0.0-rc.1", "1.0.0-rc.1.1", -1],
    ["1.0.0-rc.2", "1.0.0-rc.10", -1],
    ["1.0.0-1", "1.0.0-alpha", -1],
    ["01.5", "1.3", 1],
    ["1.3", "01.5", -1],
    ["1.00", "1.0", 0],
    ["99999999999999999999", "99999999999999999998", 1],
    ["1.a", "1.2", 1],
  ])("compares %s with %s", (a, b, sign) => {
    expect(Math.sign(compareManifestVersions(a, b))).toBe(sign);
  });
});

describe("owner manifest re-pin", () => {
  it("does nothing without a dispatch artifact", async () => {
    const binding = owner(NEXT);
    expect(await repinOwnerManifests(environment(binding))).toEqual({
      status: "disabled",
      owners: [],
    });
    expect(binding.calls).toBe(0);
  });

  it("leaves the artifact alone while the owner publishes the pinned bytes", async () => {
    await configure();
    const before = await stored();
    const binding = owner(PINNED);
    expect(await repinOwnerManifests(environment(binding))).toEqual({
      status: "checked",
      owners: [{ pluginId: PLUGIN, outcome: "unchanged" }],
    });
    expect((await stored()).etag).toBe(before.etag);
    expect(await sightings()).toEqual([]);
  });

  it("pins new bytes seen on two passes as the next revision, without activating it", async () => {
    await configure();
    const before = await stored();
    const binding = owner(NEXT);
    const run = environment(binding);
    expect(await repinOwnerManifests(run)).toEqual({
      status: "checked",
      owners: [{ pluginId: PLUGIN, outcome: "first_sighting" }],
    });
    expect((await stored()).artifact.revision).toBe(4);
    expect(await sightings()).toEqual([{ plugin_id: PLUGIN, sha256: await dispatchDigest(NEXT) }]);

    expect(await repinOwnerManifests(run)).toEqual({
      status: "pinned",
      owners: [{ pluginId: PLUGIN, outcome: "pinned" }],
    });
    const after = await stored();
    expect(after.artifact.revision).toBe(5);
    expect(after.artifact.generation).toBe(before.artifact.generation);
    expect(after.destinationSha256).toBe(before.destinationSha256);
    expect(after.artifact.routing.configJson).toBe(before.artifact.routing.configJson);
    expect(after.artifact.routing.manifests).toEqual([{ json: NEXT }]);
    expect(after.adoptions[0]).toMatchObject({
      pluginId: PLUGIN,
      version: "1.1.0",
      offerInputFields: ["subject", "text"],
    });
    expect(await sightings()).toEqual([]);
    // Not activated here: the stored revision is ahead until the next repair moves to it.
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).control?.revision).toBe(4);
    await repairRoutingDispatch(env, {}, undefined, true);
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).control?.revision).toBe(5);

    // The next pass reads the bytes now pinned.
    expect((await repinOwnerManifests(run)).owners).toEqual([
      { pluginId: PLUGIN, outcome: "unchanged" },
    ]);
  });

  it("pins new bytes as a new rule set once the configuration lives in D1", async () => {
    await configure();
    const operator: MailPrincipal = {
      id: "service:synthetic-operator",
      scopes: ["mail:routing", "mail:routing:write"],
      fromAddresses: [],
    };
    expect((await importRoutingConfiguration(env, operator)).rule_set.status).toBe("imported");
    const r2 = await (await env.MAIL_ARCHIVE.get(DISPATCH_CONFIG_KEY))!.text();
    const before = await stored();
    const run = environment(owner(NEXT));
    await repinOwnerManifests(run);
    expect(await repinOwnerManifests(run)).toEqual({
      status: "pinned",
      owners: [{ pluginId: PLUGIN, outcome: "pinned" }],
    });
    const set = (await readRuleSet(env.MAIL_CATALOG))!;
    expect(set).toMatchObject({ id: 5, operation: "manifest", createdBy: "fumi", generation: 2 });
    expect(set.owners).toEqual([
      { pluginId: PLUGIN, ref: "default", priority: 1, enabled: true, manifestJson: NEXT },
    ]);
    const after = await stored();
    expect(after.artifact.routing.configJson).toBe(before.artifact.routing.configJson);
    expect(after.destinationSha256).toBe(before.destinationSha256);
    // The R2 object is no longer written.
    expect(await (await env.MAIL_ARCHIVE.get(DISPATCH_CONFIG_KEY))!.text()).toBe(r2);
    await repairRoutingDispatch(env, {}, undefined, true);
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).control?.revision).toBe(5);
  });

  it("holds when another rule set was written after the read", async () => {
    await configure();
    const operator: MailPrincipal = {
      id: "service:synthetic-operator",
      scopes: ["mail:routing", "mail:routing:write"],
      fromAddresses: [],
    };
    await importRoutingConfiguration(env, operator);
    let armed = false;
    const catalog = new Proxy(env.MAIL_CATALOG, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property !== "withSession")
          return typeof value === "function" ? value.bind(target) : value;
        return (constraint?: string) => {
          const session = target.withSession(constraint as never);
          return new Proxy(session, {
            get(inner, key) {
              const member = Reflect.get(inner, key, inner) as unknown;
              if (key !== "batch")
                return typeof member === "function" ? member.bind(inner) : member;
              return async (statements: D1PreparedStatement[]) => {
                const results = await inner.batch(statements);
                // Another writer stores a newer rule set just after the second pass read
                // the configuration (its first batch). It takes id 6, so only the newest-id
                // condition, not the primary key, stops the pass's write of id 5.
                if (armed) {
                  armed = false;
                  await target
                    .prepare(
                      "INSERT INTO routing_rule_sets(id,created_at,created_by,operation,enabled,generation,fallback) VALUES(6,1,'synthetic','settings',1,2,'unresolved')",
                    )
                    .run();
                }
                return results;
              };
            },
          });
        };
      },
    });
    const run = { ...environment(owner(NEXT)), MAIL_CATALOG: catalog };
    await repinOwnerManifests(run);
    armed = true;
    expect(await repinOwnerManifests(run)).toMatchObject({ status: "held", hold: "conflict" });
    const set = (await readRuleSet(env.MAIL_CATALOG))!;
    expect(set).toMatchObject({ id: 6, operation: "settings", owners: [] });
    // The failed batch left no child rows of id 5 behind.
    for (const table of ["routing_rule_sets", "routing_rules", "routing_owners"])
      expect(
        // oxlint-disable-next-line no-await-in-loop -- Each table is checked independently.
        await env.MAIL_CATALOG.prepare(
          `SELECT count(*) AS n FROM ${table} WHERE ${table === "routing_rule_sets" ? "id" : "rule_set_id"}=5`,
        ).first(),
      ).toEqual({ n: 0 });
  });

  it("reads a named owner through the binding its adoption names", async () => {
    await configure(artifact("named"));
    const binding = owner(NEXT);
    const run = { ...environment(undefined), ROUTING_OWNER_RPC_0: binding };
    await repinOwnerManifests(run);
    expect((await repinOwnerManifests(run)).status).toBe("pinned");
    expect(binding.calls).toBe(2);
  });

  it("starts the two-pass count again when the bytes differ between passes", async () => {
    await configure();
    const other = manifest({ version: "1.2.0" });
    const run = environment(owner(NEXT, other, other));
    await repinOwnerManifests(run);
    expect((await repinOwnerManifests(run)).owners).toEqual([
      { pluginId: PLUGIN, outcome: "first_sighting" },
    ]);
    expect((await repinOwnerManifests(run)).status).toBe("pinned");
    expect((await stored()).artifact.routing.manifests).toEqual([{ json: other }]);
  });

  it("forgets a sighting once the owner publishes the pinned bytes again", async () => {
    await configure();
    const run = environment(owner(NEXT, PINNED, NEXT));
    await repinOwnerManifests(run);
    expect((await repinOwnerManifests(run)).owners[0]!.outcome).toBe("unchanged");
    expect(await sightings()).toEqual([]);
    expect((await repinOwnerManifests(run)).owners[0]!.outcome).toBe("first_sighting");
  });

  it("keeps the pinned copy while the owner cannot be read", async () => {
    await configure();
    const before = await stored();
    const run = environment(owner(NEXT, new Error("synthetic outage"), NEXT));
    await repinOwnerManifests(run);
    expect((await repinOwnerManifests(run)).owners).toEqual([
      { pluginId: PLUGIN, outcome: "unreadable" },
    ]);
    expect((await stored()).etag).toBe(before.etag);
    // A read in between does not count against the sighting.
    expect((await repinOwnerManifests(run)).status).toBe("pinned");
  });

  it("does not read a disabled owner", async () => {
    await configure(artifact("default", false));
    const binding = owner(NEXT);
    expect((await repinOwnerManifests(environment(binding))).owners).toEqual([]);
    expect(binding.calls).toBe(0);
  });

  it.each([
    ["refused_plugin_id", manifest({ pluginId: "synthetic-other" })],
    ["refused_mode", manifest({ mode: "observer" })],
    ["refused_version", manifest({ version: "0.9.0" })],
    // New bytes need a new version: two deployments cannot take turns being pinned.
    ["refused_version", manifest({ match: 'subject.contains("other")' })],
    // The channel rule of the loader: an owner evaluated for SMS must be offered `channel`.
    ["refused_invalid", manifest({ version: "1.1.0", inputFields: ["subject", "channel"] })],
  ])("refuses %s and never records a sighting", async (outcome, json) => {
    await configure();
    const before = await stored();
    const run = environment(owner(json));
    for (let pass = 0; pass < 2; pass++)
      // oxlint-disable-next-line no-await-in-loop -- Passes run in order.
      expect((await repinOwnerManifests(run)).owners).toEqual([{ pluginId: PLUGIN, outcome }]);
    expect((await stored()).etag).toBe(before.etag);
    expect(await sightings()).toEqual([]);
  });

  it("holds confirmed bytes while dispatch is not active on the stored revision", async () => {
    await configure(artifact(), false);
    const run = environment(owner(NEXT));
    await repinOwnerManifests(run);
    expect(await repinOwnerManifests(run)).toEqual({
      status: "held",
      hold: "not_active",
      owners: [{ pluginId: PLUGIN, outcome: "waiting" }],
    });
    expect((await stored()).artifact.revision).toBe(4);
    // Activated later, the next pass writes without a third sighting.
    expect(await activateRoutingDispatch(env, {})).toBe("active");
    expect((await repinOwnerManifests(run)).status).toBe("pinned");
  });

  it("holds while dispatch moved to a revision but stays paused", async () => {
    await configure();
    // What the repair leaves after a revision moves during a drain.
    await env.MAIL_CATALOG.prepare("UPDATE routing_dispatch_control SET paused=1").run();
    const run = environment(owner(NEXT));
    await repinOwnerManifests(run);
    expect((await repinOwnerManifests(run)).hold).toBe("not_active");
    expect((await stored()).artifact.revision).toBe(4);
  });

  it("does not count a sighting older than fifteen minutes", async () => {
    await configure();
    const run = environment(owner(NEXT));
    const start = Date.now();
    await repinOwnerManifests(run, start);
    expect(
      (await repinOwnerManifests(run, start + SIGHTING_MAX_AGE_MS + 1)).owners[0]!.outcome,
    ).toBe("first_sighting");
    expect((await repinOwnerManifests(run, start + SIGHTING_MAX_AGE_MS + 2)).status).toBe("pinned");
  });

  it("counts the window from the previous read while a guard holds", async () => {
    await configure(artifact(), false);
    const run = environment(owner(NEXT));
    const start = Date.now();
    expect((await repinOwnerManifests(run, start)).owners[0]!.outcome).toBe("first_sighting");
    for (let minutes = 5; minutes <= 25; minutes += 5)
      // oxlint-disable-next-line no-await-in-loop -- Passes run in order.
      expect(await repinOwnerManifests(run, start + minutes * 60_000)).toMatchObject({
        status: "held",
        owners: [{ outcome: "waiting" }],
      });
    expect(await activateRoutingDispatch(env, {})).toBe("active");
    expect((await repinOwnerManifests(run, start + 30 * 60_000)).status).toBe("pinned");
  });

  it("starts again after a refused read or a sighting from a later clock", async () => {
    await configure();
    const run = environment(owner(NEXT, manifest({ version: "0.9.0" }), NEXT));
    const start = Date.now();
    const outcomes = [];
    for (const at of [start, start + 1, start + 2])
      // oxlint-disable-next-line no-await-in-loop -- Passes run in order.
      outcomes.push((await repinOwnerManifests(run, at)).owners[0]!.outcome);
    expect(outcomes).toEqual(["first_sighting", "refused_version", "first_sighting"]);

    await env.MAIL_CATALOG.prepare("UPDATE routing_owner_manifest_sightings SET seen_at=?")
      .bind(start + 10 * 60_000)
      .run();
    expect((await repinOwnerManifests(run, start + 3)).owners[0]!.outcome).toBe("first_sighting");
    expect((await repinOwnerManifests(run, start + 60_000)).status).toBe("pinned");
  });

  it("pins one owner while another owner's bytes are refused", async () => {
    const second = "synthetic-second";
    const config = artifact();
    const configJson = JSON.parse(config.routing.configJson) as { adoptions: unknown[] };
    configJson.adoptions.push({ pluginId: second, ref: "named", priority: 2, enabled: true });
    config.routing.configJson = JSON.stringify(configJson);
    config.routing.manifests.push({ json: manifest({ pluginId: second }) });
    await configure(config);
    const invalid = manifest({
      pluginId: second,
      version: "1.1.0",
      inputFields: ["subject", "channel"],
    });
    const run = { ...environment(owner(NEXT)), ROUTING_OWNER_RPC_0: owner(invalid) };
    await repinOwnerManifests(run);
    expect(await repinOwnerManifests(run)).toEqual({
      status: "pinned",
      owners: [
        { pluginId: PLUGIN, outcome: "pinned" },
        { pluginId: second, outcome: "refused_invalid" },
      ],
    });
    expect((await stored()).artifact.routing.manifests).toEqual([
      { json: NEXT },
      { json: manifest({ pluginId: second }) },
    ]);
  });

  it("forgets the sighting of an owner that is no longer enabled", async () => {
    await configure();
    await repinOwnerManifests(environment(owner(NEXT)));
    await configure({ ...artifact("default", false), revision: 5 }, false);
    await repinOwnerManifests(environment(owner(NEXT)));
    expect(await sightings()).toEqual([]);
  });

  it("holds while an operator has paused dispatch", async () => {
    await configure();
    await drainRoutingDispatch(env.MAIL_CATALOG);
    const run = environment(owner(NEXT));
    await repinOwnerManifests(run);
    expect((await repinOwnerManifests(run)).hold).toBe("not_active");
    expect((await stored()).artifact.revision).toBe(4);
  });

  it.each(["sending", "uncertain"])("holds while an outbox row is %s", async (state) => {
    await configure();
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
        extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,request_sha256,grant_fields_json,
        state,created_at,updated_at) VALUES(?,?,?,4,2,?,1,'m','t','{}','{}',?,'[]',?,1,1)`,
    )
      .bind(
        "a".repeat(64),
        "ingest/synthetic/raw.eml",
        `owner:${PLUGIN}`,
        "b".repeat(64),
        "c".repeat(64),
        state,
      )
      .run();
    const run = environment(owner(NEXT));
    await repinOwnerManifests(run);
    expect((await repinOwnerManifests(run)).hold).toBe("in_flight");
    expect((await stored()).artifact.revision).toBe(4);
  });

  it("writes nothing when the artifact changed after it was read", async () => {
    await configure();
    const original = await (await env.MAIL_ARCHIVE.get(DISPATCH_CONFIG_KEY))!.text();
    const bucket = new Proxy(env.MAIL_ARCHIVE, {
      get(target, property) {
        if (property !== "put") {
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
        return async (key: string, value: string, options?: R2PutOptions) => {
          // An administrator's write lands between the read and the conditional write.
          if (key === DISPATCH_CONFIG_KEY && options?.onlyIf)
            await target.put(key, `${original}\n`);
          return target.put(key, value, options);
        };
      },
    });
    const run = environment(owner(NEXT), bucket);
    await repinOwnerManifests(run);
    expect(await repinOwnerManifests(run)).toMatchObject({ status: "held", hold: "conflict" });
    expect(await env.MAIL_ARCHIVE.get(DISPATCH_CONFIG_KEY).then((object) => object!.text())).toBe(
      `${original}\n`,
    );
    // The sighting stays, so the next pass writes on the new etag.
    expect(await repinOwnerManifests(environment(owner(NEXT)))).toMatchObject({
      status: "pinned",
    });
  });

  it("moves the shadow candidate to the pinned bytes with a manifest revision record", async () => {
    await configure();
    const candidate = (json: string) =>
      env.MAIL_ARCHIVE.put(
        ROUTING_CONFIG_KEY,
        JSON.stringify({ schemaVersion: 1, configJson: rules("default"), manifests: [{ json }] }),
      );
    await candidate(PINNED);
    const run = environment(owner(NEXT));
    await repinOwnerManifests(run);
    const unchanged = await env.MAIL_ARCHIVE.get(ROUTING_CONFIG_KEY);
    expect(JSON.parse(await unchanged!.text())).toMatchObject({ manifests: [{ json: PINNED }] });
    expect((await repinOwnerManifests(run)).status).toBe("pinned");
    const moved = await env.MAIL_ARCHIVE.get(ROUTING_CONFIG_KEY);
    expect(JSON.parse(await moved!.text())).toMatchObject({ manifests: [{ json: NEXT }] });
    const record = await env.MAIL_ARCHIVE.get(
      `${RULE_REVISION_PREFIX}${moved!.customMetadata!["revision_id"]}.json`,
    );
    expect(JSON.parse(await record!.text())).toMatchObject({
      operation: "manifest",
      ruleId: PLUGIN,
      principalId: OWNER_MANIFEST_PRINCIPAL,
      configurationSha256: moved!.customMetadata!["configuration_sha256"],
      ruleTimes: [{ id: "synthetic-review", addedAt: null, changedAt: null }],
    });

    // A candidate that does not adopt the owner is left alone.
    const other = JSON.stringify({
      schemaVersion: 1,
      configJson: JSON.stringify({ ...JSON.parse(rules("default")), adoptions: [] }),
      manifests: [],
    });
    await env.MAIL_ARCHIVE.put(ROUTING_CONFIG_KEY, other);
    expect((await repinOwnerManifests(run)).owners[0]!.outcome).toBe("unchanged");
    expect(await (await env.MAIL_ARCHIVE.get(ROUTING_CONFIG_KEY))!.text()).toBe(other);

    // A candidate left behind catches up on a pass that finds the owner unchanged.
    await candidate(PINNED);
    expect((await repinOwnerManifests(run)).owners[0]!.outcome).toBe("unchanged");
    const caught = await env.MAIL_ARCHIVE.get(ROUTING_CONFIG_KEY);
    expect(JSON.parse(await caught!.text())).toMatchObject({ manifests: [{ json: NEXT }] });
  });
});
