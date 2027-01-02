import { env } from "cloudflare:workers";
import { applyD1Migrations, createScheduledController } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchDigest } from "../src/routing/plugin-offer.ts";
import { readRuleSet, ruleSetStatements } from "../src/routing/routing-config-store.ts";
import { loadDispatchConfiguration } from "../src/routing/routing-dispatch-config.ts";
import {
  activateRoutingDispatch,
  drainRoutingDispatch,
  routingDispatchStatus,
} from "../src/routing/routing-dispatch-control.ts";
import { repairRoutingDispatch } from "../src/routing/routing-dispatch.ts";
import { repinOwnerManifests } from "../src/routing/routing-owner-repin.ts";
import worker from "../src/index.ts";
import { HOURLY_CRON } from "../worker-runtime.ts";
import { storeRuleSet } from "./routing-store.ts";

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
    rules: [{ id: "synthetic-review", priority: 1, match: "true", outcome: "notify" }],
    fallback: "unresolved",
  });
function artifact(ref = "owner", enabled = true) {
  return {
    revision: 4,
    generation: 2,
    enabled: true,
    routing: { configJson: rules(ref, enabled), manifests: [{ json: PINNED }] },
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
    ROUTING_RPC_OWNERS: JSON.stringify([
      { ref: "owner", identity: "synthetic" },
      { ref: "named", identity: "synthetic" },
    ]),
    ROUTING_OWNER_RPC_0: binding,
    ROUTING_OWNER_RPC_1: binding,
  };
  return value;
}
async function configure(config: unknown = artifact(), activate = true) {
  await storeRuleSet(config);
  if (activate) expect(await activateRoutingDispatch(env)).toBe("active");
}
async function stored() {
  return (await loadDispatchConfiguration(env))!;
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_outbox"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_jobs"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_control"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_rule_versions"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_owner_versions"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_rule_sets"),
  ]);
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
    expect((await stored()).stored.id).toBe(before.stored.id);
  });

  it("pins new bytes on the first read as the next revision, without activating it", async () => {
    await configure();
    const before = await stored();
    const binding = owner(NEXT);
    const run = environment(binding);
    expect(await repinOwnerManifests(run)).toEqual({
      status: "pinned",
      owners: [{ pluginId: PLUGIN, outcome: "pinned" }],
    });
    const after = await stored();
    expect(after.stored.id).toBe(5);
    expect(after.stored.generation).toBe(before.stored.generation);
    expect(after.stored.rules).toEqual(before.stored.rules);
    expect(after.stored.owners).toEqual([{ ...before.stored.owners[0], manifestJson: NEXT }]);
    expect(after.adoptions[0]).toMatchObject({
      pluginId: PLUGIN,
      version: "1.1.0",
      offerInputFields: ["subject", "text"],
    });
    // Not activated here: the stored revision is ahead until the next repair moves to it.
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).control?.revision).toBe(4);
    await repairRoutingDispatch(env, {}, undefined, true);
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).control?.revision).toBe(5);

    // The next pass reads the bytes now pinned.
    expect((await repinOwnerManifests(run)).owners).toEqual([
      { pluginId: PLUGIN, outcome: "unchanged" },
    ]);
  });

  it("stores the pinned bytes as a new rule set written by fumi", async () => {
    await configure();
    const before = await stored();
    const send = vi.fn(async () => ({}) as never);
    const run = { ...environment(owner(NEXT)), MAIL_TASKS: { send } };
    expect(await repinOwnerManifests(run)).toEqual({
      status: "pinned",
      owners: [{ pluginId: PLUGIN, outcome: "pinned" }],
    });
    // The sweep that moves dispatch to it, and routes what waits for it.
    expect(send.mock.calls).toEqual([
      [{ task: "sweep_messages", until: expect.any(Number) }, { delaySeconds: 0 }],
    ]);
    const set = (await readRuleSet(env.MAIL_CATALOG))!;
    expect(set).toMatchObject({ id: 5, operation: "manifest", createdBy: "fumi", generation: 2 });
    expect(set.owners).toEqual([
      { pluginId: PLUGIN, ref: "owner", priority: 1, enabled: true, manifestJson: NEXT },
    ]);
    const after = await stored();
    expect(after.stored.rules).toEqual(before.stored.rules);
    await repairRoutingDispatch(env, {}, undefined, true);
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).control?.revision).toBe(5);
  });

  it("holds when another rule set was written after the read", async () => {
    await configure();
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
                // Another writer stores a newer rule set just before the second pass writes its
                // own (its first batch, as it compiled the set it read on the first pass). It
                // takes id 6, so only the newest-id condition, not the primary key, stops the
                // pass's write of id 5.
                if (armed) {
                  armed = false;
                  // A settings change that keeps set 4's content, owners included.
                  const four = (await readRuleSet(target))!;
                  const six = {
                    ...four,
                    id: 6,
                    createdBy: "synthetic",
                    operation: "settings",
                  } as const;
                  await target.batch(ruleSetStatements(target, six, four));
                }
                return inner.batch(statements);
              };
            },
          });
        };
      },
    });
    const run = { ...environment(owner(PINNED, NEXT)), MAIL_CATALOG: catalog };
    await repinOwnerManifests(run);
    armed = true;
    expect(await repinOwnerManifests(run)).toMatchObject({ status: "held", hold: "conflict" });
    const set = (await readRuleSet(env.MAIL_CATALOG))!;
    expect(set).toMatchObject({ id: 6, operation: "settings" });
    expect(set.owners.map((entry) => entry.manifestJson)).toEqual([PINNED]);
    // The failed batch left nothing of id 5 behind.
    for (const table of ["routing_rule_sets", "routing_rule_versions", "routing_owner_versions"])
      expect(
        // oxlint-disable-next-line no-await-in-loop -- Each table is checked independently.
        await env.MAIL_CATALOG.prepare(
          `SELECT count(*) AS n FROM ${table} WHERE ${table === "routing_rule_sets" ? "id" : "first_rule_set_id"}=5`,
        ).first(),
      ).toEqual({ n: 0 });
    // Once dispatch runs set 6, the next pass pins on it.
    await repairRoutingDispatch(env, {}, undefined, true);
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).control?.revision).toBe(6);
    expect(await repinOwnerManifests(run)).toMatchObject({ status: "pinned" });
    const pinned = (await readRuleSet(env.MAIL_CATALOG))!;
    expect(pinned).toMatchObject({ id: 7, operation: "manifest" });
    expect(pinned.owners[0]?.manifestJson).toBe(NEXT);
  });

  it("reads a named owner through the binding its adoption names", async () => {
    await configure(artifact("named"));
    const binding = owner(NEXT);
    const run = { ...environment(undefined), ROUTING_OWNER_RPC_1: binding };
    expect((await repinOwnerManifests(run)).status).toBe("pinned");
    expect(binding.calls).toBe(1);
  });

  it("follows an owner back to older bytes, whatever their version", async () => {
    await configure();
    const sameVersion = manifest({ match: 'subject.contains("other")' });
    for (const [index, json] of [NEXT, PINNED, sameVersion].entries()) {
      // oxlint-disable-next-line no-await-in-loop -- Passes run in order.
      expect((await repinOwnerManifests(environment(owner(json)))).status).toBe("pinned");
      // oxlint-disable-next-line no-await-in-loop -- Passes run in order.
      await repairRoutingDispatch(env, {}, undefined, true);
      // oxlint-disable-next-line no-await-in-loop -- Passes run in order.
      const { stored: set } = await stored();
      expect(set.id).toBe(5 + index);
      expect(set.owners.map((entry) => entry.manifestJson)).toEqual([json]);
    }
  });

  it("keeps the pinned copy while the owner cannot be read", async () => {
    await configure();
    const before = await stored();
    const run = environment(owner(new Error("synthetic outage"), NEXT));
    expect((await repinOwnerManifests(run)).owners).toEqual([
      { pluginId: PLUGIN, outcome: "unreadable" },
    ]);
    expect((await stored()).stored.id).toBe(before.stored.id);
    expect((await repinOwnerManifests(run)).status).toBe("pinned");
  });

  it("does not read a disabled owner", async () => {
    await configure(artifact("owner", false));
    const binding = owner(NEXT);
    expect((await repinOwnerManifests(environment(binding))).owners).toEqual([]);
    expect(binding.calls).toBe(0);
  });

  it.each([
    ["refused_plugin_id", manifest({ pluginId: "synthetic-other" })],
    ["refused_mode", manifest({ mode: "observer" })],
    // The channel rule of the loader: an owner evaluated for SMS must be offered `channel`.
    ["refused_invalid", manifest({ version: "1.1.0", inputFields: ["subject", "channel"] })],
  ])("refuses %s", async (outcome, json) => {
    await configure();
    const before = await stored();
    expect((await repinOwnerManifests(environment(owner(json)))).owners).toEqual([
      { pluginId: PLUGIN, outcome },
    ]);
    expect((await stored()).stored.id).toBe(before.stored.id);
  });

  it("logs a refused manifest as an error, and the hourly run goes on", async () => {
    await configure();
    const binding = owner(manifest({ mode: "observer" }));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await worker.scheduled(createScheduledController({ cron: HOURLY_CRON }), {
      ...env,
      ...environment(binding),
    } as unknown as Env);
    const lines = (calls: unknown[][]) => calls.map(([line]) => JSON.parse(String(line)));
    expect(lines(error.mock.calls)).toEqual([
      {
        event: "owner_manifest_repin",
        status: "checked",
        owners: [{ pluginId: PLUGIN, outcome: "refused_mode" }],
        durationMs: expect.any(Number),
      },
    ]);
    expect(lines(log.mock.calls)).toContainEqual(
      expect.objectContaining({ event: "mail_list_items" }),
    );
    vi.restoreAllMocks();
  });

  it("pins an observer's update, and never makes an owner of it (ADR 0031)", async () => {
    const config = artifact();
    config.routing.manifests = [{ json: manifest({ mode: "observer" }) }];
    await configure(config);
    const owning = environment(owner(NEXT));
    expect((await repinOwnerManifests(owning)).owners).toEqual([
      { pluginId: PLUGIN, outcome: "refused_mode" },
    ]);
    const observing = environment(owner(manifest({ mode: "observer", version: "1.1.0" })));
    expect((await repinOwnerManifests(observing)).status).toBe("pinned");
    expect((await stored()).observers).toHaveLength(1);
    expect((await stored()).owners).toEqual([]);
  });

  it("holds new bytes while dispatch is not active on the stored revision", async () => {
    await configure(artifact(), false);
    const run = environment(owner(NEXT));
    expect(await repinOwnerManifests(run)).toEqual({
      status: "held",
      hold: "not_active",
      owners: [{ pluginId: PLUGIN, outcome: "waiting" }],
    });
    expect((await stored()).stored.id).toBe(4);
    // Activated later, the next pass writes.
    expect(await activateRoutingDispatch(env)).toBe("active");
    expect((await repinOwnerManifests(run)).status).toBe("pinned");
  });

  it("holds while dispatch moved to a revision but stays paused", async () => {
    await configure();
    // What the repair leaves after a revision moves during a drain.
    await env.MAIL_CATALOG.prepare("UPDATE routing_dispatch_control SET paused=1").run();
    const run = environment(owner(NEXT));
    expect((await repinOwnerManifests(run)).hold).toBe("not_active");
    expect((await stored()).stored.id).toBe(4);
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
    const run = { ...environment(owner(NEXT)), ROUTING_OWNER_RPC_1: owner(invalid) };
    expect(await repinOwnerManifests(run)).toEqual({
      status: "pinned",
      owners: [
        { pluginId: PLUGIN, outcome: "pinned" },
        { pluginId: second, outcome: "refused_invalid" },
      ],
    });
    expect((await stored()).stored.owners.map((entry) => entry.manifestJson)).toEqual([
      NEXT,
      manifest({ pluginId: second }),
    ]);
  });

  it("holds while an operator has paused dispatch", async () => {
    await configure();
    await drainRoutingDispatch(env.MAIL_CATALOG);
    const run = environment(owner(NEXT));
    expect((await repinOwnerManifests(run)).hold).toBe("not_active");
    expect((await stored()).stored.id).toBe(4);
  });

  it.each(["sending", "uncertain"])(
    "pins while an outbox row is %s, and leaves the row alone",
    async (state) => {
      await configure();
      await env.MAIL_CATALOG.prepare(
        `INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
        extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,request_sha256,grant_fields_json,
        state,lease_until,created_at,updated_at) VALUES(?,?,?,4,2,?,1,'m','t',?,'{}',?,'[]',?,?,1,1)`,
      )
        .bind(
          "a".repeat(64),
          "ingest/synthetic/raw.eml",
          `owner:${PLUGIN}`,
          "b".repeat(64),
          JSON.stringify({ kind: "rpc", serviceRef: "owner", timeoutMs: 5000 }),
          "c".repeat(64),
          state,
          state === "sending" ? Date.now() + 60_000 : 0,
        )
        .run();
      const run = environment(owner(NEXT));
      expect((await repinOwnerManifests(run)).status).toBe("pinned");
      expect((await stored()).stored.id).toBe(5);
      await repairRoutingDispatch(env, {}, undefined, true);
      expect((await routingDispatchStatus(env.MAIL_CATALOG)).control?.revision).toBe(5);
      expect(
        await env.MAIL_CATALOG.prepare("SELECT state FROM routing_dispatch_outbox").first("state"),
      ).toBe(state);
    },
  );
});
