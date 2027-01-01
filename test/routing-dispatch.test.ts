import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadDispatchConfiguration } from "../src/routing/routing-dispatch-config.ts";
import type { DispatchConfiguration, OfferField } from "../src/routing/routing-dispatch-config.ts";
import {
  canonicalOfferJson,
  dispatchDigest,
  exchangeOffer,
  exchangeWebhook,
  readDispatchBytes,
} from "../src/routing/plugin-offer.ts";
import type {
  OfferResult,
  PluginAdapter,
  PluginOfferRequest,
  RoutingOfferService,
} from "../src/routing/plugin-offer.ts";
import {
  activateRoutingDispatch,
  dispatchRoutingSource,
  drainRoutingDispatch,
  offerOwnerAtIngress,
  offerSmsOwners,
  reconcileRoutingDispatch,
  recordRoutingDispatchReceipt,
  repairRoutingDispatch,
  routingDispatchStatus,
  routingOperationId,
} from "../src/routing/routing-dispatch.ts";
import type { RoutingDispatchRuntime } from "../src/routing/routing-dispatch.ts";
import { resolveRoutingPolicy } from "../src/routing/routing-policy.ts";
import { indexMailIdentity } from "../src/catalog/mail-identity.ts";
import { routingSignals } from "../src/routing/routing-auth.ts";
import { FULL_SCAN_INTERVAL } from "../src/shared/scan-schedule.ts";
import {
  artifactJson,
  readRuleSet,
  ruleSetStatements,
} from "../src/routing/routing-config-store.ts";
import { countTrips } from "./count-trips.ts";
import {
  clearRoutingConfiguration,
  storePolicy,
  storeRuleSet,
  storeUncheckedRuleSet,
} from "./routing-store.ts";
import { smsSources } from "./synthetic-live-mail.ts";

type Artifact = DispatchConfiguration["artifact"];
type Request = PluginOfferRequest & {
  requestSha256: string;
  attempt: { generation: number; expiresAt: number };
};
let clock = 0;
const rawSha = "a".repeat(64);
const rpcAdapter = (ref: string): PluginAdapter => ({
  kind: "rpc",
  serviceRef: ref,
  timeoutMs: 5000,
});
function artifact(): Artifact & { destination: NonNullable<Artifact["destination"]> } {
  return {
    schemaVersion: 1,
    revision: 1,
    generation: 1,
    enabled: true,
    routing: {
      configJson: JSON.stringify({
        schemaVersion: 1,
        adoptions: [],
        // Matches everything, SMS too: a rule is evaluated for an SMS only when it names
        // `channel` (ADR 0017 item 9).
        rules: [{ id: "synthetic-review", priority: 1, match: 'channel != ""', outcome: "review" }],
        fallback: "unresolved",
      }),
      manifests: [],
    },
    destination: { id: "active-a", adapter: rpcAdapter("active-a"), offerFields: ["subject"] },
    notifyReceivedAfter: "2026-11-01T00:00:00.000Z",
  };
}
async function configure(config: Artifact) {
  await storeRuleSet(config);
}
async function withOwner<T extends Artifact>(
  config: T,
  fields: OfferField[] = ["subject"],
  version = "1.0.0",
  match = 'subject.contains("確認")',
  inputFields = ["subject"],
  ref = "owner",
) {
  const manifest = {
    schemaVersion: 1,
    pluginId: "synthetic-owner",
    version,
    protocol: "fumi-offer-v1",
    mode: "exclusive",
    inputFields,
    offerInputFields: fields,
    capabilities: ["offer"],
    match,
  };
  const json = JSON.stringify(manifest);
  const rules = JSON.parse(config.routing.configJson) as { adoptions: unknown[] };
  rules.adoptions = [{ pluginId: manifest.pluginId, ref, priority: 1, enabled: true }];
  config.routing.configJson = JSON.stringify(rules);
  config.routing.manifests = [{ json }];
  return config;
}
/** Adopts one exclusive owner per ID, in priority order, each bound under its own ID. */
function withRankedOwners<T extends Artifact>(
  config: T,
  pluginIds: string[],
  fields: OfferField[] = ["subject"],
) {
  const rules = JSON.parse(config.routing.configJson) as { adoptions: unknown[] };
  rules.adoptions = pluginIds.map((pluginId, index) => ({
    pluginId,
    ref: pluginId,
    priority: index + 1,
    enabled: true,
  }));
  config.routing.configJson = JSON.stringify(rules);
  config.routing.manifests = pluginIds.map((pluginId) => ({
    json: JSON.stringify({
      schemaVersion: 1,
      pluginId,
      version: "1.0.0",
      protocol: "fumi-offer-v1",
      mode: "exclusive",
      inputFields: ["subject"],
      offerInputFields: fields,
      capabilities: ["offer"],
      match: 'subject.contains("確認")',
    }),
  }));
  return config;
}
/** Point every adopted owner at another deploy-time binding. */
function withRef<T extends Artifact>(config: T, ref: string) {
  const rules = JSON.parse(config.routing.configJson) as { adoptions: { ref: string }[] };
  for (const adoption of rules.adoptions) adoption.ref = ref;
  config.routing.configJson = JSON.stringify(rules);
  return config;
}
/** A source received at the test clock: an owner lane open 15 minutes after receipt is
 * a failure (ADR 0014), and the default receipt time is long past. */
const atClock = () => ({ receivedAt: new Date(clock).toISOString() });
async function source(
  index = 1,
  options: {
    historical?: boolean;
    subject?: string;
    invalidMetadata?: boolean;
    receivedAt?: string;
    /** Store this HTML part and no text part. */
    html?: string;
    /** Store neither a text nor an HTML part. */
    noBody?: boolean;
    /** The text part, a synthetic code mail by default. */
    text?: string;
    /** Store this original at the raw key, with its SHA-256 as the source's. */
    raw?: string;
  } = {},
) {
  const id = `synthetic-${String(index).padStart(4, "0")}`;
  const rawKey = `ingest/2026-11-12/${id}/raw.eml`;
  const textKey = `derived/${id}/text`;
  const manifestKey = `derived/${id}/manifest`;
  const text = options.text ?? "合成の確認コード: 123456";
  const sha = options.raw === undefined ? rawSha : await dispatchDigest(options.raw);
  if (options.raw !== undefined)
    await env.MAIL_ARCHIVE.put(rawKey, options.raw, {
      sha256: sha,
      customMetadata: { sha256: sha },
    });
  const textSha = await dispatchDigest(text);
  await env.MAIL_ARCHIVE.put(textKey, text);
  const htmlKey =
    options.html === undefined
      ? null
      : `derived/${id}/body-html/${await dispatchDigest(options.html)}`;
  if (htmlKey) await env.MAIL_ARCHIVE.put(htmlKey, options.html!);
  // As MIME extraction records it: a part that is absent is null.
  await env.MAIL_ARCHIVE.put(
    manifestKey,
    JSON.stringify({
      rawSha256: sha,
      body:
        options.noBody || htmlKey
          ? {
              text: null,
              html: htmlKey
                ? {
                    key: htmlKey,
                    sha256: htmlKey.split("/").at(-1),
                    size: new TextEncoder().encode(options.html).byteLength,
                  }
                : null,
            }
          : {
              text: {
                key: textKey,
                sha256: textSha,
                size: new TextEncoder().encode(text).byteLength,
              },
            },
    }),
  );
  const receivedAt = options.receivedAt ?? "2026-11-12T00:00:00.000Z";
  const receipt = JSON.stringify({
    schemaVersion: 1,
    ingestId: id,
    receivedAt,
    envelope: { from: "smtp@example.invalid", to: "otp@example.invalid" },
    reportedRawSize: 100,
    archive: { status: "stored", key: rawKey, size: 100, sha256: sha },
    forward: { status: "forwarded" },
  });
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(`INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,
      received_at,receipt_snapshot,forward_status,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision,notify_events)
      VALUES('email_routing','ingress-v1',?,?,?,?,?,'forwarded','present','valid',?,0,0,?)`).bind(
      id,
      rawKey,
      `${rawKey}.receipt`,
      receivedAt,
      receipt,
      sha,
      options.historical ? 0 : 1,
    ),
    env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,
      metadata_json,attachments_json,body_json_key,body_text_key,body_html_key,manifest_key,updated_at)
      VALUES(?,'mime-v1',?,100,?,'complete',?,'[]',?,?,?,?,1)`).bind(
      rawKey,
      sha,
      id,
      options.invalidMetadata
        ? "{"
        : JSON.stringify({
            subject: options.subject ?? "合成の確認",
            from: { address: "header@example.invalid" },
            to: [{ address: "spoofed@example.invalid" }],
          }),
      `${rawKey}.body`,
      options.html === undefined && !options.noBody ? textKey : null,
      htmlKey,
      manifestKey,
    ),
  ]);
  return { rawKey, textKey, htmlKey, manifestKey, text, sha };
}
function service(result: OfferResult = "handled") {
  const requests: Request[] = [];
  const lookups: { operationId: string; requestSha256: string }[] = [];
  const replies = new Map<string, OfferResult>();
  let offerResult = result;
  let statusResult: OfferResult = "uncertain";
  const binding: RoutingOfferService = {
    async offer(request) {
      requests.push(request);
      expect(
        await dispatchDigest(
          canonicalOfferJson(
            (({ requestSha256: _hash, attempt: _attempt, ...body }) => body)(request),
          ),
        ),
      ).toBe(request.requestSha256);
      replies.set(request.operationId, offerResult);
      return {
        schemaVersion: 1,
        operationId: request.operationId,
        requestSha256: request.requestSha256,
        result: offerResult,
      };
    },
    async receipt(request) {
      lookups.push(request);
      return { ...request, result: statusResult };
    },
  };
  return {
    binding,
    requests,
    lookups,
    replies,
    setOffer: (value: OfferResult) => {
      offerResult = value;
    },
    setStatus: (value: OfferResult) => {
      statusResult = value;
    },
  };
}
function runtime(bindings: Record<string, RoutingOfferService>): RoutingDispatchRuntime {
  return {
    now: () => clock,
    transport: { auth: {}, rpcServices: bindings },
    gateNotification: async () => ({ outcome: "allow", evidenceCode: "synthetic_allowed" }),
  };
}
/** Makes the in-place retry waits of dispatchRoutingSource advance the fake clock instead
 * of sleeping in real time, and records them. */
function sleeping(run: RoutingDispatchRuntime) {
  const waits: number[] = [];
  run.sleep = async (ms) => {
    waits.push(ms);
    clock += ms;
  };
  return waits;
}
async function rows() {
  return (
    await env.MAIL_CATALOG.prepare("SELECT * FROM routing_dispatch_outbox ORDER BY lane").all<{
      operation_id: string;
      lane: string;
      state: string;
      payload_json: string;
      request_sha256: string;
      target_id: string;
      generation: number;
      attempts: number;
      revision: number;
      failure_code: string | null;
    }>()
  ).results;
}
async function advance() {
  clock += 100_000;
}
const signingSecret = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
const otherSigningSecret = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`;
function webhookAdapter(url: string, authRef = "synthetic") {
  return { kind: "webhook" as const, url, authRef, timeoutMs: 1000 };
}
function webhookRuntime(
  auth: Record<string, string>,
  handle: (request: globalThis.Request) => Promise<Response>,
): RoutingDispatchRuntime {
  return {
    ...runtime({}),
    transport: {
      auth,
      fetch: async (input, init) =>
        handle(input instanceof globalThis.Request ? input : new globalThis.Request(input, init)),
    },
  };
}
/** Independent Standard Webhooks verification of one captured request. */
async function verifiedWebhook(request: globalThis.Request, secret: string, id: string) {
  expect(request.headers.get("webhook-id")).toBe(id);
  const timestamp = request.headers.get("webhook-timestamp")!;
  const body = await request.clone().text();
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(atob(secret.slice(6)), (character) => character.charCodeAt(0)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = btoa(
    String.fromCharCode(
      ...new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          key,
          new TextEncoder().encode(`${id}.${timestamp}.${body}`),
        ),
      ),
    ),
  );
  expect(request.headers.get("webhook-signature")).toBe(`v1,${expected}`);
  return body;
}

/** Runs `inject` once, right before (or with `after`, right after) the first statement
 * whose SQL starts with `prefix` is run, alone or in a batch. A batch runs as one
 * transaction, so another worker can only act before or after all of it. */
function raceOnce(prefix: string, inject: () => Promise<unknown>, after = false) {
  let raced = false;
  let armed = false;
  const marked = new WeakSet<object>();
  const around = async <T>(run: () => Promise<T>) => {
    if (raced) return run();
    raced = true;
    if (!after) await inject();
    const result = await run();
    if (after) await inject();
    return result;
  };
  const session = (inner: D1DatabaseSession) =>
    new Proxy(inner, {
      get(target, property) {
        if (property === "batch")
          return (statements: D1PreparedStatement[]) =>
            statements.some((statement) => marked.has(statement))
              ? around(() => target.batch(statements))
              : target.batch(statements);
        if (property !== "prepare") {
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (armed || !sql.startsWith(prefix)) return statement;
          armed = true;
          return new Proxy(statement, {
            get(prepared, key) {
              if (key !== "bind") {
                const value = Reflect.get(prepared, key, prepared) as unknown;
                return typeof value === "function" ? value.bind(prepared) : value;
              }
              return (...values: unknown[]) => {
                const bound = prepared.bind(...values);
                marked.add(bound);
                for (const name of ["run", "first", "all", "raw"] as const) {
                  const call = (bound[name] as (...a: unknown[]) => Promise<unknown>).bind(bound);
                  Object.assign(bound, { [name]: (...a: unknown[]) => around(() => call(...a)) });
                }
                return bound;
              };
            },
          });
        };
      },
    });
  const catalog = new Proxy(env.MAIL_CATALOG, {
    get(target, property) {
      if (property === "withSession")
        return (constraint?: D1SessionConstraint) => session(target.withSession(constraint));
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { catalog, raced: () => raced };
}
async function insertRow(row: Record<string, unknown>) {
  const columns = Object.keys(row);
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO routing_dispatch_outbox(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
  )
    .bind(...columns.map((column) => row[column]))
    .run();
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  clock = Date.now();
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_outbox"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_jobs"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_control"),
    env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions"),
    env.MAIL_CATALOG.prepare("DELETE FROM processing_jobs"),
    env.MAIL_CATALOG.prepare("DELETE FROM archive_sources"),
    env.MAIL_CATALOG.prepare("DELETE FROM sms_messages"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_destination_fields"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_rules"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_owners"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_rule_sets"),
    env.MAIL_CATALOG.prepare("DELETE FROM mail_states"),
    env.MAIL_CATALOG.prepare("DELETE FROM mail_state_changes"),
    env.MAIL_CATALOG.prepare("DELETE FROM mail_state_start"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_auth_domains"),
    env.MAIL_CATALOG.prepare("DELETE FROM mail_identity"),
  ]);
});

/** Stores one synthetic SMS (ADR 0010) as the ingest path would. */
async function sms(
  text: string,
  receivedAt = new Date(clock).toISOString(),
  sender = "+81000000009",
) {
  const uuid = crypto.randomUUID();
  const rawKey = `sms/${receivedAt.slice(0, 10)}/${uuid}/raw.json`;
  await env.MAIL_CATALOG.prepare(`INSERT INTO sms_messages (sms_id, device_id, envelope_id, message_id, sender, recipient, sim_number, line_number, body, device_received_at, received_at, raw_key, raw_sha256)
    VALUES (?, 'synthetic-device', ?, 'synthetic-message', ?, NULL, 1, '+817000000001', ?, '2026-11-12T09:00:00.000+09:00', ?, ?, ?)`)
    .bind(`sms_${uuid}`, `env-${uuid}`, sender, text, receivedAt, rawKey, rawSha)
    .run();
  await smsSources(env.MAIL_CATALOG).run();
  return { id: `sms_${uuid}`, rawKey };
}

/** Ends a source's MIME processing: `failed` with the extraction `blocked` (its sha
 * NULL, as `input_too_large` leaves it) or absent, or `running`, or `complete`. */
async function processing(
  rawKey: string,
  state: "failed" | "running" | "complete",
  extraction: "blocked" | "absent" | "complete" = state === "complete" ? "complete" : "absent",
  updatedAt = clock,
) {
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(`INSERT INTO processing_jobs(raw_key,pipeline_version,attempt,instance_id,state,
      created_at,updated_at,next_check_at,completed_at,failure_code) VALUES(?,'mime-v1',0,?,?,?,?,0,?,?)
      ON CONFLICT(raw_key,pipeline_version) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at,
      completed_at=excluded.completed_at,failure_code=excluded.failure_code`).bind(
      rawKey,
      `instance-${rawKey}`,
      state,
      updatedAt,
      updatedAt,
      state === "complete" ? updatedAt : null,
      state === "failed" ? "workflow_failed" : null,
    ),
    extraction === "complete"
      ? env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,
          instance_id,status,metadata_json,attachments_json,body_json_key,body_text_key,manifest_key,updated_at)
          VALUES(?,'mime-v1',?,100,'retry','complete',?,'[]',?,?,?,?) ON CONFLICT(raw_key,extractor_version)
          DO UPDATE SET status='complete',failure_code=NULL,raw_sha256=excluded.raw_sha256,
          metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`).bind(
          rawKey,
          rawSha,
          JSON.stringify({
            subject: "合成の確認",
            from: { address: "header@example.invalid" },
            to: [{ address: "spoofed@example.invalid" }],
          }),
          `${rawKey}.body`,
          `derived/${rawKey.split("/")[2]}/text`,
          `derived/${rawKey.split("/")[2]}/manifest`,
          updatedAt,
        )
      : extraction === "blocked"
        ? env.MAIL_CATALOG.prepare(
            "UPDATE mail_extractions SET status='blocked',failure_code='input_too_large',raw_sha256=NULL,updated_at=? WHERE raw_key=?",
          ).bind(updatedAt, rawKey)
        : env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(rawKey),
  ]);
}

describe("durable routing dispatch in workerd", () => {
  it.each(["uncertain", "handled"] as const)(
    "never looks up or re-offers an old %s claim on a changed native RPC target",
    async (outcome) => {
      const config: Artifact = await withOwner(artifact());
      config.destination = null;
      withRef(config, "default");
      await configure(config);
      await source();
      const oldOwner = service(outcome),
        newOwner = service("not_applicable");
      newOwner.setStatus("not_found");
      const run: RoutingDispatchRuntime = {
        now: () => clock,
        resolveFallback: vi.fn(),
        gateNotification: vi.fn(),
      };
      const oldEnvironment = {
        MAIL_ARCHIVE: env.MAIL_ARCHIVE,
        MAIL_CATALOG: env.MAIL_CATALOG,
        ROUTING_DISPATCH_RPC: oldOwner.binding,
        ROUTING_DISPATCH_RPC_IDENTITY: JSON.stringify(["synthetic-old-owner", "Offer"]),
      };
      await repairRoutingDispatch(oldEnvironment, run);
      await advance();
      await repairRoutingDispatch(
        {
          ...oldEnvironment,
          ROUTING_DISPATCH_RPC: newOwner.binding,
          ROUTING_DISPATCH_RPC_IDENTITY: JSON.stringify(["synthetic-new-owner", "Offer"]),
        },
        run,
      );
      expect(oldOwner.requests).toHaveLength(1);
      expect(oldOwner.lookups).toHaveLength(0);
      expect(newOwner.lookups).toHaveLength(0);
      expect(newOwner.requests).toHaveLength(0);
      expect((await rows()).map((row) => row.state)).toEqual([outcome]);
      expect(run.resolveFallback).not.toHaveBeenCalled();
      expect(run.gateNotification).not.toHaveBeenCalled();
      if (outcome === "uncertain")
        expect(
          await env.MAIL_CATALOG.prepare(
            "SELECT failure_code FROM routing_dispatch_outbox",
          ).first(),
        ).toEqual({ failure_code: "credentials_changed" });
    },
  );
  it("rebuilds a never-sent owner offer for changed credentials instead of holding the mail", async () => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    await configure(config);
    await source(1, { receivedAt: new Date(clock).toISOString() });
    const oldOwner = service(),
      newOwner = service("not_applicable");
    const run = (binding: RoutingOfferService, identity: string) => {
      const base = runtime({ owner: binding });
      base.transport!.rpcIdentities = { owner: identity };
      return base;
    };
    // A drain between this worker's checks and its batch: the offer is stored, and its
    // claim is refused, so it never leaves fumi.
    const race = raceOnce("INSERT OR IGNORE INTO routing_dispatch_outbox", () =>
      env.MAIL_CATALOG.prepare("UPDATE routing_dispatch_control SET paused=1").run(),
    );
    await repairRoutingDispatch(
      { MAIL_ARCHIVE: env.MAIL_ARCHIVE, MAIL_CATALOG: race.catalog },
      run(oldOwner.binding, "synthetic-old-owner"),
    );
    expect(race.raced()).toBe(true);
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([["ready", 0]]);
    await env.MAIL_CATALOG.prepare("UPDATE routing_dispatch_control SET paused=0").run();
    // While the owner cannot be reached, the offer waits as it was built.
    await advance();
    const stored = await rows();
    await repairRoutingDispatch(env, runtime({}));
    expect(await rows()).toEqual(stored);
    await advance();
    await repairRoutingDispatch(env, run(newOwner.binding, "synthetic-new-owner"));
    expect(oldOwner.requests).toHaveLength(0);
    expect(newOwner.requests).toHaveLength(1);
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([["not_applicable", 1]]);
  });
  it("maps only the native default RPC capability to an explicitly configured owner", async () => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    withRef(config, "default");
    await configure(config);
    await source(1, { receivedAt: new Date(Date.now()).toISOString() });
    const owner = service();
    await repairRoutingDispatch({
      MAIL_ARCHIVE: env.MAIL_ARCHIVE,
      MAIL_CATALOG: env.MAIL_CATALOG,
      ROUTING_DISPATCH_RPC: owner.binding,
    });
    expect(owner.requests).toHaveLength(1);
    expect((await rows()).map((row) => row.state)).toEqual(["handled"]);
  });
  it("offers an owner what its pinned manifest asks for, through its ref (ADR 0015)", async () => {
    const config: Artifact = await withOwner(artifact(), ["subject", "envelope"]);
    config.destination = null;
    await configure(config);
    const loaded = await loadDispatchConfiguration(env);
    expect(loaded?.owners).toEqual([
      {
        pluginId: "synthetic-owner",
        adapter: rpcAdapter("owner"),
        offerFields: ["subject", "envelope"],
      },
    ]);
    expect(loaded?.adoptions[0]).toMatchObject({ version: "1.0.0", ref: "owner" });
    await source();
    const owner = service();
    const run = runtime({ owner: owner.binding });
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(1);
    expect(Object.keys(owner.requests[0]!.input).toSorted()).toEqual(["envelope", "subject"]);
    expect(owner.requests[0]).toMatchObject({
      pluginId: "synthetic-owner",
      manifestVersion: "1.0.0",
      manifestSha256: await dispatchDigest(config.routing.manifests[0]!.json),
    });
    expect((await rows()).map((row) => [row.lane, row.state])).toEqual([
      ["owner:synthetic-owner", "handled"],
    ]);
    // A new pinned manifest is the new grant: no other place lists the fields.
    config.revision = 2;
    await withOwner(config, ["subject"], "2.0.0");
    await configure(config);
    expect((await loadDispatchConfiguration(env))?.owners[0]?.offerFields).toEqual(["subject"]);
  });
  it("keeps the artifact digest that fences activation stable", async () => {
    // The control row stores this digest; a change in how the artifact is parsed would
    // make the stored revision stale and stop dispatch until a new revision. The rule is
    // the one this digest was first taken with.
    const config: Artifact = artifact();
    config.routing.configJson = config.routing.configJson.replace('channel != \\"\\"', "true");
    await configure(await withOwner(config));
    expect((await loadDispatchConfiguration(env))?.configurationSha256).toBe(
      "8828111f23c353270a6804793b260a877414477a6220968e989ee16e945479d4",
    );
  });
  it("refuses the original adoption shape and derives no owner while one is disabled", async () => {
    const legacy: Artifact = await withOwner(artifact());
    legacy.destination = null;
    // The shape before ADR 0015: an owner list, and an origin attested on the manifest.
    const owners = [
      { handlerRef: "synthetic-owner", adapter: rpcAdapter("owner"), offerFields: ["subject"] },
    ];
    await expect(configure({ ...legacy, owners } as never)).rejects.toThrow();
    const attested = { ...legacy.routing.manifests[0]!, authenticatedOrigin: "https://x.invalid" };
    await expect(
      configure({ ...legacy, routing: { ...legacy.routing, manifests: [attested] } } as never),
    ).rejects.toThrow();
    const disabled: Artifact = await withOwner(artifact());
    disabled.destination = null;
    disabled.routing.configJson = disabled.routing.configJson.replace(
      '"enabled":true',
      '"enabled":false',
    );
    await configure(disabled);
    const loaded = await loadDispatchConfiguration(env);
    expect(loaded?.owners).toEqual([]);
    expect(loaded?.adoptions[0]?.enabled).toBe(false);
    // A disabled owner still needs its manifest.
    disabled.routing.manifests = [];
    await expect(configure(disabled)).rejects.toThrow();
  });
  it("maps a named native RPC owner by its serviceRef and binding index", async () => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    withRef(config, "synthetic-b");
    await configure(config);
    await source();
    const other = service(),
      owner = service(),
      legacy = service();
    await repairRoutingDispatch({
      MAIL_ARCHIVE: env.MAIL_ARCHIVE,
      MAIL_CATALOG: env.MAIL_CATALOG,
      ROUTING_DISPATCH_RPC: legacy.binding,
      ROUTING_RPC_OWNERS: JSON.stringify([
        { ref: "synthetic-a", identity: JSON.stringify(["synthetic-owner-a", "Offer"]) },
        { ref: "synthetic-b", identity: JSON.stringify(["synthetic-owner-b", "Offer"]) },
      ]),
      ROUTING_OWNER_RPC_0: other.binding,
      ROUTING_OWNER_RPC_1: owner.binding,
    } as Parameters<typeof repairRoutingDispatch>[0]);
    expect(owner.requests).toHaveLength(1);
    expect(other.requests).toHaveLength(0);
    expect(legacy.requests).toHaveLength(0);
    expect((await rows()).map((row) => row.state)).toEqual(["handled"]);
  });
  it.each([
    ["default", "default"],
    ["synthetic-b", "b"],
  ])("sends a new token for %s with each offer and status lookup", async (ref, prefix) => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    withRef(config, ref);
    await configure(config);
    await source(1, atClock());
    const calls: unknown[][] = [];
    const answer = (result: OfferResult) =>
      async function (...sent: [{ operationId: string; requestSha256: string }, unknown]) {
        calls.push([result, sent[1]]);
        const { operationId, requestSha256 } = sent[0];
        return { schemaVersion: 1, operationId, requestSha256, result };
      };
    const issuer = (name: string) => {
      let issued = 0;
      return { getToken: async () => `${name}-${++issued}` };
    };
    const receiver = { offer: answer("uncertain"), receipt: answer("not_found") };
    const named = {
      MAIL_ARCHIVE: env.MAIL_ARCHIVE,
      MAIL_CATALOG: env.MAIL_CATALOG,
      ROUTING_DISPATCH_RPC: receiver,
      ROUTING_DISPATCH_RPC_TOKEN: issuer("default"),
      ROUTING_RPC_OWNERS: JSON.stringify([
        { ref: "synthetic-a", identity: JSON.stringify(["synthetic-owner-a", "Offer"]) },
        { ref: "synthetic-b", identity: JSON.stringify(["synthetic-owner-b", "Offer"]) },
      ]),
      ROUTING_OWNER_RPC_0: service().binding,
      ROUTING_OWNER_RPC_TOKEN_0: issuer("a"),
      ROUTING_OWNER_RPC_1: receiver,
      ROUTING_OWNER_RPC_TOKEN_1: issuer("b"),
    } as Parameters<typeof repairRoutingDispatch>[0];
    await repairRoutingDispatch(named, { now: () => clock });
    expect(calls).toEqual([["uncertain", `${prefix}-1`]]);
    await advance();
    await reconcileRoutingDispatch(named, { now: () => clock });
    expect(calls).toEqual([
      ["uncertain", `${prefix}-1`],
      ["not_found", `${prefix}-2`],
    ]);
    expect(JSON.stringify(await rows())).not.toContain(`${prefix}-1`);
  });
  it("never lets named metadata replace the default RPC capability", async () => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    withRef(config, "default");
    await configure(config);
    await source();
    const legacy = service(),
      other = service();
    await repairRoutingDispatch({
      MAIL_ARCHIVE: env.MAIL_ARCHIVE,
      MAIL_CATALOG: env.MAIL_CATALOG,
      ROUTING_DISPATCH_RPC: legacy.binding,
      ROUTING_RPC_OWNERS: JSON.stringify([{ ref: "default", identity: "x" }]),
      ROUTING_OWNER_RPC_0: other.binding,
    } as Parameters<typeof repairRoutingDispatch>[0]);
    expect(legacy.requests).toHaveLength(1);
    expect(other.requests).toHaveLength(0);
  });
  it.each([
    ["the same identity retries through it", "synthetic-owner", 1],
    ["another identity is held as changed credentials", "synthetic-other", 0],
  ])(
    "moves an unfinished default owner row to a named binding where %s",
    async (_case, worker, offers) => {
      const config: Artifact = await withOwner(artifact());
      config.destination = null;
      withRef(config, "default");
      await configure(config);
      await source(1, atClock());
      const legacy = service("retryable_error"),
        bound = service("handled");
      const base = { MAIL_ARCHIVE: env.MAIL_ARCHIVE, MAIL_CATALOG: env.MAIL_CATALOG };
      const run: RoutingDispatchRuntime = { now: () => clock };
      await repairRoutingDispatch(
        {
          ...base,
          ROUTING_DISPATCH_RPC: legacy.binding,
          ROUTING_DISPATCH_RPC_IDENTITY: JSON.stringify(["synthetic-owner", "Offer"]),
        },
        run,
      );
      expect(legacy.requests).toHaveLength(1);
      expect((await rows()).map((row) => row.state)).toEqual(["retry"]);
      config.revision = 2;
      withRef(config, "synthetic-a");
      await configure(config);
      await advance();
      const moved = {
        ...base,
        ROUTING_RPC_OWNERS: JSON.stringify([
          { ref: "synthetic-a", identity: JSON.stringify([worker, "Offer"]) },
        ]),
        ROUTING_OWNER_RPC_0: bound.binding,
      } as Parameters<typeof repairRoutingDispatch>[0];
      expect(await activateRoutingDispatch(moved, run)).toBe("active");
      await repairRoutingDispatch(moved, run);
      expect(bound.requests).toHaveLength(offers);
      expect(legacy.requests).toHaveLength(1);
      if (offers === 1) {
        expect(bound.requests[0]!.operationId).toBe(legacy.requests[0]!.operationId);
        expect((await rows()).map((row) => row.state)).toEqual(["handled"]);
      }
    },
  );
  it.each([
    ["malformed metadata", "{"],
    ["a reserved reference", JSON.stringify([{ ref: "default", identity: "x" }])],
    [
      "duplicate references",
      JSON.stringify([
        { ref: "synthetic-b", identity: "x" },
        { ref: "synthetic-b", identity: "y" },
      ]),
    ],
    ["no metadata", undefined],
    [
      "metadata but no binding at its index",
      JSON.stringify([
        { ref: "synthetic-a", identity: "x" },
        { ref: "synthetic-c", identity: "y" },
        { ref: "synthetic-b", identity: "z" },
      ]),
    ],
  ])("holds a named RPC owner before any offer when the runtime has %s", async (_case, owners) => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    withRef(config, "synthetic-b");
    await configure(config);
    await source(1, { receivedAt: new Date(Date.now()).toISOString() });
    const owner = service();
    await repairRoutingDispatch({
      MAIL_ARCHIVE: env.MAIL_ARCHIVE,
      MAIL_CATALOG: env.MAIL_CATALOG,
      ...(owners === undefined ? {} : { ROUTING_RPC_OWNERS: owners }),
      ROUTING_OWNER_RPC_0: owner.binding,
      ROUTING_OWNER_RPC_1: owner.binding,
    } as Parameters<typeof repairRoutingDispatch>[0]);
    expect(owner.requests).toHaveLength(0);
    expect(await rows()).toEqual([]);
  });
  it("handles an adopted owner with no destination and never re-offers its durable claim", async () => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    await configure(config);
    const item = await source();
    const owner = service();
    const run = runtime({ owner: owner.binding });
    run.resolveFallback = vi.fn();
    run.gateNotification = vi.fn();
    const fetch = vi.fn();
    run.transport!.fetch = fetch;
    expect(await activateRoutingDispatch(env, run)).toBe("active");
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).mode).toBe("owner_only");
    await dispatchRoutingSource(env, item.rawKey, run);
    config.revision = 2;
    await withOwner(config, ["subject"], "2.0.0");
    await configure(config);
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(1);
    expect((await rows()).map((row) => row.state)).toEqual(["handled"]);
    expect(run.resolveFallback).not.toHaveBeenCalled();
    expect(run.gateNotification).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["declined", "unmatched"] as const)(
    "holds %s owner-only mail before classification or webhook work",
    async (kind) => {
      const config: Artifact = await withOwner(artifact());
      config.destination = null;
      const routing = JSON.parse(config.routing.configJson);
      routing.rules = [];
      routing.fallback = "unresolved";
      config.routing.configJson = JSON.stringify(routing);
      await configure(config);
      const item = await source(1, {
        subject: kind === "declined" ? "合成の確認" : "unrelated message",
      });
      const owner = service("not_applicable"),
        unused = service();
      const run = runtime({ owner: owner.binding, "active-a": unused.binding });
      run.resolveFallback = vi.fn();
      run.gateNotification = vi.fn();
      run.transport!.fetch = vi.fn();
      await dispatchRoutingSource(env, item.rawKey, run);
      await advance();
      await repairRoutingDispatch(env, run);
      expect(owner.requests).toHaveLength(kind === "declined" ? 1 : 0);
      expect(unused.requests).toHaveLength(0);
      expect(run.resolveFallback).not.toHaveBeenCalled();
      expect(run.gateNotification).not.toHaveBeenCalled();
      expect(run.transport!.fetch).not.toHaveBeenCalled();
      expect((await rows()).every((row) => row.state === "not_applicable")).toBe(true);
      expect(
        await env.MAIL_CATALOG.prepare(
          "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
        )
          .bind(item.rawKey)
          .first(),
      ).toEqual({ state: "held", failure_code: "notification_not_configured" });
    },
  );
  it("keeps an uncertain owner exclusive through an owner-only revision and later handled receipt", async () => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    await configure(config);
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO mail_state_start(id,start_at) VALUES(1,'2026-11-11T00:00:00.000Z')",
    ).run();
    const item = await source();
    const state = () =>
      env.MAIL_CATALOG.prepare("SELECT state,actor FROM mail_states WHERE raw_key=?")
        .bind(item.rawKey)
        .first();
    const owner = service("uncertain"),
      run = runtime({ owner: owner.binding });
    await repairRoutingDispatch(env, run);
    config.revision = 2;
    await withOwner(config, ["subject"], "2.0.0");
    await configure(config);
    await advance();
    expect((await repairRoutingDispatch(env, run)).status).toBe("complete");
    expect(owner.requests).toHaveLength(1);
    expect((await rows())[0]!.state).toBe("uncertain");
    // An uncertain answer leaves the mail new.
    expect(await state()).toBeNull();
    owner.setStatus("handled");
    await advance();
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(1);
    expect((await rows())[0]!.state).toBe("handled");
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).mode).toBe("owner_only");
    // The handled answer that came later closes it (ADR 0017 item 7).
    await advance();
    await repairRoutingDispatch(env, run);
    expect(await state()).toEqual({ state: "done", actor: "owner:synthetic-owner" });
  });
  it("does not hand a prior uncertain notification to an owner when removing the destination", async () => {
    const config: Artifact = artifact();
    await configure(config);
    await source();
    const destination = service("uncertain"),
      owner = service();
    const run = runtime({ "active-a": destination.binding, owner: owner.binding });
    await repairRoutingDispatch(env, run);
    config.destination = null;
    config.revision = 2;
    config.generation = 2;
    await withOwner(config);
    await configure(config);
    await advance();
    expect((await repairRoutingDispatch(env, run)).status).toBe("draining");
    expect(owner.requests).toHaveLength(0);
    destination.setStatus("handled");
    await advance();
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(0);
    expect(destination.requests).toHaveLength(1);
    expect((await rows())[0]!.state).toBe("handled");
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).mode).toBe("owner_only");
  });
  it("requires a new generation before enabling a previously absent notification destination", async () => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    await configure(config);
    await source();
    const owner = service("not_applicable"),
      destination = service(),
      run = runtime({ owner: owner.binding, "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    config.destination = artifact().destination;
    config.revision = 2;
    await configure(config);
    expect((await repairRoutingDispatch(env, run)).status).toBe("stale");
    expect(destination.requests).toHaveLength(0);
    config.generation = 2;
    await configure(config);
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(1);
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).mode).toBe("configured_destination");
  });
  it("requires an explicit destination field instead of silently choosing owner-only mode", async () => {
    const { destination: _destination, ...missing } = artifact();
    await expect(configure(missing as never)).rejects.toThrow();
  });
  it("requires a well-formed notification cutoff whenever a destination is configured", async () => {
    const { notifyReceivedAfter: _cutoff, ...missing } = artifact();
    await expect(configure(missing as never)).rejects.toThrow();
    for (const value of ["2026-11-01T00:00:00Z", "2026-02-30T00:00:00.000Z", 1_795_000_000_000]) {
      // oxlint-disable-next-line no-await-in-loop -- Each malformed value is checked alone.
      await expect(
        configure({ ...artifact(), notifyReceivedAfter: value } as never),
      ).rejects.toThrow();
    }
    // Owner-only dispatch sends no notification, so it needs no cutoff.
    await configure({ ...missing, destination: null });
    expect((await loadDispatchConfiguration(env))?.artifact.destination).toBeNull();
  });
  it("classifies live mail without a text part on the text of its HTML", async () => {
    const config = artifact();
    // No static rule matches, so the mail reaches the classifier.
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [],
    });
    await configure(config);
    await storePolicy({
      schemaVersion: 1,
      enabled: true,
      provider: "anthropic",
      model: "claude-synthetic-test",
      instructions: "Synthetic test policy: review interview reminders.",
      maxCallsPerDay: 2,
      minimumConfidence: 0.9,
      allowModelIgnore: false,
    });
    try {
      const mail = await source(1, {
        receivedAt: "2026-11-20T00:00:00.000Z",
        html: "<html><head><style>p{}</style></head><body><p>Interview tomorrow</p></body></html>",
      });
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          stop_reason: "end_turn",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                outcome: "review",
                category: "schedule",
                urgent: true,
                confidence: 0.95,
                reasonCode: "action_required",
              }),
            },
          ],
        }),
      );
      const destination = service(),
        run = runtime({ "active-a": destination.binding });
      run.resolveFallback = (item) =>
        resolveRoutingPolicy({ ...env, CLAUDE: { fetch: fetcher } }, item, {
          now: () => clock,
        });
      await repairRoutingDispatch(env, run);
      await advance();
      await repairRoutingDispatch(env, run);
      expect(fetcher).toHaveBeenCalledTimes(1);
      const request = JSON.parse(String(fetcher.mock.calls[0]![1]?.body));
      expect(JSON.parse(request.messages[0].content).untrustedMail.body).toBe("Interview tomorrow");
      expect(
        await env.MAIL_CATALOG.prepare(
          "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
        )
          .bind(mail.rawKey)
          .first(),
      ).toEqual({ state: "complete", failure_code: null });
      expect(destination.requests).toHaveLength(1);
    } finally {
      await clearRoutingConfiguration();
    }
  });
  it("keeps the static rule that decided: on the lane of a notification, else on the job", async () => {
    const config: Artifact = artifact();
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [
        {
          id: "synthetic-notify",
          priority: 1,
          match: 'subject == "Notify" || subject == "Gated"',
          outcome: "review",
        },
        {
          id: "synthetic-drop",
          priority: 2,
          match: 'subject.startsWith("Drop")',
          outcome: "ignore",
        },
        // A rule that leaves the decision to the classifier decides nothing itself.
        { id: "synthetic-ask", priority: 3, match: 'subject == "Ask"', outcome: "unresolved" },
        { id: "synthetic-leave", priority: 4, match: 'subject == "Leave"', outcome: "leave" },
      ],
      fallback: "unresolved",
    });
    await configure(config);
    const notified = await source(1, { subject: "Notify" });
    const dropped = await source(2, { subject: "Drop" });
    const asked = await source(3, { subject: "Ask" });
    await source(4, { subject: "Another" });
    const gated = await source(5, { subject: "Gated" });
    await source(6, { subject: "Leave" });
    const destination = service(),
      run = runtime({ "active-a": destination.binding });
    run.resolveFallback = async (item) => ({
      outcome: item.rawKey === asked.rawKey ? "notify" : "leave",
      category: null,
      urgent: false,
      evidenceCode: "synthetic_model",
    });
    run.gateNotification = async (item) =>
      item.rawKey === gated.rawKey
        ? { outcome: "ignore", evidenceCode: "synthetic_gate" }
        : { outcome: "allow", evidenceCode: "synthetic_allowed" };
    const pass = async () => {
      await repairRoutingDispatch(env, run);
      await advance();
      await repairRoutingDispatch(env, run);
    };
    const jobs = async () =>
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT state,failure_code,rule_id,outcome FROM routing_dispatch_jobs ORDER BY raw_key",
        ).all<{
          state: string;
          failure_code: string | null;
          rule_id: string | null;
          outcome: string | null;
        }>()
      ).results.map((row) => [row.state, row.failure_code, row.rule_id, row.outcome]);
    const lanes = async () =>
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT raw_key,state,rule_id FROM routing_dispatch_outbox WHERE lane='action' ORDER BY raw_key",
        ).all()
      ).results;
    await pass();
    // ADR 0017 item 7: each job keeps its outcome; only a rule's ignore is `ignore`.
    expect(await jobs()).toEqual([
      ["complete", null, null, "notify"],
      ["ignored", "static_rule", "synthetic-drop", "ignore"],
      ["complete", null, null, "notify"],
      ["ignored", "synthetic_model", null, "leave"],
      // The gate decided against the notification, not the rule that asked for it.
      ["ignored", "synthetic_gate", null, "leave"],
      ["ignored", "static_rule", "synthetic-leave", "leave"],
    ]);
    expect(await lanes()).toEqual([
      { raw_key: notified.rawKey, state: "handled", rule_id: "synthetic-notify" },
      { raw_key: asked.rawKey, state: "handled", rule_id: null },
      { raw_key: gated.rawKey, state: "revoked", rule_id: "synthetic-notify" },
    ]);
    expect(destination.requests).toHaveLength(2);

    // A later revision keeps every decided outcome and the rule that decided it, even for a
    // source that could no longer be read (owner, 2026-12-12 04:02 UTC).
    await env.MAIL_CATALOG.prepare("UPDATE mail_extractions SET metadata_json='{' WHERE raw_key=?")
      .bind(dropped.rawKey)
      .run();
    const decided = await jobs();
    config.revision = 2;
    await configure(config);
    await pass();
    expect(await jobs()).toEqual(decided);
    // The notification keeps the rule it was sent under.
    expect((await lanes())[0]).toEqual({
      raw_key: notified.rawKey,
      state: "handled",
      rule_id: "synthetic-notify",
    });

    // Without a destination nothing is routed: a hold before the rules has no rule.
    config.destination = null;
    config.revision = 3;
    config.generation = 2;
    await configure(config);
    await source(7, { subject: "Drop again" });
    await pass();
    expect((await jobs()).at(-1)).toEqual(["held", "notification_not_configured", null, "unknown"]);
    expect(destination.requests).toHaveLength(2);
  });
  it("closes mail only for an ignore rule or an owner that handled it, while it is new (ADR 0017 item 7)", async () => {
    const config: Artifact = await withOwner(artifact());
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [
        {
          id: "synthetic-drop",
          priority: 1,
          match: 'subject.startsWith("Drop")',
          outcome: "ignore",
        },
        { id: "synthetic-leave", priority: 2, match: 'subject == "Leave"', outcome: "leave" },
        { id: "synthetic-notify", priority: 3, match: 'subject == "Notify"', outcome: "notify" },
      ],
      fallback: "unresolved",
    });
    await configure(config);
    const at = (minute: number) => `2026-11-12T00:${String(minute).padStart(2, "0")}:00.000Z`;
    await env.MAIL_CATALOG.prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
      .bind(at(10))
      .run();
    const dropped = await source(1, { subject: "Drop", receivedAt: at(11) });
    await source(2, { subject: "Drop early", receivedAt: at(9) });
    const kept = await source(3, { subject: "Drop kept", receivedAt: at(12) });
    await source(4, { subject: "Leave", receivedAt: at(13) });
    await source(5, { subject: "Notify", receivedAt: at(14) });
    await source(6, { subject: "Other", receivedAt: at(15) });
    const owned = await source(7, { subject: "合成の確認", receivedAt: at(16) });
    const noted = await source(8, { subject: "Noted", receivedAt: at(17) });
    // A note without the closing code, or the code without a note, closes nothing.
    const halfNoted = await source(9, { subject: "Half noted", receivedAt: at(18) });
    const halfCoded = await source(10, { subject: "Half coded", receivedAt: at(19) });
    // A decision the owner took back to new stays new: routing never closes it again.
    const back = await source(11, { subject: "Drop", receivedAt: at(20) });
    await env.MAIL_CATALOG.prepare(`INSERT INTO mail_state_changes(raw_key,changed_at,from_state,to_state,actor,principal,note)
      VALUES(?,1,'done','new','web','synthetic-principal',NULL)`)
      .bind(back.rawKey)
      .run();
    // An agent's decision is never overridden.
    await env.MAIL_CATALOG.prepare(`INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
      VALUES(?,'mail','kept',?,1,'synthetic-agent','synthetic-principal','still owed')`)
      .bind(kept.rawKey, at(12))
      .run();
    const owner = service("handled"),
      destination = service(),
      run = runtime({ owner: owner.binding, "active-a": destination.binding });
    // An ignore that no rule decided leaves the mail open unless a sender note allowed
    // the classifier's reason (item 12).
    run.resolveFallback = async (item) =>
      item.metadata.subject === "Half noted"
        ? {
            outcome: "ignore",
            category: null,
            urgent: false,
            evidenceCode: "synthetic_model",
            senderNote: "synthetic-news",
          }
        : item.metadata.subject === "Half coded"
          ? {
              outcome: "ignore",
              category: null,
              urgent: false,
              evidenceCode: "model_note_no_value_notice",
            }
          : item.metadata.subject === "Noted"
            ? {
                outcome: "ignore",
                category: null,
                urgent: false,
                evidenceCode: "model_note_no_value_notice",
                senderNote: "synthetic-news",
              }
            : {
                outcome: "ignore",
                category: null,
                urgent: false,
                evidenceCode: "synthetic_model",
              };
    for (let pass = 0; pass < 5; pass++) {
      // oxlint-disable-next-line no-await-in-loop -- Each pass routes the next sources.
      await repairRoutingDispatch(env, run);
      // oxlint-disable-next-line no-await-in-loop -- Lets the next pass take new leases.
      await advance();
    }
    const states = async () =>
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT raw_key,kind,state,actor,principal,note FROM mail_states ORDER BY raw_key",
        ).all()
      ).results;
    // Mail received before the start time, left, notified or decided by the classifier
    // has no row.
    expect(await states()).toEqual([
      {
        raw_key: dropped.rawKey,
        kind: "mail",
        state: "done",
        actor: "rule:synthetic-drop",
        principal: "fumi:routing",
        note: null,
      },
      {
        raw_key: kept.rawKey,
        kind: "mail",
        state: "kept",
        actor: "synthetic-agent",
        principal: "synthetic-principal",
        note: "still owed",
      },
      {
        raw_key: owned.rawKey,
        kind: "mail",
        state: "done",
        actor: "owner:synthetic-owner",
        principal: "fumi:routing",
        note: null,
      },
      {
        raw_key: noted.rawKey,
        kind: "mail",
        state: "done",
        actor: "model",
        principal: "fumi:routing",
        note: "sender note synthetic-news",
      },
    ]);
    expect(
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT raw_key,from_state,to_state,actor,note FROM mail_state_changes ORDER BY raw_key",
        ).all()
      ).results,
    ).toEqual([
      {
        raw_key: dropped.rawKey,
        from_state: null,
        to_state: "done",
        actor: "rule:synthetic-drop",
        note: null,
      },
      {
        raw_key: owned.rawKey,
        from_state: null,
        to_state: "done",
        actor: "owner:synthetic-owner",
        note: null,
      },
      {
        raw_key: noted.rawKey,
        from_state: null,
        to_state: "done",
        actor: "model",
        note: "sender note synthetic-news",
      },
      { raw_key: back.rawKey, from_state: "done", to_state: "new", actor: "web", note: null },
    ]);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT outcome,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(noted.rawKey)
        .first(),
    ).toEqual({ outcome: "ignore", failure_code: "model_note_no_value_notice" });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT outcome FROM routing_dispatch_jobs WHERE raw_key=?")
        .bind(back.rawKey)
        .first("outcome"),
    ).toBe("ignore");
    // Both half cases were decided, and neither closed the mail.
    expect(
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT outcome FROM routing_dispatch_jobs WHERE raw_key IN (?,?)",
        )
          .bind(halfNoted.rawKey, halfCoded.rawKey)
          .all()
      ).results,
    ).toEqual([{ outcome: "ignore" }, { outcome: "ignore" }]);
    expect(owner.requests.length).toBeGreaterThan(0);
  });
  it("routes by an expiring rule only the mail received before its expiry (fumi#500)", async () => {
    const at = (minute: number) => `2026-11-12T00:${String(minute).padStart(2, "0")}:00.000Z`;
    const config: Artifact = artifact();
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [
        {
          id: "synthetic-campaign",
          priority: 1,
          match: 'subject == "Campaign"',
          outcome: "ignore",
          expiresAt: at(12),
        },
      ],
      fallback: "unresolved",
    });
    await configure(config);
    const before = await source(1, { subject: "Campaign", receivedAt: at(11) });
    const atExpiry = await source(2, { subject: "Campaign", receivedAt: at(12) });
    const run = runtime({ "active-a": service().binding });
    run.resolveFallback = async () => ({
      outcome: "leave",
      category: null,
      urgent: false,
      evidenceCode: "synthetic",
    });
    for (let pass = 0; pass < 3; pass++) {
      // oxlint-disable-next-line no-await-in-loop -- Each pass routes the next sources.
      await repairRoutingDispatch(env, run);
      // oxlint-disable-next-line no-await-in-loop -- Lets the next pass take new leases.
      await advance();
    }
    const job = (rawKey: string) =>
      env.MAIL_CATALOG.prepare("SELECT outcome,rule_id FROM routing_dispatch_jobs WHERE raw_key=?")
        .bind(rawKey)
        .first();
    expect(await job(before.rawKey)).toEqual({ outcome: "ignore", rule_id: "synthetic-campaign" });
    // Received at the expiry: routed as if the rule were not there, by the classifier.
    expect(await job(atExpiry.rawKey)).toEqual({ outcome: "leave", rule_id: null });
  });
  it("routes by the time of day a mail was received, before and after its signals are read", async () => {
    const config: Artifact = artifact();
    const jst = 'receivedAt.timeIn("Asia/Tokyo")';
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [
        // dmarc makes routing evaluate again with the original's signals.
        {
          id: "synthetic-reboot",
          priority: 1,
          match: `dmarc == "pass" && ${jst} >= "01:54" && ${jst} < "02:00"`,
          outcome: "ignore",
        },
      ],
      fallback: "leave",
    });
    await configure(config);
    const raw = [
      "Received: from mail.example.com (192.0.2.1) by cloudflare-email.net (cloudflare) id x for <me@example.net>; Thu, 12 Nov 2026 16:55:00 +0000",
      "Authentication-Results: mx.cloudflare.net; dkim=none; dmarc=pass header.from=example.com; spf=none",
      "X-CF-SpamH-Score: 1",
      "From: Example <no-reply@example.com>",
      "To: me@example.net",
      "Subject: Synthetic",
      "",
      "Body",
      "",
    ].join("\r\n");
    const inside = await source(1, { raw, receivedAt: "2026-11-12T16:55:23.779Z" });
    const outside = await source(2, { raw, receivedAt: "2026-11-12T17:00:00.000Z" });
    const run = runtime({ "active-a": service().binding });
    await repairRoutingDispatch(env, run);
    await advance();
    await repairRoutingDispatch(env, run);
    const job = (rawKey: string) =>
      env.MAIL_CATALOG.prepare("SELECT outcome,rule_id FROM routing_dispatch_jobs WHERE raw_key=?")
        .bind(rawKey)
        .first();
    expect(await job(inside.rawKey)).toEqual({ outcome: "ignore", rule_id: "synthetic-reboot" });
    expect(await job(outside.rawKey)).toEqual({ outcome: "leave", rule_id: null });
  });
  it("stores the spam flag with the decision and closes spam the switch allowed (ADR 0021 decisions 4 and 5)", async () => {
    const config: Artifact = await withOwner(artifact());
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [
        {
          id: "synthetic-spam",
          priority: 1,
          match: 'subject == "Rule spam"',
          outcome: "ignore",
          spam: true,
        },
        { id: "synthetic-drop", priority: 2, match: 'subject == "Drop"', outcome: "ignore" },
      ],
      fallback: "unresolved",
    });
    await configure(config);
    const at = (minute: number) => `2026-11-12T00:${String(minute).padStart(2, "0")}:00.000Z`;
    await env.MAIL_CATALOG.prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
      .bind(at(10))
      .run();
    const subjects = [
      "Rule spam",
      "Drop",
      "Model spam",
      "Model spam left",
      "Urgent spam",
      "Plain",
      "Hold",
      "合成の確認",
    ];
    const sources = await Promise.all(
      subjects.map((subject, index) => source(index + 1, { subject, receivedAt: at(11 + index) })),
    );
    const owner = service("handled"),
      destination = service(),
      run = runtime({ owner: owner.binding, "active-a": destination.binding });
    const spam = { category: null, urgent: false, evidenceCode: "model_spam", spam: true } as const;
    run.resolveFallback = async (item) => {
      switch (item.metadata.subject) {
        case "Model spam":
          return { ...spam, outcome: "ignore" };
        case "Model spam left":
          return { ...spam, outcome: "leave" };
        case "Urgent spam":
          return { ...spam, outcome: "notify", urgent: true };
        case "Hold":
          return { outcome: "unknown", category: null, urgent: false, evidenceCode: "synthetic" };
        default:
          return { outcome: "leave", category: null, urgent: false, evidenceCode: "synthetic" };
      }
    };
    for (let pass = 0; pass < 5; pass++) {
      // oxlint-disable-next-line no-await-in-loop -- Each pass routes the next sources.
      await repairRoutingDispatch(env, run);
      // oxlint-disable-next-line no-await-in-loop -- Lets the next pass take new leases.
      await advance();
    }
    const flags = await Promise.all(
      sources.map(async (item) =>
        env.MAIL_CATALOG.prepare("SELECT outcome,spam FROM routing_dispatch_jobs WHERE raw_key=?")
          .bind(item.rawKey)
          .first(),
      ),
    );
    expect(flags).toEqual([
      { outcome: "ignore", spam: 1 },
      { outcome: "ignore", spam: 0 },
      { outcome: "ignore", spam: 1 },
      { outcome: "leave", spam: 1 },
      { outcome: "notify", spam: 1 },
      { outcome: "leave", spam: 0 },
      // Undecided: no flag.
      { outcome: "unknown", spam: null },
      // An owner's decision is not spam.
      { outcome: null, spam: 0 },
    ]);
    const states = (
      await env.MAIL_CATALOG.prepare(
        "SELECT raw_key,actor,note FROM mail_states WHERE state='done' ORDER BY raw_key",
      ).all()
    ).results;
    expect(states).toEqual([
      { raw_key: sources[0]!.rawKey, actor: "rule:synthetic-spam", note: null },
      { raw_key: sources[1]!.rawKey, actor: "rule:synthetic-drop", note: null },
      { raw_key: sources[2]!.rawKey, actor: "model", note: "spam" },
      { raw_key: sources[7]!.rawKey, actor: "owner:synthetic-owner", note: null },
    ]);
    // A later pass that finds the sent notification or the handled owner lane writes the
    // flag from it, even when the pass that decided lost it.
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_dispatch_jobs SET state='waiting',spam=NULL,next_attempt_at=0,lease_until=0 WHERE raw_key IN (?,?)",
    )
      .bind(sources[4]!.rawKey, sources[7]!.rawKey)
      .run();
    await repairRoutingDispatch(env, run);
    expect(
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT failure_code,outcome,spam FROM routing_dispatch_jobs WHERE raw_key IN (?,?) ORDER BY raw_key",
        )
          .bind(sources[4]!.rawKey, sources[7]!.rawKey)
          .all()
      ).results,
    ).toEqual([
      { failure_code: "prior_routing_outcome", outcome: "notify", spam: 1 },
      { failure_code: "prior_routing_outcome", outcome: null, spam: 0 },
    ]);
  });
  it("closes an SMS that an ignore rule matched as kind sms", async () => {
    const config = artifact();
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [
        {
          id: "synthetic-sms-drop",
          priority: 1,
          match: 'channel == "sms" && from == "+81000000009"',
          outcome: "ignore",
        },
      ],
      fallback: "leave",
    });
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    config.notifyReceivedAfter = new Date(clock - 60_000).toISOString();
    await configure(config);
    await env.MAIL_CATALOG.prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
      .bind(new Date(clock - 60_000).toISOString())
      .run();
    const dropped = await sms("Synthetic notice");
    const other = await sms("Synthetic other", undefined, "+81000000008");
    const base = webhookRuntime(
      { synthetic: signingSecret },
      async () => new Response(null, { status: 202 }),
    );
    await repairRoutingDispatch(env, base, undefined, true);
    await advance();
    await repairRoutingDispatch(env, base, undefined, true);
    expect(
      (await env.MAIL_CATALOG.prepare("SELECT raw_key,kind,state,actor FROM mail_states").all())
        .results,
    ).toEqual([
      { raw_key: dropped.rawKey, kind: "sms", state: "done", actor: "rule:synthetic-sms-drop" },
    ]);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT state,outcome FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(other.rawKey)
        .first(),
    ).toEqual({ state: "ignored", outcome: "leave" });
  });
  it("gives rules the recipient from the receipt, empty for mail Gmail relayed back (ADR 0021 decision 2)", async () => {
    const config: Artifact = artifact();
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [
        {
          id: "synthetic-recipient",
          priority: 1,
          match: 'recipient == "otp@example.invalid"',
          outcome: "ignore",
        },
      ],
      fallback: "leave",
    });
    await configure(config);
    const delivered = await source(1);
    const relayed = await source(2);
    await env.MAIL_CATALOG.prepare(
      `UPDATE archive_sources SET receipt_snapshot=json_set(receipt_snapshot,'$.schemaVersion',4,
        '$.forward',json('{"status":"skipped","reason":"gmail_relay"}')) WHERE raw_key=?`,
    )
      .bind(relayed.rawKey)
      .run();
    const run = runtime({ "active-a": service().binding });
    await repairRoutingDispatch(env, run);
    await advance();
    await repairRoutingDispatch(env, run);
    const job = (rawKey: string) =>
      env.MAIL_CATALOG.prepare("SELECT rule_id,outcome FROM routing_dispatch_jobs WHERE raw_key=?")
        .bind(rawKey)
        .first();
    expect(await job(delivered.rawKey)).toEqual({
      rule_id: "synthetic-recipient",
      outcome: "ignore",
    });
    expect(await job(relayed.rawKey)).toMatchObject({ outcome: "leave" });
    // Read from the receipt: no original was read for it.
    expect(
      await env.MAIL_CATALOG.prepare("SELECT count(*) AS n FROM routing_auth_domains").first("n"),
    ).toBe(0);
  });
  it("gives rules dmarc, reading again a signals row written before it (ADR 0021 decision 2)", async () => {
    const config: Artifact = artifact();
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [{ id: "synthetic-dmarc", priority: 1, match: 'dmarc != "pass"', outcome: "ignore" }],
      fallback: "leave",
    });
    await configure(config);
    const original = (dmarc: string) =>
      [
        "Received: from mail.example.com (192.0.2.1) by cloudflare-email.net (cloudflare) id x for <me@example.net>; Sat, 12 Dec 2026 00:00:00 +0000",
        `Authentication-Results: mx.cloudflare.net; dkim=none; ${dmarc} header.from=example.com; spf=none`,
        "X-CF-SpamH-Score: 2",
        "From: Example <no-reply@example.com>",
        "To: me@example.net",
        "Subject: Synthetic",
        "",
        "Body",
        "",
      ].join("\r\n");
    const failing = await source(1, { raw: original("dmarc=fail") });
    const passing = await source(2, { raw: original("dmarc=pass") });
    // Written before migration 0053: no dmarc, so it is read again.
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,checked_at) VALUES(?,?,'',0)",
    )
      .bind(failing.rawKey, failing.sha)
      .run();
    const run = runtime({ "active-a": service().binding });
    await repairRoutingDispatch(env, run);
    await advance();
    await repairRoutingDispatch(env, run);
    const job = (rawKey: string) =>
      env.MAIL_CATALOG.prepare("SELECT rule_id,outcome FROM routing_dispatch_jobs WHERE raw_key=?")
        .bind(rawKey)
        .first();
    expect(await job(failing.rawKey)).toEqual({ rule_id: "synthetic-dmarc", outcome: "ignore" });
    expect(await job(passing.rawKey)).toMatchObject({ outcome: "leave" });
    expect(
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT raw_key,dmarc,spam_score FROM routing_auth_domains ORDER BY raw_key",
        ).all()
      ).results,
    ).toEqual([
      { raw_key: failing.rawKey, dmarc: "fail", spam_score: 2 },
      { raw_key: passing.rawKey, dmarc: "pass", spam_score: 2 },
    ]);
  });
  it("gives rules the authDomain of Cloudflare's verdict, read once, and holds mail whose original is unreadable", async () => {
    // An owner of every one of these mails: an unreadable original holds only the rules.
    const config: Artifact = await withOwner(artifact());
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [
        {
          id: "synthetic-domain",
          priority: 1,
          match: 'authDomain == "example.com"',
          outcome: "ignore",
        },
      ],
      fallback: "leave",
    });
    await configure(config);
    const original = (results: string) =>
      [
        "Received: from mail.example.com (192.0.2.1) by cloudflare-email.net (cloudflare) id x for <me@example.net>; Sat, 12 Dec 2026 00:00:00 +0000",
        `Authentication-Results: mx.cloudflare.net; ${results}`,
        "X-CF-SpamH-Score: 1",
        "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=example.com; s=s1; h=from:to:subject; bh=AAAA; b=AAAA",
        "From: Example <no-reply@example.com>",
        "To: me@example.net",
        "Subject: Synthetic",
        "",
        "Body",
        "",
      ].join("\r\n");
    const passing = await source(1, {
      raw: original(
        "dkim=pass header.d=example.com header.s=s1 header.b=AAAAAAAA; dmarc=pass header.from=example.com policy.dmarc=reject; spf=pass smtp.mailfrom=bounce@example.com",
      ),
    });
    const forged = await source(2, {
      raw: original(
        "dkim=none; dmarc=fail header.from=example.com; spf=fail smtp.mailfrom=bounce@example.invalid",
      ),
    });
    // No original stored at its key.
    const missing = await source(3);
    const owner = service("not_applicable");
    const run = runtime({ owner: owner.binding, "active-a": service().binding });
    await repairRoutingDispatch(env, run);
    await advance();
    await repairRoutingDispatch(env, run);
    const job = (rawKey: string) =>
      env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code,rule_id,outcome FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(rawKey)
        .first();
    expect(await job(passing.rawKey)).toEqual({
      state: "ignored",
      failure_code: "static_rule",
      rule_id: "synthetic-domain",
      outcome: "ignore",
    });
    expect(await job(forged.rawKey)).toMatchObject({ state: "ignored", outcome: "leave" });
    expect(await job(missing.rawKey)).toMatchObject({
      state: "held",
      failure_code: "auth_domain_unavailable",
    });
    // The owner was offered all three before the rules needed authDomain.
    expect(owner.requests).toHaveLength(3);
    expect(
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT raw_key,raw_sha256,auth_domain FROM routing_auth_domains ORDER BY raw_key",
        ).all()
      ).results,
    ).toEqual([
      { raw_key: passing.rawKey, raw_sha256: passing.sha, auth_domain: "example.com" },
      { raw_key: forged.rawKey, raw_sha256: forged.sha, auth_domain: "" },
    ]);
  });
  it("writes no state before the state start time is set", async () => {
    const config: Artifact = artifact();
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [{ id: "synthetic-drop", priority: 1, match: "true", outcome: "ignore" }],
      fallback: "unresolved",
    });
    await configure(config);
    await source(1);
    await repairRoutingDispatch(env, runtime({ "active-a": service().binding }));
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT state,rule_id,outcome FROM routing_dispatch_jobs",
      ).first(),
    ).toEqual({ state: "ignored", rule_id: "synthetic-drop", outcome: "ignore" });
    expect(await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM mail_states").first()).toEqual(
      {
        n: 0,
      },
    );
  });
  it("ignores the held backlog once a destination arrives with a cutoff, but notifies newer mail", async () => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    delete config.notifyReceivedAfter;
    // No static rule matches, so newer mail needs the classifier.
    config.routing.configJson = JSON.stringify({
      ...(JSON.parse(config.routing.configJson) as object),
      rules: [],
    });
    await configure(config);
    const old = await source(1, { receivedAt: "2026-11-12T00:00:00.000Z" });
    const owner = service("not_applicable"),
      destination = service(),
      run = runtime({ owner: owner.binding, "active-a": destination.binding });
    const classify = vi.fn(async () => ({
      outcome: "notify" as const,
      category: null,
      urgent: false,
      evidenceCode: "synthetic_classified",
    }));
    run.resolveFallback = classify;
    await repairRoutingDispatch(env, run);
    const job = async (rawKey: string) =>
      env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(rawKey)
        .first();
    expect(await job(old.rawKey)).toEqual({
      state: "held",
      failure_code: "notification_not_configured",
    });
    config.destination = artifact().destination;
    config.notifyReceivedAfter = "2026-11-20T00:00:00.000Z";
    config.revision = 2;
    config.generation = 2;
    await configure(config);
    const fresh = await source(2, { receivedAt: "2026-11-20T00:00:00.000Z" });
    await repairRoutingDispatch(env, run);
    await advance();
    await repairRoutingDispatch(env, run);
    expect(await job(old.rawKey)).toEqual({
      state: "ignored",
      failure_code: "received_before_cutoff",
    });
    expect(await job(fresh.rawKey)).toEqual({ state: "complete", failure_code: null });
    // Owners still see old mail; only the ordinary notification stops.
    expect(owner.requests).toHaveLength(2);
    expect(destination.requests).toHaveLength(1);
    expect(destination.requests[0]!.operationId).toBe(
      await routingOperationId(fresh.rawKey, "action"),
    );
    expect(classify).toHaveBeenCalledTimes(1);
    await repairRoutingDispatch(env, run, old.rawKey);
    expect(destination.requests).toHaveLength(1);
  });
  it("revokes a pending notification retry when a new revision moves the cutoff past its mail", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    const item = await source();
    const sent: globalThis.Request[] = [];
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(request);
      return new Response(null, { status: 503 });
    });
    await repairRoutingDispatch(env, run);
    expect((await rows())[0]).toMatchObject({ state: "retry", attempts: 1 });
    config.notifyReceivedAfter = "2026-11-13T00:00:00.000Z";
    config.revision = 2;
    await configure(config);
    clock += 3_600_000;
    await repairRoutingDispatch(env, run);
    clock += 3_600_000;
    await repairRoutingDispatch(env, run, item.rawKey);
    expect(sent).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({
      state: "revoked",
      failure_code: "received_before_cutoff",
    });
  });
  it("ignores mail before the cutoff or without a receipt time, after the rules (ADR 0017 item 17)", async () => {
    const config: Artifact = artifact();
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [
        { id: "synthetic-noise", priority: 1, match: 'subject == "noise"', outcome: "ignore" },
        { id: "synthetic-urgent", priority: 2, match: 'subject == "urgent"', outcome: "review" },
      ],
      fallback: "unresolved",
    });
    config.notifyReceivedAfter = "2026-11-20T00:00:00.000Z";
    await configure(config);
    const early = await source(1, { receivedAt: "2026-11-19T23:59:59.999Z", subject: "urgent" });
    const unknown = await source(2, { receivedAt: "2026-11-21T00:00:00.000Z" });
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET received_at=NULL WHERE raw_key=?")
      .bind(unknown.rawKey)
      .run();
    const noise = await source(3, { receivedAt: "2026-11-19T00:00:00.000Z", subject: "noise" });
    const destination = service();
    const classify = vi.fn();
    await repairRoutingDispatch(env, {
      ...runtime({ "active-a": destination.binding }),
      resolveFallback: classify,
    });
    const jobs = await env.MAIL_CATALOG.prepare(
      "SELECT raw_key,state,failure_code,outcome,rule_id FROM routing_dispatch_jobs ORDER BY raw_key",
    ).all();
    expect(jobs.results).toEqual([
      // A notify rule's mail before the cutoff is left for the sweep.
      {
        raw_key: early.rawKey,
        state: "ignored",
        failure_code: "received_before_cutoff",
        outcome: "leave",
        rule_id: null,
      },
      // Unmatched mail of an unknown receipt time: no classifier call.
      {
        raw_key: unknown.rawKey,
        state: "ignored",
        failure_code: "received_before_cutoff",
        outcome: "leave",
        rule_id: null,
      },
      // An ignore rule still decides mail before the cutoff.
      {
        raw_key: noise.rawKey,
        state: "ignored",
        failure_code: "static_rule",
        outcome: "ignore",
        rule_id: "synthetic-noise",
      },
    ]);
    expect(classify).not.toHaveBeenCalled();
    expect(destination.requests).toHaveLength(0);
  });
  it("leaves mail before the cutoff whose authDomain cannot be read, instead of holding it", async () => {
    const config: Artifact = artifact();
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [
        {
          id: "synthetic-domain",
          priority: 1,
          match: 'authDomain == "example.com"',
          outcome: "ignore",
        },
      ],
      fallback: "unresolved",
    });
    config.notifyReceivedAfter = "2026-11-20T00:00:00.000Z";
    await configure(config);
    // No original stored at its key.
    const missing = await source(1, { receivedAt: "2026-11-19T00:00:00.000Z" });
    await repairRoutingDispatch(env, runtime({ "active-a": service().binding }));
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code,outcome FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(missing.rawKey)
        .first(),
    ).toEqual({ state: "ignored", failure_code: "received_before_cutoff", outcome: "leave" });
  });
  it("revokes a pending notification when an ignore rule decides mail before the cutoff", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    const item = await source();
    const sent: globalThis.Request[] = [];
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(request);
      return new Response(null, { status: 503 });
    });
    await repairRoutingDispatch(env, run);
    expect((await rows())[0]).toMatchObject({ state: "retry", attempts: 1 });
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [{ id: "synthetic-noise", priority: 1, match: 'channel != ""', outcome: "ignore" }],
      fallback: "unresolved",
    });
    config.notifyReceivedAfter = "2026-11-13T00:00:00.000Z";
    config.revision = 2;
    await configure(config);
    clock += 3_600_000;
    await repairRoutingDispatch(env, run);
    // The rule decides at once, although the notification was attempted.
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(item.rawKey)
        .first("failure_code"),
    ).toBe("static_rule");
    clock += 3_600_000;
    await repairRoutingDispatch(env, run, item.rawKey);
    expect(sent).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({
      state: "revoked",
      failure_code: "received_before_cutoff",
    });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code,outcome,rule_id FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(item.rawKey)
        .first(),
    ).toEqual({
      state: "ignored",
      failure_code: "static_rule",
      outcome: "ignore",
      rule_id: "synthetic-noise",
    });
  });
  it("holds mail before the cutoff without a destination, as other mail", async () => {
    const config: Artifact = artifact();
    config.destination = null;
    config.notifyReceivedAfter = "2026-11-20T00:00:00.000Z";
    await configure(config);
    const early = await source(1, { receivedAt: "2026-11-19T23:59:59.999Z" });
    await repairRoutingDispatch(env, runtime({}));
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(early.rawKey)
        .first(),
    ).toEqual({ state: "held", failure_code: "notification_not_configured" });
  });
  it("keeps mail ignored by the cutoff ignored under a new revision, until a targeted retry", async () => {
    const config = artifact();
    config.notifyReceivedAfter = "2026-11-20T00:00:00.000Z";
    await configure(config);
    const item = await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
    config.notifyReceivedAfter = "2026-11-12T00:00:00.000Z";
    config.revision = 2;
    await configure(config);
    await repairRoutingDispatch(env, run);
    // A decided job keeps its outcome: an earlier cutoff uncovers nothing by itself.
    expect(destination.requests).toHaveLength(0);
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(destination.requests).toHaveLength(1);
    expect(destination.requests[0]!.operationId).toBe(
      await routingOperationId(item.rawKey, "action"),
    );
  });
  it("does not notify mail a rule ignored when a later revision turns that rule to review", async () => {
    const config: Artifact = artifact();
    const rules = (outcome: "ignore" | "review") =>
      JSON.stringify({
        schemaVersion: 1,
        adoptions: [],
        rules: [{ id: "synthetic-drop", priority: 1, match: 'subject == "Drop"', outcome }],
        fallback: "ignore",
      });
    config.routing.configJson = rules("ignore");
    await configure(config);
    const old = await source(1, { subject: "Drop" });
    const destination = service(),
      run = runtime({ "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
    config.routing.configJson = rules("review");
    config.revision = 2;
    await configure(config);
    const fresh = await source(2, { subject: "Drop" });
    await repairRoutingDispatch(env, run);
    // Only mail decided under the new revision is notified (owner, 2026-12-12 04:02 UTC).
    expect(destination.requests.map((request) => request.operationId)).toEqual([
      await routingOperationId(fresh.rawKey, "action"),
    ]);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT state,revision,rule_id FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(old.rawKey)
        .first(),
    ).toEqual({ state: "ignored", revision: 1, rule_id: "synthetic-drop" });
  });
  it("routes a held job again as soon as a new revision is active", async () => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    delete config.notifyReceivedAfter;
    await configure(config);
    const item = await source();
    const owner = service("not_applicable"),
      destination = service(),
      run = runtime({ owner: owner.binding, "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    const held = await env.MAIL_CATALOG.prepare(
      "SELECT state,failure_code,next_attempt_at FROM routing_dispatch_jobs WHERE raw_key=?",
    )
      .bind(item.rawKey)
      .first<{ state: string; failure_code: string; next_attempt_at: number }>();
    expect(held).toMatchObject({ state: "held", failure_code: "notification_not_configured" });
    // Not yet due: only the new revision makes the next pass pick it up.
    expect(held!.next_attempt_at).toBeGreaterThan(clock);
    config.destination = artifact().destination;
    config.notifyReceivedAfter = artifact().notifyReceivedAfter;
    config.revision = 2;
    config.generation = 2;
    await configure(config);
    await repairRoutingDispatch(env, run);
    expect(destination.requests.map((request) => request.operationId)).toEqual([
      await routingOperationId(item.rawKey, "action"),
    ]);
  });
  it("follows a newer rule set in D1 as the next revision", async () => {
    const config: Artifact = artifact();
    const rules = (outcome: "ignore" | "review") =>
      JSON.stringify({
        schemaVersion: 1,
        adoptions: [],
        rules: [{ id: "synthetic-drop", priority: 1, match: 'subject == "Drop"', outcome }],
        fallback: "ignore",
      });
    config.routing.configJson = rules("review");
    await configure(config);
    const destination = service(),
      run = runtime({ "active-a": destination.binding });
    const first = await source(1, { subject: "Drop" });
    await repairRoutingDispatch(env, run);
    const second = await source(2, { subject: "Drop" });
    await repairRoutingDispatch(env, run);
    expect(destination.requests.map((request) => request.operationId)).toEqual([
      await routingOperationId(first.rawKey, "action"),
      await routingOperationId(second.rawKey, "action"),
    ]);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT revision,accepting FROM routing_dispatch_control WHERE id=1",
      ).first(),
    ).toEqual({ revision: 1, accepting: 1 });

    // A newer rule set in D1 is the next revision: mail after it is decided under it.
    const stored = (await readRuleSet(env.MAIL_CATALOG))!;
    const next = {
      ...stored,
      id: 2,
      operation: "update" as const,
      rules: stored.rules.map((rule) => ({ ...rule, outcome: "ignore" as const })),
    };
    expect(JSON.parse(artifactJson(next)).revision).toBe(2);
    await env.MAIL_CATALOG.batch(ruleSetStatements(env.MAIL_CATALOG, next, 1));
    const third = await source(3, { subject: "Drop" });
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(2);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT state,revision FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(third.rawKey)
        .first(),
    ).toEqual({ state: "ignored", revision: 2 });
  });
  it("ends a cutoff-revoked attempted webhook dead once a newer generation is active", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://old.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    const item = await source();
    const sent: globalThis.Request[] = [];
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(request);
      return new Response(null, { status: 503 });
    });
    await repairRoutingDispatch(env, run);
    config.notifyReceivedAfter = "2026-11-13T00:00:00.000Z";
    config.revision = 2;
    await configure(config);
    clock += 3_600_000;
    await repairRoutingDispatch(env, run);
    expect((await rows())[0]).toMatchObject({ state: "revoked", attempts: 1 });
    config.destination.adapter = webhookAdapter("https://new.example.com/notify");
    config.notifyReceivedAfter = "2026-11-01T00:00:00.000Z";
    config.revision = 3;
    config.generation = 2;
    await configure(config);
    clock += 3_600_000;
    await repairRoutingDispatch(env, run);
    expect(sent).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({ state: "dead", failure_code: "destination_changed" });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT state FROM routing_dispatch_jobs WHERE raw_key=?")
        .bind(item.rawKey)
        .first(),
      // The cutoff decided the job under revision 2; revision 3 does not route it again.
    ).toEqual({ state: "ignored" });
  });
  it("is absent-config disabled and cannot create or send historical notifications", async () => {
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    await source(1, { historical: true });
    expect(await repairRoutingDispatch(env, run)).toEqual({ status: "disabled", processed: 0 });
    await configure(artifact());
    expect((await repairRoutingDispatch(env, run)).processed).toBe(0);
    expect(await rows()).toEqual([]);
    expect(destination.requests).toHaveLength(0);
  });
  it("sends one frozen operation to the sole active target and survives config upgrades", async () => {
    const config = artifact();
    await configure(config);
    const item = await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(destination.requests).toHaveLength(1);
    const request = destination.requests[0]!;
    expect(request.operationId).toBe(await routingOperationId(item.rawKey, "action"));
    expect(request.input).toEqual({ subject: "合成の確認" });
    expect(request.messageId).toBeUndefined();
    expect(JSON.stringify(request)).not.toContain(item.rawKey);
    expect(request.classification).toMatchObject({
      outcome: "review",
      category: null,
      urgent: false,
    });
    expect(request.attempt.generation).toBe(1);
    config.revision = 2;
    await configure(config);
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    expect((await rows())[0]?.state).toBe("handled");
  });
  it("reads only due jobs between full scheduled passes", async () => {
    await env.MAIL_CATALOG.prepare("DELETE FROM catalog_scans").run();
    const config = artifact();
    await configure(config);
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    const scheduled = () => repairRoutingDispatch(env, run, undefined, true);
    const first = await source(1);
    expect((await scheduled()).processed).toBe(1);
    // A source the MIME Workflow did not dispatch waits for the next full pass.
    await source(2);
    expect((await scheduled()).processed).toBe(0);
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_dispatch_jobs SET state='waiting',next_attempt_at=? WHERE raw_key=?",
    )
      .bind(clock, first.rawKey)
      .run();
    expect((await scheduled()).processed).toBe(1);
    expect(destination.requests).toHaveLength(1);
    clock += FULL_SCAN_INTERVAL;
    expect((await scheduled()).processed).toBe(1);
    expect(destination.requests).toHaveLength(2);
    await source(3);
    config.revision = 2;
    await configure(config);
    // A new configuration revision makes the next pass full; decided jobs keep their
    // outcome, so it routes only the new source.
    expect((await scheduled()).processed).toBe(1);
    expect(destination.requests).toHaveLength(3);
  });
  it("keeps a slot for a due retry while a full pass has a backlog", async () => {
    await env.MAIL_CATALOG.prepare("DELETE FROM catalog_scans").run();
    const config = artifact();
    await configure(config);
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    const scheduled = () => repairRoutingDispatch(env, run, undefined, true);
    const live = await source(1);
    expect((await scheduled()).processed).toBe(1);
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_dispatch_jobs SET state='held',next_attempt_at=? WHERE raw_key=?",
    )
      .bind(clock, live.rawKey)
      .run();
    // Four old sources without a job, more than one pass takes.
    // oxlint-disable-next-line no-await-in-loop -- Sources share the catalog; keep their order.
    for (const n of [2, 3, 4, 5]) await source(n);
    await env.MAIL_CATALOG.prepare("DELETE FROM catalog_scans").run();
    clock += 1000;
    expect((await scheduled()).processed).toBe(3);
    // The held live mail was retried in this pass, beside two of the backlog.
    const retried = await env.MAIL_CATALOG.prepare(
      "SELECT state,updated_at FROM routing_dispatch_jobs WHERE raw_key=?",
    )
      .bind(live.rawKey)
      .first<{ state: string; updated_at: number }>();
    expect(retried).toEqual({ state: "complete", updated_at: clock });
    // The scan stays open: two backlog sources are still without a job.
    expect((await scheduled()).processed).toBe(2);
    expect((await scheduled()).processed).toBe(0);
    // A backlog of an older revision's held jobs, due before the live retry.
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_dispatch_jobs SET state='held',next_attempt_at=? WHERE raw_key!=?",
    )
      .bind(clock - 1000, live.rawKey)
      .run();
    config.revision = 2;
    await configure(config);
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_dispatch_jobs SET state='held',revision=2,next_attempt_at=? WHERE raw_key=?",
    )
      .bind(clock, live.rawKey)
      .run();
    clock += 1000;
    expect((await scheduled()).processed).toBe(3);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT updated_at FROM routing_dispatch_jobs WHERE raw_key=?")
        .bind(live.rawKey)
        .first("updated_at"),
    ).toBe(clock);
  });
  describe("retries beside sources that stay held", () => {
    const held = [2, 3, 4, 5, 6, 7];
    const action = async () => (await rows()).find((row) => row.lane === "action");
    /** Six sources no rule or classifier decides, then one whose notification is refused. */
    async function setUp(kind: "mail" | "failed mail" | "SMS" = "mail") {
      const config = artifact();
      config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
      config.destination.offerFields = [];
      config.routing.configJson = JSON.stringify({
        schemaVersion: 1,
        adoptions: [],
        rules: [
          {
            id: "synthetic-one",
            priority: 1,
            match: 'subject == "one" || channel == "sms"',
            outcome: "review",
          },
        ],
        fallback: "unresolved",
      });
      await configure(config);
      const receiver = { status: 503 };
      const run = webhookRuntime(
        { synthetic: signingSecret },
        async () => new Response(null, { status: receiver.status }),
      );
      run.resolveFallback = async () => ({
        outcome: "unknown",
        category: null,
        urgent: false,
        evidenceCode: "synthetic_unknown",
      });
      const scheduled = () => repairRoutingDispatch(env, run, undefined, true);
      // No scan is due until a case starts one.
      await scheduled();
      for (const n of held) {
        // oxlint-disable-next-line no-await-in-loop -- Sources share the catalog.
        const item = await source(n);
        // oxlint-disable-next-line no-await-in-loop -- As above.
        await repairRoutingDispatch(env, run, item.rawKey);
      }
      clock += 1000;
      if (kind === "SMS") {
        await sms("synthetic");
        await scheduled();
      } else {
        const live = await source(1, { subject: "one" });
        if (kind === "failed mail") await processing(live.rawKey, "failed", "blocked");
        await repairRoutingDispatch(env, run, live.rawKey);
      }
      expect(await action()).toMatchObject({ state: "retry", attempts: 1 });
      // The held sources are due before the notification.
      await env.MAIL_CATALOG.prepare(
        "UPDATE routing_dispatch_jobs SET next_attempt_at=? WHERE state='held'",
      )
        .bind(clock - 1000)
        .run();
      receiver.status = 202;
      return { config, scheduled };
    }
    const heldNow = () =>
      env.MAIL_CATALOG.prepare(
        "SELECT count(*) AS n FROM routing_dispatch_jobs WHERE state='held' AND updated_at=?",
      )
        .bind(clock)
        .first("n");
    it.each([
      ["mail", "between full passes"],
      ["mail", "on a full pass"],
      ["mail", "on a new revision"],
      ["failed mail", "between full passes"],
      ["SMS", "between full passes"],
    ] as const)("serves a due notification of %s first, %s", async (kind, when) => {
      const { config, scheduled } = await setUp(kind);
      if (when === "on a full pass")
        await env.MAIL_CATALOG.prepare("DELETE FROM catalog_scans").run();
      if (when === "on a new revision") {
        config.revision = 2;
        await configure(config);
      }
      clock += 300_000;
      expect((await scheduled()).processed).toBe(3);
      expect(await action()).toMatchObject({ state: "accepted", attempts: 2 });
      expect(await heldNow()).toBe(2);
    });
    it("does not serve a notification first while its retry is not due", async () => {
      const { scheduled } = await setUp();
      await env.MAIL_CATALOG.prepare("UPDATE routing_dispatch_outbox SET next_attempt_at=?")
        .bind(clock + 3_600_000)
        .run();
      // An owner lane that is due, which the attempted notification has left behind.
      await env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,
        revision,generation,source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,
        payload_json,request_sha256,grant_fields_json,state,attempts,next_attempt_at,created_at,updated_at)
        SELECT 'synthetic-owner-lane',raw_key,'owner:synthetic-owner',revision,generation,source_sha256,
        extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,request_sha256,
        grant_fields_json,'retry',1,0,created_at,updated_at FROM routing_dispatch_outbox`).run();
      clock += 300_000;
      expect((await scheduled()).processed).toBe(3);
      expect(await heldNow()).toBe(3);
      expect(await action()).toMatchObject({ state: "retry", attempts: 1 });
    });
  });
  it("an unrelated OTP owner's not_applicable result falls through to ordinary routing", async () => {
    await configure(await withOwner(artifact()));
    await source();
    const owner = service("not_applicable"),
      destination = service();
    await repairRoutingDispatch(
      env,
      runtime({ owner: owner.binding, "active-a": destination.binding }),
    );
    expect(owner.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(1);
    expect((await rows()).map((row) => row.state)).toEqual(["handled", "not_applicable"]);
  });
  it("a handled owner suppresses ordinary action and is not replayed after manifest upgrade", async () => {
    const config = await withOwner(artifact());
    await configure(config);
    await source();
    const owner = service(),
      destination = service();
    const run = runtime({ owner: owner.binding, "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    config.revision = 2;
    await withOwner(config, ["subject"], "2.0.0");
    await configure(config);
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(0);
  });
  it.each(["handled", "uncertain"] as const)(
    "never discloses a prior %s ordinary action to a newly adopted owner",
    async (result) => {
      const config = artifact();
      await configure(config);
      await source();
      const destination = service(result),
        owner = service();
      const run = runtime({ "active-a": destination.binding, owner: owner.binding });
      await repairRoutingDispatch(env, run);
      config.revision = 2;
      await withOwner(config);
      await configure(config);
      await advance();
      await repairRoutingDispatch(env, run);
      expect(owner.requests).toHaveLength(0);
      expect(destination.requests).toHaveLength(1);
    },
  );
  it("terminal policy ignore stops Cron polling until explicit targeted reconsideration", async () => {
    await configure(artifact());
    const item = await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    let gates = 0;
    run.gateNotification = async () => {
      gates++;
      return { outcome: "ignore", evidenceCode: "acknowledged_case" };
    };
    await repairRoutingDispatch(env, run);
    await advance();
    await repairRoutingDispatch(env, run);
    expect(gates).toBe(1);
    expect(destination.requests).toHaveLength(0);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(item.rawKey)
        .first(),
    ).toEqual({ state: "ignored", failure_code: "acknowledged_case" });
    run.gateNotification = async () => ({
      outcome: "allow",
      evidenceCode: "operator_reconsidered",
    });
    await repairRoutingDispatch(env, run, item.rawKey);
    expect(destination.requests).toHaveLength(1);
  });
  it("rejects two owners behind one binding before any disclosure", async () => {
    const config = await withOwner(artifact());
    const routing = JSON.parse(config.routing.configJson) as {
      adoptions: Record<string, unknown>[];
    };
    const otherManifest = {
      ...(JSON.parse(config.routing.manifests[0]!.json) as Record<string, unknown>),
      pluginId: "other-owner",
    };
    const json = JSON.stringify(otherManifest);
    // Both name the same binding.
    routing.adoptions.push({ ...routing.adoptions[0], pluginId: "other-owner", priority: 2 });
    config.routing.configJson = JSON.stringify(routing);
    config.routing.manifests.push({ json });
    await expect(configure(config)).rejects.toThrow();
    routing.adoptions[1]!["ref"] = "other";
    config.routing.configJson = JSON.stringify(routing);
    await configure(config);
    expect((await loadDispatchConfiguration(env))?.owners).toHaveLength(2);
  });
  it.each([
    { url: "https://tayori.takuk.me/in/fumi", through: "binding" },
    { url: "https://tayori.takuk.me.example.com/in/fumi", through: "network" },
    { url: "https://notification.example.com/in/fumi", through: "network" },
  ])("sends the notification webhook to $url through the $through", async ({ url, through }) => {
    const config = artifact();
    config.destination.adapter = webhookAdapter(url);
    config.destination.offerFields = [];
    await configure(config);
    await source();
    const sent: { through: string; request: globalThis.Request }[] = [];
    const accept =
      (name: string): typeof fetch =>
      async (input, init) => {
        sent.push({ through: name, request: new globalThis.Request(input, init) });
        return new Response(null, { status: 202 });
      };
    const network = vi.spyOn(globalThis, "fetch").mockImplementation(accept("network"));
    try {
      await repairRoutingDispatch(
        {
          MAIL_ARCHIVE: env.MAIL_ARCHIVE,
          MAIL_CATALOG: env.MAIL_CATALOG,
          ROUTING_DISPATCH_AUTH: JSON.stringify({ synthetic: signingSecret }),
          TAYORI: { fetch: accept("binding") },
        },
        {
          now: () => clock,
          gateNotification: async () => ({ outcome: "allow", evidenceCode: "synthetic_allowed" }),
        },
      );
    } finally {
      network.mockRestore();
    }
    expect(sent.map((call) => [call.through, call.request.method, call.request.url])).toEqual([
      [through, "POST", url],
    ]);
    const row = (await rows())[0]!;
    expect(row.state).toBe("accepted");
    expect(await verifiedWebhook(sent[0]!.request, signingSecret, row.operation_id)).toBe(
      row.payload_json,
    );
  });
  it("routes a notification in a bounded number of D1 round trips", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    const mail = await source();
    // As the receipt workflow and the rules leave it by then.
    await indexMailIdentity(env, mail.rawKey);
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,checked_at) VALUES(?,?,'example.com','pass',1)",
    )
      .bind(mail.rawKey, mail.sha)
      .run();
    const run = webhookRuntime(
      { synthetic: signingSecret },
      async () => new Response(null, { status: 202 }),
    );
    // Each call below is one round trip to D1; on a Workflow far from the database each
    // costs a quarter of a second (2026-12-11). Was 26 before reads and writes that
    // belong together were batched.
    let trips = 0;
    const counted = (db: D1DatabaseSession): D1DatabaseSession =>
      new Proxy(db, {
        get(target, property) {
          const value = Reflect.get(target, property, target) as unknown;
          if (property === "batch")
            return (statements: D1PreparedStatement[]) => {
              trips++;
              return target.batch(statements);
            };
          if (property === "prepare")
            return (sql: string) =>
              new Proxy(target.prepare(sql), {
                get(statement, key) {
                  const member = Reflect.get(statement, key, statement) as unknown;
                  if (key === "first" || key === "all" || key === "run" || key === "raw")
                    return (...a: unknown[]) => {
                      trips++;
                      return (member as (...b: unknown[]) => unknown).apply(statement, a);
                    };
                  if (key !== "bind")
                    return typeof member === "function" ? member.bind(statement) : member;
                  return (...values: unknown[]) => {
                    const bound = statement.bind(...values);
                    for (const name of ["first", "all", "run", "raw"] as const) {
                      const call = (bound[name] as (...a: unknown[]) => unknown).bind(bound);
                      Object.assign(bound, {
                        [name]: (...a: unknown[]) => {
                          trips++;
                          return call(...a);
                        },
                      });
                    }
                    return bound;
                  };
                },
              });
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    const catalog = new Proxy(env.MAIL_CATALOG, {
      get(target, property) {
        if (property === "withSession")
          return (constraint?: D1SessionConstraint) => counted(target.withSession(constraint));
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const result = await dispatchRoutingSource(
      { MAIL_ARCHIVE: env.MAIL_ARCHIVE, MAIL_CATALOG: catalog },
      "ingest/2026-11-12/synthetic-0001/raw.eml",
      run,
    );
    expect(result).toMatchObject({ status: "complete", processed: 1 });
    expect((await rows())[0]?.state).toBe("accepted");
    // 16 before ADR 0020: the dispatch configuration and the classifier policy are now
    // read from D1 rows. One more finds copies of the same message.
    expect(trips).toBeLessThanOrEqual(19);
  });
  it("signs one accepted webhook with identifiers and classification only", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    await source();
    const sent: globalThis.Request[] = [];
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(request);
      return new Response(null, { status: 202 });
    });
    await repairRoutingDispatch(env, run);
    await advance();
    await repairRoutingDispatch(env, run);
    expect(sent).toHaveLength(1);
    const row = (await rows())[0]!;
    expect(row).toMatchObject({ state: "accepted", failure_code: "http_acceptance_only" });
    const body = await verifiedWebhook(sent[0]!, signingSecret, row.operation_id);
    expect(body).toBe(row.payload_json);
    const payload = JSON.parse(body) as Record<string, unknown>;
    expect(payload).toMatchObject({
      kind: "notification",
      messageId: "mail_synthetic-0001",
      input: {},
    });
    expect(body).not.toContain("合成");
    expect(sent[0]!.headers.get("Authorization")).toBeNull();
  });
  it("never follows redirects on a webhook delivery and retries 302 responses", async () => {
    const seen: { url: string; redirect: string | undefined }[] = [];
    const result = await exchangeWebhook(
      webhookAdapter("https://notification.example.com/notify"),
      {
        auth: { synthetic: signingSecret },
        fetch: async (input, init) => {
          seen.push({
            url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
            redirect: init?.redirect,
          });
          return new Response(null, {
            status: 302,
            headers: { location: "https://other.example.com/notify" },
          });
        },
      },
      "op_synthetic_redirect",
      "{}",
    );
    expect(result).toBe("retry");
    expect(seen).toEqual([{ url: "https://notification.example.com/notify", redirect: "manual" }]);
  });
  it("holds a webhook destination whose authRef hits an inherited prototype key", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter(
      "https://notification.example.com/notify",
      "constructor",
    );
    config.destination.offerFields = [];
    await configure(config);
    const loaded = (await loadDispatchConfiguration(env))!;
    await source();
    const sent: globalThis.Request[] = [];
    const inheritedAuth = Object.create({ constructor: signingSecret }) as Record<string, string>;
    inheritedAuth["synthetic"] = signingSecret;
    const run = webhookRuntime(inheritedAuth, async (request) => {
      sent.push(request);
      return new Response(null, { status: 202 });
    });
    expect(await repairRoutingDispatch(env, run)).toMatchObject({ status: "complete" });
    expect(sent).toHaveLength(0);
    expect(await rows()).toEqual([]);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT destination_sha256 FROM routing_dispatch_control",
      ).first(),
    ).toEqual({
      destination_sha256: await dispatchDigest(JSON.stringify([loaded.destinationSha256, null])),
    });
  });
  it("notifies an SMS through the same rules, classifier, gate and webhook, never offering it to an owner that does not read channel", async () => {
    // An owner whose manifest matches everything still never sees an SMS.
    const config = await withOwner(artifact(), ["subject"], "1.0.0", "true");
    const rules = JSON.parse(config.routing.configJson) as { rules: unknown[] };
    rules.rules = [
      {
        id: "synthetic-sms-sender",
        priority: 1,
        match: 'channel == "sms" && from == "+81000000009" && to == "+817000000001"',
        outcome: "review",
        category: "security",
        urgent: true,
      },
    ];
    config.routing.configJson = JSON.stringify(rules);
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    config.notifyReceivedAfter = new Date(clock - 60_000).toISOString();
    await configure(config);
    const owner = service("handled");
    const matched = await sms("Synthetic code 000000");
    const other = await sms("Synthetic notice", undefined, "+81000000008");
    const before = await sms("Synthetic old code", new Date(clock - 120_000).toISOString());
    const sent: globalThis.Request[] = [];
    const fallback = vi.fn<NonNullable<RoutingDispatchRuntime["resolveFallback"]>>(async () => ({
      outcome: "leave",
      category: null,
      urgent: false,
      evidenceCode: "model_policy_exclusion",
    }));
    const base = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(request);
      return new Response(null, { status: 202 });
    });
    const run: RoutingDispatchRuntime = {
      ...base,
      transport: { ...base.transport!, rpcServices: { owner: owner.binding } },
      resolveFallback: fallback,
    };
    // A scheduled pass finds new SMS without any Workflow hook.
    await repairRoutingDispatch(env, run, undefined, true);
    await advance();
    await repairRoutingDispatch(env, run, undefined, true);
    expect(owner.requests).toHaveLength(0);
    expect(sent).toHaveLength(1);
    const row = (await rows())[0]!;
    expect(row).toMatchObject({ state: "accepted" });
    const body = await verifiedWebhook(sent[0]!, signingSecret, row.operation_id);
    expect(JSON.parse(body)).toMatchObject({
      kind: "notification",
      messageId: matched.id,
      classification: { outcome: "review", category: "security", urgent: true },
      input: {},
    });
    expect(body).not.toContain("Synthetic code");
    // The unmatched SMS went to the classifier as SMS; the old one stopped at the cutoff.
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback.mock.calls[0]![0]).toMatchObject({
      basis: "sms",
      messageId: other.id,
      metadata: { subject: "", from: "+81000000008", to: "+817000000001", hasAttachments: false },
      sms: { text: "Synthetic notice" },
    });
    const jobs = (
      await env.MAIL_CATALOG.prepare(
        "SELECT raw_key,state,failure_code FROM routing_dispatch_jobs ORDER BY raw_key",
      ).all<{ raw_key: string; state: string; failure_code: string | null }>()
    ).results;
    expect(
      Object.fromEntries(jobs.map((job) => [job.raw_key, [job.state, job.failure_code]])),
    ).toEqual({
      [matched.rawKey]: ["complete", null],
      [other.rawKey]: ["ignored", "model_policy_exclusion"],
      [before.rawKey]: ["ignored", "received_before_cutoff"],
    });
    // Nothing is sent twice.
    await advance();
    await repairRoutingDispatch(env, run, undefined, true);
    expect(sent).toHaveLength(1);
  });
  it("finds a new SMS on the next scheduled pass and an older one on the full pass", async () => {
    await env.MAIL_CATALOG.prepare("DELETE FROM catalog_scans").run();
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    config.notifyReceivedAfter = new Date(clock - 3 * 24 * 60 * 60 * 1000).toISOString();
    await configure(config);
    const sent: string[] = [];
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(JSON.parse(await request.text()).messageId);
      return new Response(null, { status: 202 });
    });
    const scheduled = () => repairRoutingDispatch(env, run, undefined, true);
    // The first pass is full and finds nothing, so it closes the scan.
    expect((await scheduled()).processed).toBe(0);
    const recent = await sms("Synthetic code 000000");
    const old = await sms("Synthetic old", new Date(clock - 2 * 24 * 60 * 60 * 1000).toISOString());
    await advance();
    expect((await scheduled()).processed).toBe(1);
    expect(sent).toEqual([recent.id]);
    await advance();
    expect((await scheduled()).processed).toBe(0);
    clock += FULL_SCAN_INTERVAL;
    expect((await scheduled()).processed).toBe(1);
    expect(sent).toEqual([recent.id, old.id]);
  });
  it("holds an SMS for a destination that is not a generic webhook", async () => {
    const config = artifact();
    config.notifyReceivedAfter = new Date(clock - 60_000).toISOString();
    await configure(config);
    const stored = await sms("Synthetic code 000000");
    const destination = service();
    await repairRoutingDispatch(env, runtime({ "active-a": destination.binding }), undefined, true);
    expect(destination.requests).toHaveLength(0);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(stored.rawKey)
        .first(),
    ).toEqual({ state: "held", failure_code: "sms_destination_unsupported" });
  });
  it("holds an SMS notification when its row changes during gating", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    config.notifyReceivedAfter = new Date(clock - 60_000).toISOString();
    await configure(config);
    const stored = await sms("Synthetic code 000000");
    const sent: globalThis.Request[] = [];
    const base = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(request);
      return new Response(null, { status: 202 });
    });
    await repairRoutingDispatch(env, {
      ...base,
      gateNotification: async () => {
        await env.MAIL_CATALOG.prepare("UPDATE sms_messages SET raw_sha256=? WHERE raw_key=?")
          .bind("d".repeat(64), stored.rawKey)
          .run();
        return { outcome: "allow", evidenceCode: "synthetic_allowed" };
      },
    });
    expect(sent).toHaveLength(0);
    expect((await rows()).map((row) => row.state)).toEqual(["ready"]);
  });
  it("resends a failed webhook with the same id and body until accepted", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    await source();
    const sent: globalThis.Request[] = [];
    let status = 503;
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(request);
      if (status === 0) throw new Error("Synthetic lost response");
      return new Response(null, { status });
    });
    await repairRoutingDispatch(env, run);
    expect((await rows())[0]).toMatchObject({
      state: "retry",
      attempts: 1,
      failure_code: "webhook_not_accepted",
    });
    status = 0;
    await advance();
    await repairRoutingDispatch(env, run);
    expect((await rows())[0]).toMatchObject({ state: "retry", attempts: 2 });
    status = 200;
    clock += 300_000;
    await repairRoutingDispatch(env, run);
    const row = (await rows())[0]!;
    expect(row).toMatchObject({ state: "accepted", attempts: 3 });
    expect(sent).toHaveLength(3);
    const bodies = await Promise.all(
      sent.map((request) => verifiedWebhook(request, signingSecret, row.operation_id)),
    );
    expect(new Set(bodies)).toEqual(new Set([row.payload_json]));
  });
  it("ends an unaccepted webhook dead after the attempt budget", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    await source();
    let calls = 0;
    const run = webhookRuntime({ synthetic: signingSecret }, async () => {
      calls++;
      return new Response(null, { status: 500 });
    });
    for (let index = 0; index < 7; index++) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential repairs model successive cron runs.
      await repairRoutingDispatch(env, run);
      clock += 3_700_000;
    }
    expect(calls).toBe(5);
    expect((await rows())[0]).toMatchObject({
      state: "dead",
      attempts: 5,
      failure_code: "retry_exhausted",
    });
  });
  it("retries an interrupted webhook attempt instead of holding it uncertain", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    await source();
    let accept = false;
    let calls = 0;
    const run = webhookRuntime({ synthetic: signingSecret }, async () => {
      calls++;
      return new Response(null, { status: accept ? 204 : 500 });
    });
    await repairRoutingDispatch(env, run);
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_dispatch_outbox SET state='sending',lease_token='lost',lease_until=1 WHERE state='retry'",
    ).run();
    accept = true;
    clock += 600_000;
    await repairRoutingDispatch(env, run);
    expect(calls).toBe(2);
    expect((await rows())[0]).toMatchObject({ state: "accepted", attempts: 2 });
  });
  it("keeps an attempted webhook on its destination across a rule revision", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    await source();
    const hosts: string[] = [];
    let status = 500;
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      hosts.push(new URL(request.url).host);
      return new Response(null, { status });
    });
    await repairRoutingDispatch(env, run);
    config.revision = 2;
    await configure(config);
    status = 200;
    clock += 600_000;
    await repairRoutingDispatch(env, run);
    expect(hosts).toEqual(["notification.example.com", "notification.example.com"]);
    expect((await rows())[0]).toMatchObject({ state: "accepted", attempts: 2 });
  });
  it("never re-targets an attempted webhook to a new destination generation", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://old.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    await source();
    const hosts: string[] = [];
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      hosts.push(new URL(request.url).host);
      return new Response(null, { status: 500 });
    });
    await repairRoutingDispatch(env, run);
    config.revision = 2;
    config.generation = 2;
    config.destination.adapter = webhookAdapter("https://new.example.com/notify");
    await configure(config);
    clock += 600_000;
    await repairRoutingDispatch(env, run);
    clock += 600_000;
    await repairRoutingDispatch(env, run);
    expect(hosts).toEqual(["old.example.com"]);
    expect((await rows())[0]).toMatchObject({
      state: "dead",
      failure_code: "destination_changed",
    });
  });
  it("ends an attempted webhook that reaches retry after a newer generation activated", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://old.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    await source();
    const hosts: string[] = [];
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      hosts.push(new URL(request.url).host);
      return new Response(null, { status: 500 });
    });
    await repairRoutingDispatch(env, run);
    // Model the race: the observation that activates generation 2 does not see the
    // row as retry, and the old attempt's result lands as retry afterwards.
    await env.MAIL_CATALOG.prepare("UPDATE routing_dispatch_outbox SET state='accepted'").run();
    config.revision = 2;
    config.generation = 2;
    config.destination.adapter = webhookAdapter("https://new.example.com/notify");
    await configure(config);
    await repairRoutingDispatch(env, run);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT generation FROM routing_dispatch_control").first(),
    ).toEqual({ generation: 2 });
    await env.MAIL_CATALOG.prepare("UPDATE routing_dispatch_outbox SET state='retry'").run();
    clock += 600_000;
    await repairRoutingDispatch(env, run);
    expect(hosts).toEqual(["old.example.com"]);
    expect((await rows())[0]).toMatchObject({
      state: "dead",
      generation: 1,
      failure_code: "destination_changed",
    });
  });
  it("rebuilds a never-attempted webhook row for a new destination generation", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://old.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    await source();
    const hosts: string[] = [];
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      hosts.push(new URL(request.url).host);
      return new Response(null, { status: 202 });
    });
    let gate = false;
    run.gateNotification = async () =>
      gate
        ? { outcome: "allow", evidenceCode: "synthetic_allow" }
        : { outcome: "hold", evidenceCode: "synthetic_hold" };
    await repairRoutingDispatch(env, run);
    expect((await rows())[0]).toMatchObject({ state: "ready", attempts: 0 });
    config.revision = 2;
    config.generation = 2;
    config.destination.adapter = webhookAdapter("https://new.example.com/notify");
    await configure(config);
    gate = true;
    await advance();
    await repairRoutingDispatch(env, run);
    expect(hosts).toEqual(["new.example.com"]);
    expect((await rows())[0]).toMatchObject({ state: "accepted", generation: 2 });
  });
  it("rejects mail field grants on a generic webhook destination", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = ["subject"];
    await expect(configure(config)).rejects.toThrow();
  });
  it("holds a webhook whose secret is not a whsec signing secret", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    await source();
    let calls = 0;
    const run = webhookRuntime({ synthetic: "synthetic-webhook-auth-0000000" }, async () => {
      calls++;
      return new Response(null, { status: 202 });
    });
    await repairRoutingDispatch(env, run);
    expect(calls).toBe(0);
    expect(await rows()).toHaveLength(0);
  });
  // A reference names only an entry the trusted map defines itself. `constructor`
  // passes the reference syntax but is an inherited Object.prototype member.
  it.each(["missing", "constructor"])(
    "holds an owner whose RPC serviceRef %s has no mapped service, before any offer",
    async (ref) => {
      const config: Artifact = await withOwner(artifact());
      config.destination = null;
      withRef(config, ref);
      await configure(config);
      const item = await source(1, atClock());
      const owner = service();
      await repairRoutingDispatch(env, runtime({ owner: owner.binding }));
      expect(owner.requests).toHaveLength(0);
      expect(await rows()).toHaveLength(0);
      expect(
        await env.MAIL_CATALOG.prepare(
          "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
        )
          .bind(item.rawKey)
          .first(),
      ).toEqual({ state: "waiting", failure_code: "owner_pending" });
    },
  );
  it("does not bind an inherited RPC identity into the destination generation", async () => {
    const config = artifact();
    config.destination.adapter = rpcAdapter("constructor");
    await configure(config);
    const run = runtime({});
    run.transport!.rpcIdentities = { default: "synthetic-identity" };
    expect(await activateRoutingDispatch(env, run)).toBe("active");
    // Without a mapped identity the generation is the configured destination alone.
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT destination_sha256 FROM routing_dispatch_control",
      ).first(),
    ).toEqual({
      destination_sha256: (await loadDispatchConfiguration(env))!.destinationSha256,
    });
  });
  it("keeps an immutable per-invocation credential snapshot across asynchronous gates", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://adapter.example.com/notify", "active");
    config.destination.offerFields = [];
    await configure(config);
    await source();
    const auth: Record<string, string> = { active: signingSecret };
    let sent: globalThis.Request | undefined;
    const run: RoutingDispatchRuntime = {
      ...webhookRuntime(auth, async (request) => {
        sent = request;
        return new Response(null, { status: 202 });
      }),
      gateNotification: async () => {
        auth["active"] = otherSigningSecret;
        return { outcome: "allow", evidenceCode: "synthetic_allowed" };
      },
    };
    await repairRoutingDispatch(env, run);
    const row = (await rows())[0]!;
    await verifiedWebhook(sent!, signingSecret, row.operation_id);
  });
  it("revoked adoption prevents any later owner offer while preserving safe fallback", async () => {
    const config = await withOwner(artifact());
    await configure(config);
    await source();
    const owner = service("retryable_error"),
      destination = service();
    const run = runtime({ owner: owner.binding, "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    const routing = JSON.parse(config.routing.configJson) as { adoptions: { enabled: boolean }[] };
    routing.adoptions[0]!.enabled = false;
    config.routing.configJson = JSON.stringify(routing);
    config.revision = 2;
    await configure(config);
    await advance();
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(1);
  });
  it("two concurrent repairs cannot send the same logical operation twice", async () => {
    await configure(artifact());
    await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    await Promise.all([repairRoutingDispatch(env, run), repairRoutingDispatch(env, run)]);
    expect(destination.requests).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
  });
  it("a timed-out owner never falls through to an ordinary notification", async () => {
    const config = await withOwner(artifact());
    await configure(config);
    await source(1, atClock());
    const destination = service();
    const owner: RoutingOfferService = {
      offer: () => new Promise(() => undefined),
      receipt: async (request) => ({ ...request, result: "uncertain" }),
    };
    // An owner has 5,000 ms (ADR 0015); only the timers move, not the test.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const repair = repairRoutingDispatch(
        env,
        runtime({ owner, "active-a": destination.binding }),
      );
      const state = { settled: false };
      void repair.finally(() => {
        state.settled = true;
      });
      // Well past the deadline, a second at a time, until the repair settles.
      for (let second = 0; second < 30 && !state.settled; second++)
        // oxlint-disable-next-line no-await-in-loop -- Each step lets the repair run.
        await vi.advanceTimersByTimeAsync(1000);
      expect(state.settled).toBe(true);
      await repair;
    } finally {
      vi.useRealTimers();
    }
    expect(destination.requests).toHaveLength(0);
    expect((await rows())[0]?.state).toBe("uncertain");
  });
  it("passes only explicitly adopted trusted-envelope/text inputs with derivative hash verification", async () => {
    await configure(await withOwner(artifact(), ["subject", "envelope", "text"]));
    const item = await source();
    const owner = service();
    await repairRoutingDispatch(env, runtime({ owner: owner.binding }));
    expect(owner.requests[0]?.input).toEqual({
      subject: "合成の確認",
      text: item.text,
      envelope: {
        from: "smtp@example.invalid",
        to: "otp@example.invalid",
        receivedAt: "2026-11-12T00:00:00.000Z",
      },
    });
    expect(owner.requests[0]?.input).not.toHaveProperty("to");
  });
  it("never discloses modified derivative text, and ends that owner's lane without a send", async () => {
    await configure(await withOwner(artifact(), ["subject", "text"]));
    const item = await source();
    await env.MAIL_ARCHIVE.put(item.textKey, "altered");
    const owner = service();
    await repairRoutingDispatch(env, runtime({ owner: owner.binding }));
    expect(owner.requests).toHaveLength(0);
    expect(
      (await rows()).map((row) => [row.lane, row.state, row.failure_code, row.payload_json]),
    ).toEqual([["owner:synthetic-owner", "dead", "input_unavailable", "{}"]]);
  });
  it("holds ambiguity and reconciles before any fallback", async () => {
    await configure(await withOwner(artifact()));
    await source(1, atClock());
    const owner = service("uncertain"),
      destination = service();
    const run = runtime({ owner: owner.binding, "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
    await advance();
    owner.setStatus("handled");
    await repairRoutingDispatch(env, run);
    expect(owner.lookups).toHaveLength(1);
    expect(owner.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(0);
    expect((await rows())[0]?.state).toBe("handled");
  });
  it("blocks replacement destination activation until the old ambiguous action is reconciled", async () => {
    const config = artifact();
    await configure(config);
    await source();
    const first = service("uncertain"),
      second = service();
    const run = runtime({ "active-a": first.binding, "active-b": second.binding });
    await repairRoutingDispatch(env, run);
    config.revision = 2;
    config.generation = 2;
    config.destination = { ...config.destination, id: "active-b", adapter: rpcAdapter("active-b") };
    await configure(config);
    await source(2);
    await advance();
    expect((await repairRoutingDispatch(env, run)).status).toBe("draining");
    expect(second.requests).toHaveLength(0);
    const control = async () =>
      env.MAIL_CATALOG.prepare(
        "SELECT revision,generation,accepting FROM routing_dispatch_control WHERE id=1",
      ).first();
    // The old revision stops accepting claims while the handoff drains.
    expect(await control()).toEqual({ revision: 1, generation: 1, accepting: 0 });
    first.setStatus("handled");
    await advance();
    await repairRoutingDispatch(env, run);
    expect(await control()).toEqual({ revision: 2, generation: 2, accepting: 1 });
    expect(first.requests).toHaveLength(1);
    expect(second.requests).toHaveLength(1);
    expect(second.requests[0]?.attempt.generation).toBe(2);
  });
  it("expired old-generation attempts cannot commit after a target handoff", async () => {
    const config = artifact();
    config.destination.adapter = { kind: "rpc", serviceRef: "active-a", timeoutMs: 5 };
    await configure(config);
    await source();
    let stale: Request | undefined;
    let release: (() => void) | undefined;
    let oldCommits = 0;
    const first: RoutingOfferService = {
      offer: async (request) => {
        stale = request;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        if (Date.now() < request.attempt.expiresAt) oldCommits++;
        return {
          schemaVersion: 1,
          operationId: request.operationId,
          requestSha256: request.requestSha256,
          result: "retryable_error",
        };
      },
      receipt: async (request) => ({ ...request, result: "not_found" }),
    };
    const second = service();
    const run = runtime({ "active-a": first, "active-b": second.binding });
    await repairRoutingDispatch(env, run);
    expect(stale).toBeDefined();
    config.revision = 2;
    config.generation = 2;
    config.destination = { ...config.destination, id: "active-b", adapter: rpcAdapter("active-b") };
    await configure(config);
    await advance();
    await repairRoutingDispatch(env, run);
    release?.();
    await Promise.resolve();
    expect(oldCommits).toBe(0);
    expect(second.requests).toHaveLength(1);
  });
  it("rejects stale revisions and a destination change without a generation increase", async () => {
    const config = artifact();
    await configure(config);
    await repairRoutingDispatch(env);
    config.revision = 2;
    config.destination.id = "active-b";
    await configure(config);
    expect((await repairRoutingDispatch(env)).status).toBe("stale");
    config.revision = 1;
    await configure(config);
    expect((await repairRoutingDispatch(env)).status).toBe("stale");
  });
  it("cannot activate a same-generation destination change after a concurrent activation", async () => {
    await configure(artifact());
    await repairRoutingDispatch(env);
    const first = artifact();
    first.revision = 2;
    first.generation = 2;
    first.destination.id = "active-b";
    const second = artifact();
    second.revision = 3;
    second.generation = 2;
    second.destination.id = "active-c";
    await configure(second);
    let interleaved = false;
    // Hold this worker's activation statement until another worker, which read
    // the artifact with revision 2, has activated it.
    const session = env.MAIL_CATALOG.withSession("first-primary");
    const catalog = {
      withSession: () => ({
        batch: session.batch.bind(session),
        prepare(query: string) {
          const statement = session.prepare(query);
          if (!query.startsWith("UPDATE routing_dispatch_control SET revision=")) return statement;
          return {
            bind: (...values: unknown[]) => ({
              async run() {
                if (!interleaved) {
                  interleaved = true;
                  await configure(first);
                  expect(await activateRoutingDispatch(env)).toBe("active");
                }
                return statement.bind(...values).run();
              },
            }),
          };
        },
      }),
    } as unknown as D1Database;
    expect(
      (await repairRoutingDispatch({ MAIL_ARCHIVE: env.MAIL_ARCHIVE, MAIL_CATALOG: catalog }))
        .status,
    ).toBe("stale");
    expect(interleaved).toBe(true);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT revision,generation FROM routing_dispatch_control WHERE id=1",
      ).first(),
    ).toEqual({ revision: 2, generation: 2 });
  });
  it("leaves acceptance open when a concurrent worker activated first", async () => {
    await configure(artifact());
    await repairRoutingDispatch(env);
    let interleaved = false;
    // Hold this worker's pre-activation batch until another worker, which read
    // `winner`, has activated it; this worker still holds `stored`.
    const race = async (winner: Artifact, stored: Artifact) => {
      interleaved = false;
      const session = env.MAIL_CATALOG.withSession("first-primary");
      const closing = new WeakSet<D1PreparedStatement>();
      const catalog = {
        withSession: () => ({
          prepare: (sql: string) => {
            const statement = session.prepare(sql);
            if (!sql.startsWith("UPDATE routing_dispatch_control SET accepting=0 WHERE id=1 AND"))
              return statement;
            return {
              bind: (...values: unknown[]) => {
                const bound = statement.bind(...values);
                closing.add(bound);
                return bound;
              },
            };
          },
          async batch(statements: D1PreparedStatement[]) {
            // Only the batch that closes acceptance under the fence, not observe()'s
            // first read of the control row.
            if (!interleaved && statements.length === 2 && closing.has(statements[0]!)) {
              interleaved = true;
              await configure(winner);
              expect(await activateRoutingDispatch(env)).toBe("active");
              await configure(stored);
            }
            return session.batch(statements);
          },
        }),
      } as unknown as D1Database;
      await configure(stored);
      const { status } = await repairRoutingDispatch({
        MAIL_ARCHIVE: env.MAIL_ARCHIVE,
        MAIL_CATALOG: catalog,
      });
      expect(interleaved).toBe(true);
      return status;
    };
    const control = async () =>
      env.MAIL_CATALOG.prepare(
        "SELECT revision,generation,accepting FROM routing_dispatch_control WHERE id=1",
      ).first();
    const same = artifact();
    same.revision = 2;
    expect(await race(same, same)).not.toBe("draining");
    expect(await control()).toEqual({ revision: 2, generation: 1, accepting: 1 });
    const winner = artifact();
    winner.revision = 3;
    winner.generation = 2;
    winner.destination.id = "active-b";
    const loser = artifact();
    loser.revision = 4;
    loser.generation = 2;
    loser.destination.id = "active-c";
    expect(await race(winner, loser)).toBe("stale");
    expect(await control()).toEqual({ revision: 3, generation: 2, accepting: 1 });
  });
  it("revocation during asynchronous gating prevents the pending notification", async () => {
    const config = artifact();
    await configure(config);
    await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    run.gateNotification = async () => {
      config.revision = 2;
      config.enabled = false;
      await configure(config);
      return { outcome: "allow", evidenceCode: "synthetic_allowed" };
    };
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
  });
  it("source provenance changes during gating prevent dispatch", async () => {
    await configure(artifact());
    const item = await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    run.gateNotification = async () => {
      await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET notify_events=0 WHERE raw_key=?")
        .bind(item.rawKey)
        .run();
      return { outcome: "allow", evidenceCode: "synthetic_allowed" };
    };
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
  });
  it("does not replay a changed source revision under a frozen request identity", async () => {
    await configure(artifact());
    const item = await source();
    const destination = service("retryable_error");
    const run = runtime({ "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    await env.MAIL_CATALOG.prepare("UPDATE mail_extractions SET updated_at=2 WHERE raw_key=?")
      .bind(item.rawKey)
      .run();
    await advance();
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    const record = await env.MAIL_CATALOG.prepare(
      "SELECT extraction_updated_at,state FROM routing_dispatch_jobs WHERE raw_key=?",
    )
      .bind(item.rawKey)
      .first();
    expect(record).toMatchObject({ extraction_updated_at: 2, state: "waiting" });
  });
  it("retries a guaranteed-no-effect owner error with the same id/hash, then ends the lane dead", async () => {
    await configure(await withOwner(artifact()));
    await source(1, atClock());
    const owner = service("retryable_error");
    const run = runtime({ owner: owner.binding });
    for (let index = 0; index < 6; index++) {
      // oxlint-disable-next-line no-await-in-loop -- Drive sequential retry generations and durable state.
      await repairRoutingDispatch(env, run);
      clock += 100_000;
    }
    expect(owner.requests).toHaveLength(5);
    expect(new Set(owner.requests.map((request) => request.operationId)).size).toBe(1);
    expect(new Set(owner.requests.map((request) => request.requestSha256)).size).toBe(1);
    expect((await rows())[0]?.state).toBe("dead");
    // Its owner failure notification (ADR 0014) waits for the destination's binding.
    expect((await routingDispatchStatus(env.MAIL_CATALOG)).held).toHaveLength(1);
  });
  it("quarantines repeated unknown status and allows verified administrative receipt reconciliation", async () => {
    await configure(artifact());
    await source();
    const destination = service("uncertain");
    const run = runtime({ "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    for (let index = 0; index < 6; index++) {
      clock += 100_000;
      // oxlint-disable-next-line no-await-in-loop -- Sequential status budget exhaustion.
      await repairRoutingDispatch(env, run);
    }
    expect(destination.lookups).toHaveLength(5);
    const row = (await rows())[0]!;
    expect(row.failure_code).toBe("reconciliation_exhausted");
    await recordRoutingDispatchReceipt(env.MAIL_CATALOG, {
      schemaVersion: 1,
      operationId: row.operation_id,
      requestSha256: row.request_sha256,
      result: "handled",
    });
    expect((await rows())[0]?.state).toBe("handled");
  });
  it("administrative drain blocks new offers until explicit activation", async () => {
    await configure(artifact());
    await repairRoutingDispatch(env);
    await drainRoutingDispatch(env.MAIL_CATALOG);
    await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    expect((await repairRoutingDispatch(env, run)).status).toBe("paused");
    expect(destination.requests).toHaveLength(0);
    expect(await activateRoutingDispatch(env)).toBe("active");
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
  });
  it("makes the first scheduled pass after a drain full", async () => {
    await env.MAIL_CATALOG.prepare("DELETE FROM catalog_scans").run();
    await configure(artifact());
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    const scheduled = () => repairRoutingDispatch(env, run, undefined, true);
    expect((await scheduled()).processed).toBe(0);
    await drainRoutingDispatch(env.MAIL_CATALOG);
    await source();
    expect((await scheduled()).status).toBe("paused");
    expect(await activateRoutingDispatch(env)).toBe("active");
    expect((await scheduled()).processed).toBe(1);
    expect(destination.requests).toHaveLength(1);
    // A pause between two Cron runs that only the Workflow hook saw.
    await drainRoutingDispatch(env.MAIL_CATALOG);
    const missed = await source(2);
    expect((await dispatchRoutingSource(env, missed.rawKey, run)).status).toBe("paused");
    expect(await activateRoutingDispatch(env)).toBe("active");
    expect((await scheduled()).processed).toBe(1);
    expect(destination.requests).toHaveLength(2);
  });
  it("only one concurrent administrative receipt can resolve an uncertain operation", async () => {
    await configure(artifact());
    await source();
    const destination = service("uncertain");
    await repairRoutingDispatch(env, runtime({ "active-a": destination.binding }));
    const row = (await rows())[0]!;
    const identity = {
      schemaVersion: 1 as const,
      operationId: row.operation_id,
      requestSha256: row.request_sha256,
    };
    const results = await Promise.allSettled([
      recordRoutingDispatchReceipt(env.MAIL_CATALOG, { ...identity, result: "handled" }),
      recordRoutingDispatchReceipt(env.MAIL_CATALOG, { ...identity, result: "rejected" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(["handled", "rejected"]).toContain((await rows())[0]?.state);
  });
  it("records a re-extracted invalid source against its new extraction and backs off", async () => {
    await configure(artifact());
    const { rawKey } = await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET metadata_json='{',updated_at=2 WHERE raw_key=?",
    )
      .bind(rawKey)
      .run();
    const job = async () =>
      env.MAIL_CATALOG.prepare(
        "SELECT source_sha256,extraction_updated_at,revision,state,failure_code,outcome,updated_at FROM routing_dispatch_jobs",
      ).first();
    await repairRoutingDispatch(env, run);
    // The job that notified loses its outcome too: nothing is decided for the new bytes.
    const held = {
      source_sha256: rawSha,
      extraction_updated_at: 2,
      revision: 1,
      state: "held",
      failure_code: "invalid_source",
      outcome: "unknown",
      updated_at: clock,
    };
    expect(await job()).toEqual(held);
    clock += 1000;
    await repairRoutingDispatch(env, run);
    expect(await job()).toEqual(held);
    expect(destination.requests).toHaveLength(1);
  });
  it("bounds work and lets malformed metadata yield to later sources", async () => {
    await configure(artifact());
    await source(1, { invalidMetadata: true });
    await source(2, { invalidMetadata: true });
    await source(3, { invalidMetadata: true });
    await source(4);
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
  });
  it("unresolved classification can only choose generic classifications and is gated again before action", async () => {
    const config = artifact();
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [],
      fallback: "unresolved",
    });
    await configure(config);
    await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    let gates = 0;
    run.resolveFallback = async () => ({
      outcome: "notify",
      category: "security",
      urgent: true,
      evidenceCode: "synthetic_classified",
    });
    run.gateNotification = async () => {
      gates++;
      return { outcome: "allow", evidenceCode: "synthetic_allowed" };
    };
    await repairRoutingDispatch(env, run);
    expect(destination.requests[0]).toMatchObject({
      classification: { outcome: "review", category: "security", urgent: true },
    });
    expect(gates).toBe(2);
  });
  it("holds ordinary notifications when no trusted gate has been provided", async () => {
    await configure(artifact());
    await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    delete run.gateNotification;
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
  });
  it("rebuilds a never-attempted notification after its classification changes", async () => {
    const config = artifact();
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [],
      fallback: "unresolved",
    });
    await configure(config);
    await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    let category = "billing";
    run.resolveFallback = async () => ({
      outcome: "notify",
      category,
      urgent: false,
      evidenceCode: "synthetic_classified",
    });
    let gate: "hold" | "allow" = "hold";
    run.gateNotification = async () => ({ outcome: gate, evidenceCode: "synthetic_gate" });
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([["ready", 0]]);
    // A later policy revision reclassifies the unsent mail before the gate allows it.
    category = "finance";
    gate = "allow";
    await advance();
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    expect(destination.requests[0]?.classification).toMatchObject({ category: "finance" });
    expect((await rows())[0]?.state).toBe("handled");
  });
  it("claims only the exact payload it read when another worker rebuilds the row", async () => {
    const config = artifact();
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [],
      fallback: "unresolved",
    });
    await configure(config);
    await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    run.resolveFallback = async () => ({
      outcome: "notify",
      category: "billing",
      urgent: false,
      evidenceCode: "synthetic_classified",
    });
    let rebuilt = false;
    run.gateNotification = async () => {
      if (!rebuilt) {
        // A worker whose source lease expired classifies differently and rebuilds
        // the never-attempted row between this worker's read and its claim.
        rebuilt = true;
        const [row] = await rows();
        const body = JSON.parse(row!.payload_json) as { classification: { category: string } };
        body.classification.category = "finance";
        const json = canonicalOfferJson(body);
        await env.MAIL_CATALOG.prepare(
          "UPDATE routing_dispatch_outbox SET payload_json=?,request_sha256=? WHERE operation_id=?",
        )
          .bind(json, await dispatchDigest(json), row!.operation_id)
          .run();
      }
      return { outcome: "allow", evidenceCode: "synthetic_gate" };
    };
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([["ready", 0]]);
    await advance();
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    expect(destination.requests[0]?.classification).toMatchObject({ category: "billing" });
    const [row] = await rows();
    expect(row?.state).toBe("handled");
    expect(row?.request_sha256).toBe(destination.requests[0]?.requestSha256);
  });
  it("holds a notification whose insert lost to another worker's differently classified row", async () => {
    const config = artifact();
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [],
      fallback: "unresolved",
    });
    await configure(config);
    await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    let category = "billing";
    run.resolveFallback = async () => ({
      outcome: "notify",
      category,
      urgent: false,
      evidenceCode: "synthetic_classified",
    });
    let gate: "hold" | "allow" = "hold";
    run.gateNotification = async () => ({ outcome: gate, evidenceCode: "synthetic_gate" });
    // Record the row a worker with the older "billing" classification writes.
    await repairRoutingDispatch(env, run);
    const [stale] = await env.MAIL_CATALOG.prepare("SELECT * FROM routing_dispatch_outbox")
      .all<Record<string, unknown>>()
      .then((result) => result.results);
    await env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_outbox").run();
    // This worker classifies as "finance". Between its read (no row) and its insert,
    // a worker whose source lease expired inserts the stale "billing" row.
    category = "finance";
    gate = "allow";
    const race = raceOnce("INSERT OR IGNORE INTO routing_dispatch_outbox", () => insertRow(stale!));
    await advance();
    await repairRoutingDispatch(
      { MAIL_ARCHIVE: env.MAIL_ARCHIVE, MAIL_CATALOG: race.catalog },
      run,
    );
    expect(race.raced()).toBe(true);
    expect(destination.requests).toHaveLength(0);
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([["ready", 0]]);
    // The next pass rebuilds the never-attempted row from the current decision.
    await advance();
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    expect(destination.requests[0]?.classification).toMatchObject({ category: "finance" });
    expect((await rows())[0]?.state).toBe("handled");
  });
  it("holds a row another worker reinserted after this worker deleted it for a rebuild", async () => {
    const config = artifact();
    await configure(config);
    await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    let gate: "hold" | "allow" = "hold";
    run.gateNotification = async () => ({ outcome: gate, evidenceCode: "synthetic_gate" });
    await repairRoutingDispatch(env, run);
    const [stale] = await env.MAIL_CATALOG.prepare("SELECT * FROM routing_dispatch_outbox")
      .all<Record<string, unknown>>()
      .then((result) => result.results);
    expect(stale?.["revision"]).toBe(1);
    // Revision 2 makes the never-attempted row rebuild. Right after this worker deletes
    // it, a worker still on revision 1 whose source lease expired inserts it again.
    config.revision = 2;
    await configure(config);
    gate = "allow";
    const race = raceOnce(
      "DELETE FROM routing_dispatch_outbox WHERE operation_id=? AND attempts=0",
      () => insertRow(stale!),
      true,
    );
    await advance();
    await repairRoutingDispatch(
      { MAIL_ARCHIVE: env.MAIL_ARCHIVE, MAIL_CATALOG: race.catalog },
      run,
    );
    expect(race.raced()).toBe(true);
    expect(destination.requests).toHaveLength(0);
    expect((await rows()).map((row) => [row.state, row.attempts, row.revision])).toEqual([
      ["ready", 0, 1],
    ]);
    // The next pass rebuilds the row under revision 2 and sends it.
    await advance();
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    expect((await rows()).map((row) => [row.state, row.revision])).toEqual([["handled", 2]]);
  });
  it("claims only the source identity it read when a rebuild keeps the same payload", async () => {
    await configure(artifact());
    await source();
    const destination = service("retryable_error");
    const run = runtime({ "active-a": destination.binding });
    let rebuilt = false;
    run.gateNotification = async () => {
      if (!rebuilt) {
        // A worker whose source lease expired read an older extraction of the same
        // raw message. Its rebuild yields identical payload bytes but records the
        // older extraction identity on the never-attempted row.
        rebuilt = true;
        await env.MAIL_CATALOG.prepare(
          "UPDATE routing_dispatch_outbox SET extraction_updated_at=0",
        ).run();
      }
      return { outcome: "allow", evidenceCode: "synthetic_gate" };
    };
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([["ready", 0]]);
    await advance();
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([["retry", 1]]);
    destination.setOffer("handled");
    await advance();
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(2);
    expect(destination.requests[1]?.requestSha256).toBe(destination.requests[0]?.requestSha256);
    expect((await rows())[0]?.state).toBe("handled");
  });
  it("retries an attempted notification unchanged when its classification changes", async () => {
    const config = artifact();
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [],
      fallback: "unresolved",
    });
    await configure(config);
    await source();
    const destination = service("retryable_error");
    const run = runtime({ "active-a": destination.binding });
    let category = "billing";
    run.resolveFallback = async () => ({
      outcome: "notify",
      category,
      urgent: false,
      evidenceCode: "synthetic_classified",
    });
    await repairRoutingDispatch(env, run);
    category = "finance";
    destination.setOffer("handled");
    await advance();
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(2);
    expect(destination.requests[1]?.requestSha256).toBe(destination.requests[0]?.requestSha256);
    expect(destination.requests[1]?.classification?.category).toBe("billing");
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([["handled", 2]]);
  });
  it("sends a real answer instead of a classifier failure that was never sent", async () => {
    const config = artifact();
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [],
      fallback: "unresolved",
    });
    await configure(config);
    const item = await source();
    const sent: string[] = [];
    const run = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(await request.text());
      return new Response(null, { status: 202 });
    });
    let evidenceCode = "classification_failed";
    run.resolveFallback = async () => ({
      outcome: "notify",
      category: null,
      urgent: false,
      evidenceCode,
    });
    run.gateNotification = async () => ({ outcome: "hold", evidenceCode: "synthetic_hold" });
    await repairRoutingDispatch(env, run);
    expect((await rows())[0]).toMatchObject({ state: "ready", attempts: 0 });
    evidenceCode = "model_action_required";
    run.gateNotification = async () => ({ outcome: "allow", evidenceCode: "synthetic_allowed" });
    await repairRoutingDispatch(env, run, item.rawKey);
    expect(sent.map((body) => JSON.parse(body).classification.evidenceCode)).toEqual([
      "model_action_required",
    ]);
  });
  const ignoreAll = JSON.stringify({
    schemaVersion: 1,
    adoptions: [],
    rules: [{ id: "synthetic-noise", priority: 1, match: 'channel != ""', outcome: "ignore" }],
    fallback: "unresolved",
  });
  it("does not take an attempted notification to a new destination that would not notify it", async () => {
    const config = artifact();
    await configure(config);
    await source();
    const first = service("retryable_error"),
      second = service();
    const run = runtime({ "active-a": first.binding, "active-b": second.binding });
    await repairRoutingDispatch(env, run);
    expect(first.requests).toHaveLength(1);
    config.destination = { ...config.destination, id: "active-b", adapter: rpcAdapter("active-b") };
    config.routing.configJson = ignoreAll;
    config.revision = 2;
    config.generation = 2;
    await configure(config);
    await advance();
    await repairRoutingDispatch(env, run);
    await advance();
    await repairRoutingDispatch(env, run);
    expect(first.requests).toHaveLength(1);
    expect(second.requests).toHaveLength(0);
    expect((await rows())[0]!.state).toBe("revoked");
  });
  it("ends an attempted notification for good at a cutoff that is moved past its mail", async () => {
    const config = artifact();
    const before = config.notifyReceivedAfter;
    await configure(config);
    const item = await source();
    const destination = service("retryable_error");
    const run = runtime({ "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    config.notifyReceivedAfter = "2026-11-13T00:00:00.000Z";
    config.revision = 2;
    await configure(config);
    await advance();
    await repairRoutingDispatch(env, run);
    expect((await rows())[0]).toMatchObject({
      state: "revoked",
      failure_code: "received_before_cutoff",
    });
    const outcome = () =>
      env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(item.rawKey)
        .first();
    expect(await outcome()).toEqual({ state: "ignored", failure_code: "received_before_cutoff" });
    config.notifyReceivedAfter = before;
    config.routing.configJson = ignoreAll;
    config.revision = 3;
    await configure(config);
    await advance();
    await repairRoutingDispatch(env, run, item.rawKey);
    expect(destination.requests).toHaveLength(1);
    expect(await outcome()).toEqual({ state: "ignored", failure_code: "static_rule" });
  });
  it("does not revive an attempted notification that the policy gate ended", async () => {
    const config = artifact();
    await configure(config);
    const item = await source();
    const destination = service("retryable_error");
    const run = runtime({ "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    run.gateNotification = async () => ({ outcome: "ignore", evidenceCode: "acknowledged_case" });
    await advance();
    await repairRoutingDispatch(env, run);
    expect((await rows())[0]).toMatchObject({
      state: "revoked",
      failure_code: "acknowledged_case",
    });
    run.gateNotification = async () => ({ outcome: "allow", evidenceCode: "synthetic_allowed" });
    config.routing.configJson = ignoreAll;
    config.revision = 2;
    await configure(config);
    await advance();
    await repairRoutingDispatch(env, run, item.rawKey);
    expect(destination.requests).toHaveLength(1);
  });
  it.each([
    { category: "https://attacker.example.com/webhook" },
    { category: null, target: "desk" },
  ])("holds classifier output that attempts destination selection %#", async (extra) => {
    const config = artifact();
    config.routing.configJson = JSON.stringify({
      schemaVersion: 1,
      adoptions: [],
      rules: [],
      fallback: "unresolved",
    });
    await configure(config);
    await source();
    const destination = service();
    const run = runtime({ "active-a": destination.binding });
    run.resolveFallback = async () => ({
      outcome: "notify",
      urgent: false,
      evidenceCode: "synthetic_classified",
      ...extra,
    });
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
  });
  it("rejects an owner manifest asking for a field outside fumi's fixed list", async () => {
    const config = await withOwner(artifact(), ["subject", "body" as OfferField]);
    await expect(configure(config)).rejects.toThrow();
  });
});

describe("authenticated fixed adapter protocol in workerd", () => {
  it("bounds immediately resolved empty chunks even when their microtasks starve the timer", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array());
      },
      cancel,
    });
    await expect(readDispatchBytes(body, 0, 1000)).rejects.toThrow("Bounded stream stalled");
    expect(cancel).toHaveBeenCalledTimes(1);
  });
  const identity = { operationId: "a".repeat(64), requestSha256: "b".repeat(64) };
  it.each(["malformed", "wrong_identity", "status_not_found"])(
    "holds %s RPC responses without fallback",
    async (kind) => {
      const response =
        kind === "malformed"
          ? { invalid: true }
          : {
              schemaVersion: 1,
              ...identity,
              ...(kind === "wrong_identity" ? { operationId: "c".repeat(64) } : {}),
              result: kind === "status_not_found" ? "not_found" : "handled",
            };
      const receipt = await exchangeOffer(
        { kind: "rpc", serviceRef: "owner", timeoutMs: 100 },
        {
          auth: {},
          rpcServices: {
            owner: {
              offer: async () => response,
              receipt: async () => response,
            },
          },
        },
        identity.operationId,
        identity.requestSha256,
        "{}",
        false,
      );
      expect(receipt.result).toBe("uncertain");
    },
  );
  it("bounds a stalled RPC call and leaves the outcome uncertain", async () => {
    const stalled: RoutingOfferService = {
      offer: () => new Promise(() => undefined),
      receipt: () => new Promise(() => undefined),
    };
    const receipt = await exchangeOffer(
      { kind: "rpc", serviceRef: "owner", timeoutMs: 5 },
      { auth: {}, rpcServices: { owner: stalled } },
      identity.operationId,
      identity.requestSha256,
      "{}",
      false,
    );
    expect(receipt.result).toBe("uncertain");
  });

  describe("a token that cannot be issued", () => {
    const text = "Internal error (reference: synthetic)";
    const refused = (message: string) => () => Promise.reject(new Error(message));
    it.each([
      ["internal_error", refused(text)],
      ["authorization_error", refused("authorization_error: synthetic detail")],
      ["unknown", refused("synthetic detail")],
      ["deadline", () => new Promise<string>(() => undefined)],
    ])("sends nothing and logs only the cause %s", async (cause, token) => {
      const owner = { ...service().binding, token };
      const offer = vi.spyOn(owner, "offer");
      const lookup = vi.spyOn(owner, "receipt");
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const exchange = (statusOnly: boolean) =>
          exchangeOffer(
            { kind: "rpc", serviceRef: "owner", timeoutMs: 5 },
            { auth: {}, rpcServices: { owner } },
            identity.operationId,
            identity.requestSha256,
            "{}",
            statusOnly,
          );
        expect(await exchange(false)).toEqual({
          schemaVersion: 1,
          ...identity,
          result: "retryable_error",
        });
        expect(await exchange(true)).toEqual({
          schemaVersion: 1,
          ...identity,
          result: "uncertain",
        });
        expect(offer).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
        const line = JSON.stringify({
          event: "offer_token",
          status: "unavailable",
          serviceRef: "owner",
          cause,
        });
        expect(log.mock.calls).toEqual([[line], [line]]);
      } finally {
        log.mockRestore();
      }
    });
    it("retries the owner's offer without letting the mail past it", async () => {
      await configure(await withOwner(artifact()));
      await source(1, atClock());
      const owner = service();
      const destination = service();
      let available = false;
      const token = async () => {
        if (!available) throw new Error(text);
        return "synthetic-token";
      };
      const run = runtime({
        owner: { ...owner.binding, token },
        "active-a": destination.binding,
      });
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await repairRoutingDispatch(env, run);
      } finally {
        log.mockRestore();
      }
      expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([["retry", 1]]);
      available = true;
      await advance();
      await repairRoutingDispatch(env, run);
      expect(owner.requests).toHaveLength(1);
      expect(destination.requests).toHaveLength(0);
      expect((await rows()).map((row) => row.state)).toEqual(["handled"]);
    });
  });

  describe("failed MIME processing (ADR 0007)", () => {
    function failureSetup(status = 200) {
      const sent: { id: string | null; body: string }[] = [];
      let reply = status;
      const gate = vi.fn(async () => ({ outcome: "ignore" as const, evidenceCode: "synthetic" }));
      const classify = vi.fn();
      const run: RoutingDispatchRuntime = {
        ...webhookRuntime({ synthetic: signingSecret }, async (request) => {
          sent.push({ id: request.headers.get("webhook-id"), body: await request.clone().text() });
          return new Response(null, { status: reply });
        }),
        gateNotification: gate,
        resolveFallback: classify,
      };
      return {
        sent,
        gate,
        classify,
        run,
        reply: (value: number) => {
          reply = value;
        },
      };
    }
    async function failureConfig() {
      // The owner and an ignore-everything rule both match this mail once it is extracted.
      const config = await withOwner(artifact());
      const rules = JSON.parse(config.routing.configJson) as { rules: unknown[] };
      rules.rules = [{ id: "synthetic-ignore", priority: 1, match: "true", outcome: "ignore" }];
      config.routing.configJson = JSON.stringify(rules);
      config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
      config.destination.offerFields = [];
      await configure(config);
      return config;
    }
    async function jobRow(rawKey: string) {
      return env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code,outcome FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(rawKey)
        .first();
    }

    it.each(["blocked", "absent"] as const)(
      "always notifies a failure once, with the extraction %s, without rules, owners, classifier or gate",
      async (extraction) => {
        await failureConfig();
        const item = await source();
        await processing(item.rawKey, "failed", extraction);
        const owner = service("handled");
        const setup = failureSetup();
        const run = {
          ...setup.run,
          transport: { ...setup.run.transport!, rpcServices: { owner: owner.binding } },
        };
        await dispatchRoutingSource(env, item.rawKey, run);
        expect(setup.sent).toHaveLength(1);
        const operationId = await routingOperationId(item.rawKey, "action");
        expect(setup.sent[0]!.id).toBe(operationId);
        expect(JSON.parse(setup.sent[0]!.body)).toMatchObject({
          kind: "notification",
          messageId: "mail_synthetic-0001",
          classification: {
            outcome: "review",
            category: null,
            urgent: false,
            evidenceCode: "extraction_failed",
          },
          input: {},
        });
        expect(owner.requests).toHaveLength(0);
        expect(setup.gate).not.toHaveBeenCalled();
        expect(setup.classify).not.toHaveBeenCalled();
        expect(await jobRow(item.rawKey)).toEqual({
          state: "complete",
          failure_code: null,
          outcome: "notify",
        });
        // A later scheduled pass and a completed retry of the extraction send nothing more.
        await repairRoutingDispatch(env, run, undefined, true);
        clock += 1000;
        await processing(item.rawKey, "complete", "complete", clock);
        await repairRoutingDispatch(env, run);
        await dispatchRoutingSource(env, item.rawKey, run);
        expect(setup.sent).toHaveLength(1);
        expect(owner.requests).toHaveLength(0);
        // The notification already sent keeps the job's outcome.
        expect(await jobRow(item.rawKey)).toEqual({
          state: "complete",
          failure_code: "prior_routing_outcome",
          outcome: "notify",
        });
      },
    );
    it("never notifies while MIME processing is still running", async () => {
      await failureConfig();
      const item = await source();
      await processing(item.rawKey, "running");
      const setup = failureSetup();
      await dispatchRoutingSource(env, item.rawKey, setup.run);
      await repairRoutingDispatch(env, setup.run, undefined, true);
      await repairRoutingDispatch(env, setup.run);
      expect(setup.sent).toHaveLength(0);
      expect(await jobRow(item.rawKey)).toBeNull();
    });
    it("finds a failure on every scheduled pass, not only on a full pass", async () => {
      await failureConfig();
      const item = await source();
      const setup = failureSetup();
      await processing(item.rawKey, "running");
      // A full pass finds nothing new and closes the scan for an hour.
      await repairRoutingDispatch(env, setup.run, undefined, true);
      await processing(item.rawKey, "failed");
      clock += 300_000;
      await repairRoutingDispatch(env, setup.run, undefined, true);
      expect(setup.sent).toHaveLength(1);
    });
    it("keeps retrying an attempted failure notification after the extraction completes", async () => {
      await failureConfig();
      const item = await source();
      await processing(item.rawKey, "failed");
      const owner = service("handled");
      const setup = failureSetup(503);
      const run = {
        ...setup.run,
        transport: { ...setup.run.transport!, rpcServices: { owner: owner.binding } },
      };
      await repairRoutingDispatch(env, run, undefined, true);
      expect(setup.sent).toHaveLength(1);
      expect((await rows())[0]).toMatchObject({ state: "retry", attempts: 1 });
      clock += 1000;
      await processing(item.rawKey, "complete", "complete", clock);
      setup.reply(200);
      clock += 3_600_000;
      await repairRoutingDispatch(env, run);
      // The same webhook-id and body: the receiver deduplicates it as one notification.
      expect(setup.sent).toHaveLength(2);
      expect(setup.sent[1]).toEqual(setup.sent[0]);
      expect((await rows())[0]).toMatchObject({ state: "accepted", attempts: 2 });
      expect(owner.requests).toHaveLength(0);
      expect(await jobRow(item.rawKey)).toEqual({
        state: "complete",
        failure_code: null,
        outcome: "notify",
      });
    });
    it("routes a completed retry normally when the failure notification was never sent", async () => {
      const config = await failureConfig();
      config.destination = null as never;
      await configure(config);
      const item = await source();
      await processing(item.rawKey, "failed");
      const owner = service("handled");
      const setup = failureSetup();
      const run = {
        ...setup.run,
        transport: { ...setup.run.transport!, rpcServices: { owner: owner.binding } },
      };
      await repairRoutingDispatch(env, run, undefined, true);
      expect(await jobRow(item.rawKey)).toEqual({
        state: "held",
        failure_code: "notification_not_configured",
        outcome: "unknown",
      });
      expect(owner.requests).toHaveLength(0);
      clock += 1000;
      await processing(item.rawKey, "complete", "complete", clock);
      await dispatchRoutingSource(env, item.rawKey, run);
      // The extracted mail now follows its rules: the owner claims it.
      expect(owner.requests).toHaveLength(1);
      // An owner's handling is no routing outcome (ADR 0017 sets `done` for it instead).
      expect(await jobRow(item.rawKey)).toEqual({
        state: "complete",
        failure_code: null,
        outcome: null,
      });
    });
    it("follows the received-after cutoff", async () => {
      const config = await failureConfig();
      config.notifyReceivedAfter = "2026-11-20T00:00:00.000Z";
      await configure(config);
      const item = await source();
      await processing(item.rawKey, "failed");
      const setup = failureSetup();
      await dispatchRoutingSource(env, item.rawKey, setup.run);
      expect(setup.sent).toHaveLength(0);
      expect(await jobRow(item.rawKey)).toEqual({
        state: "ignored",
        failure_code: "received_before_cutoff",
        outcome: "leave",
      });
    });
    it("does not send a failure notification once a retry has completed the extraction", async () => {
      await failureConfig();
      const item = await source();
      await processing(item.rawKey, "failed");
      const setup = failureSetup();
      // The retry completes between the routing read and the send claim.
      const race = raceOnce("UPDATE routing_dispatch_outbox SET state='sending'", () =>
        processing(item.rawKey, "complete", "complete", clock + 1),
      );
      await dispatchRoutingSource({ ...env, MAIL_CATALOG: race.catalog }, item.rawKey, setup.run);
      expect(race.raced()).toBe(true);
      expect(setup.sent).toHaveLength(0);
    });
    it("sends a failure without input to a destination that grants content fields", async () => {
      const config = artifact();
      config.destination.offerFields = ["subject", "text"];
      await configure(config);
      const item = await source();
      await processing(item.rawKey, "failed");
      const destination = service();
      await dispatchRoutingSource(env, item.rawKey, runtime({ "active-a": destination.binding }));
      expect(destination.requests).toHaveLength(1);
      expect(destination.requests[0]).toMatchObject({
        input: {},
        classification: { evidenceCode: "extraction_failed" },
      });
    });
    it("keeps held failures from taking every slot of a full pass", async () => {
      const config: Artifact = artifact();
      config.destination = null;
      await configure(config);
      for (const index of [1, 2, 3, 4]) {
        // oxlint-disable-next-line no-await-in-loop -- Sequential synthetic setup.
        const item = await source(index);
        // oxlint-disable-next-line no-await-in-loop -- Sequential synthetic setup.
        await processing(item.rawKey, "failed");
      }
      const run = runtime({});
      // The first passes give each failure its held job.
      await repairRoutingDispatch(env, run, undefined, true);
      clock += 300_000;
      await repairRoutingDispatch(env, run, undefined, true);
      const late = await source(5);
      clock += FULL_SCAN_INTERVAL;
      await repairRoutingDispatch(env, run, undefined, true);
      expect(
        await env.MAIL_CATALOG.prepare(
          "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
        )
          .bind(late.rawKey)
          .first(),
      ).toEqual({ state: "held", failure_code: "notification_not_configured" });
    });
  });

  describe("recipient lists the router once rejected", () => {
    it("routes more than 32 recipients and a group instead of holding them", async () => {
      const config = artifact();
      config.destination.offerFields = ["to"];
      await configure(config);
      const many = await source(1);
      const recipients = Array.from({ length: 300 }, (_, index) => ({
        address: `recipient-${index}@example.invalid`,
      }));
      await env.MAIL_CATALOG.prepare("UPDATE mail_extractions SET metadata_json=? WHERE raw_key=?")
        .bind(JSON.stringify({ subject: "合成", from: null, to: recipients }), many.rawKey)
        .run();
      // postal-mime keeps `To: undisclosed-recipients:;` as a group without an address.
      const group = await source(2);
      await env.MAIL_CATALOG.prepare("UPDATE mail_extractions SET metadata_json=? WHERE raw_key=?")
        .bind(
          JSON.stringify({
            subject: "合成",
            from: { name: "", group: [] },
            to: [
              { name: "undisclosed-recipients", group: [] },
              { name: "list", group: [{ address: "member@example.invalid" }] },
            ],
          }),
          group.rawKey,
        )
        .run();
      const destination = service();
      const run = runtime({ "active-a": destination.binding });
      await repairRoutingDispatch(env, run);
      expect(destination.requests).toHaveLength(2);
      const byId = new Map(destination.requests.map((request) => [request.operationId, request]));
      const to = (
        byId.get(await routingOperationId(many.rawKey, "action"))!.input as { to: string }
      ).to;
      expect(new TextEncoder().encode(to).byteLength).toBeLessThanOrEqual(4096);
      expect(to.startsWith("recipient-0@example.invalid,recipient-1@example.invalid,")).toBe(true);
      expect(byId.get(await routingOperationId(group.rawKey, "action"))!.input).toEqual({
        to: "member@example.invalid",
      });
    });
  });
});

describe("exclusive owner offers at ingress (ADR 0012)", () => {
  const ingressText = "合成の確認コード: 654321";
  const fields: OfferField[] = ["subject", "envelope", "text"];
  const metadata = {
    subject: "合成の確認",
    from: "header@example.invalid",
    to: "",
    hasAttachments: false,
  };
  /** A live catalogued source whose MIME extraction has not run yet; `extract` restores
   * the extraction row, as the Workflow writes it later. */
  async function unextracted(index = 1, options: Parameters<typeof source>[1] = {}) {
    const item = await source(index, options);
    const row = await env.MAIL_CATALOG.prepare("SELECT * FROM mail_extractions WHERE raw_key=?")
      .bind(item.rawKey)
      .first<Record<string, unknown>>();
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions WHERE raw_key=?")
      .bind(item.rawKey)
      .run();
    const columns = Object.keys(row!);
    const extract = async () => {
      await env.MAIL_CATALOG.prepare(
        `INSERT INTO mail_extractions(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
      )
        .bind(...columns.map((column) => row![column] ?? null))
        .run();
    };
    return { ...item, extract };
  }
  async function offer(
    rawKey: string,
    run: RoutingDispatchRuntime,
    options: { text?: string | null; deadline?: number } = {},
  ) {
    const config = await loadDispatchConfiguration(env);
    return offerOwnerAtIngress(
      env,
      {
        config: config!,
        rawKey,
        rawSha256: rawSha,
        metadata,
        text: options.text === undefined ? ingressText : options.text,
        deadline: options.deadline ?? clock + 20_000,
      },
      run,
    );
  }
  async function jobRow(rawKey: string) {
    return env.MAIL_CATALOG.prepare(
      "SELECT state,failure_code,extraction_updated_at FROM routing_dispatch_jobs WHERE raw_key=?",
    )
      .bind(rawKey)
      .first();
  }

  it("offers the owner from in-memory text before extraction, and the Workflow hook never re-offers it", async () => {
    await configure(await withOwner(artifact(), fields));
    const item = await unextracted();
    const owner = service(),
      destination = service();
    const run = runtime({ owner: owner.binding, "active-a": destination.binding });
    expect(await offer(item.rawKey, run)).toEqual({
      status: "offered",
      result: "handled",
      sends: 1,
      firstSentAt: clock,
    });
    expect(owner.requests).toHaveLength(1);
    const request = owner.requests[0]!;
    expect(request.operationId).toBe(
      await routingOperationId(item.rawKey, "owner:synthetic-owner"),
    );
    expect(request.input).toEqual({
      subject: "合成の確認",
      envelope: {
        from: "smtp@example.invalid",
        to: "otp@example.invalid",
        receivedAt: "2026-11-12T00:00:00.000Z",
      },
      text: ingressText,
    });
    expect(request.source.rawSha256).toBe(rawSha);
    expect(request.attempt.expiresAt).toBeGreaterThan(Date.now());
    expect(await jobRow(item.rawKey)).toEqual({
      state: "complete",
      failure_code: null,
      extraction_updated_at: 0,
    });
    await item.extract();
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(owner.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(0);
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([["handled", 1]]);
    expect(await jobRow(item.rawKey)).toMatchObject({
      state: "complete",
      extraction_updated_at: 1,
    });
  });

  it("offers the next owner at ingress after a rejection, but not after an unknown result", async () => {
    await configure(withRankedOwners(artifact(), ["synthetic-first", "synthetic-second"], fields));
    const owner1 = service("rejected"),
      owner2 = service();
    const run = runtime({ "synthetic-first": owner1.binding, "synthetic-second": owner2.binding });
    const rejected = await unextracted(1, atClock());
    expect(await offer(rejected.rawKey, run)).toMatchObject({ result: "handled", sends: 2 });
    expect([owner1.requests.length, owner2.requests.length]).toEqual([1, 1]);
    owner1.setOffer("uncertain");
    const unknown = await unextracted(2, atClock());
    expect(await offer(unknown.rawKey, run)).toMatchObject({ result: "uncertain", sends: 1 });
    expect([owner1.requests.length, owner2.requests.length]).toEqual([2, 1]);
  });

  it("retries a retryable answer as soon as it is due until the deadline, then the Workflow resends the same frozen body", async () => {
    await configure(await withOwner(artifact(), fields));
    const item = await unextracted(1, atClock());
    const owner = service("retryable_error");
    const run = runtime({ owner: owner.binding });
    const waits = sleeping(run);
    const start = clock;
    // Offers at 0, 1 and 3 seconds; the next one is due at 7 seconds, after the deadline.
    expect(await offer(item.rawKey, run, { deadline: start + 5000 })).toEqual({
      status: "offered",
      result: "retry",
      sends: 3,
      firstSentAt: start,
    });
    expect(waits).toEqual([1000, 2000]);
    expect(owner.requests).toHaveLength(3);
    expect(await jobRow(item.rawKey)).toMatchObject({
      state: "waiting",
      failure_code: "owner_pending",
    });
    owner.setOffer("handled");
    await item.extract();
    clock += 4000;
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(owner.requests).toHaveLength(4);
    expect(new Set(owner.requests.map((request) => request.requestSha256)).size).toBe(1);
    // The extraction's text differs; the frozen ingress body is the one resent.
    expect(owner.requests[3]!.input).toMatchObject({ text: ingressText });
    expect((await rows())[0]).toMatchObject({ state: "handled", attempts: 4 });
    expect(await jobRow(item.rawKey)).toMatchObject({ state: "complete" });
  });

  it("leaves the rest of routing to the Workflow after a durable decline", async () => {
    await configure(await withOwner(artifact(), fields));
    const item = await unextracted();
    const owner = service("not_applicable"),
      destination = service();
    const run = runtime({ owner: owner.binding, "active-a": destination.binding });
    expect(await offer(item.rawKey, run)).toMatchObject({ result: "not_applicable" });
    expect(destination.requests).toHaveLength(0);
    expect(await jobRow(item.rawKey)).toMatchObject({
      state: "waiting",
      failure_code: "owner_declined",
    });
    await item.extract();
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(owner.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(1);
  });

  it("offers nothing without a granted field, a live catalog row or the same original bytes", async () => {
    await configure(await withOwner(artifact(), fields));
    const live = await unextracted(1);
    const historical = await unextracted(2, { historical: true });
    const owner = service();
    const run = runtime({ owner: owner.binding });
    expect(await offer(live.rawKey, run, { text: null })).toEqual({ status: "input_unavailable" });
    expect(await offer(historical.rawKey, run)).toEqual({ status: "not_live" });
    const config = await loadDispatchConfiguration(env);
    expect(
      await offerOwnerAtIngress(
        env,
        {
          config: config!,
          rawKey: live.rawKey,
          rawSha256: "b".repeat(64),
          metadata,
          text: ingressText,
          deadline: clock + 20_000,
        },
        run,
      ),
    ).toEqual({ status: "not_live" });
    expect(await offer(live.rawKey, run, {})).toMatchObject({ result: "handled" });
    expect(owner.requests).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
  });

  it("reaches the owner and records its answer in few round trips", async () => {
    await configure(await withOwner(artifact(), fields));
    const item = await unextracted();
    const counted = countTrips();
    let asked = 0;
    const owner = service();
    const answer = owner.binding.offer.bind(owner.binding);
    owner.binding.offer = (request) => {
      asked = counted.trips();
      return answer(request);
    };
    const config = await loadDispatchConfiguration(env);
    expect(
      await offerOwnerAtIngress(
        { ...env, MAIL_CATALOG: counted.catalog },
        {
          config: config!,
          rawKey: item.rawKey,
          rawSha256: rawSha,
          metadata,
          text: ingressText,
          deadline: clock + 20_000,
        },
        runtime({ owner: owner.binding }),
      ),
    ).toMatchObject({ status: "offered", result: "handled", sends: 1 });
    // The dispatch state takes two, beside the catalog commit at receipt. Then the source,
    // the lease, and the offer with its claim; after the answer, the receipt and the job.
    expect({ before: asked, after: counted.trips() - asked }).toEqual({ before: 5, after: 2 });
  });

  it.each([
    [
      "its rule set was replaced",
      async () => storeRuleSet({ ...(await withOwner(artifact(), fields)), revision: 2 }),
      "ingress_held",
    ],
    ["dispatch was paused", () => drainRoutingDispatch(env.MAIL_CATALOG), "ingress_held"],
    [
      "another pass took the lease",
      () =>
        env.MAIL_CATALOG.prepare("UPDATE routing_dispatch_jobs SET lease_token='another'").run(),
      // The job is the other pass's to write.
      null,
    ],
  ])("does not send an offer when %s just before its claim", async (_name, inject, failure) => {
    await configure(await withOwner(artifact(), fields));
    const item = await unextracted();
    const owner = service();
    const race = raceOnce("INSERT OR IGNORE INTO routing_dispatch_outbox", inject);
    const config = await loadDispatchConfiguration(env);
    expect(
      await offerOwnerAtIngress(
        { ...env, MAIL_CATALOG: race.catalog },
        {
          config: config!,
          rawKey: item.rawKey,
          rawSha256: rawSha,
          metadata,
          text: ingressText,
          deadline: clock + 20_000,
        },
        runtime({ owner: owner.binding }),
      ),
    ).toEqual({ status: "offered", result: "held", sends: 0, firstSentAt: 0 });
    expect(race.raced()).toBe(true);
    expect(owner.requests).toHaveLength(0);
    expect(await rows()).toMatchObject([{ state: "ready", attempts: 0 }]);
    expect(await jobRow(item.rawKey)).toMatchObject({ state: "waiting", failure_code: failure });
  });

  it("waits for the catalog commit before it reads the source", async () => {
    await configure(await withOwner(artifact(), fields));
    const item = await unextracted();
    const live = (value: number) =>
      env.MAIL_CATALOG.prepare("UPDATE archive_sources SET notify_events=? WHERE raw_key=?")
        .bind(value, item.rawKey)
        .run();
    await live(0);
    const owner = service();
    const config = await loadDispatchConfiguration(env);
    const committed = Promise.withResolvers<void>();
    const offered = offerOwnerAtIngress(
      env,
      {
        config: config!,
        rawKey: item.rawKey,
        rawSha256: rawSha,
        metadata,
        text: ingressText,
        deadline: clock + 20_000,
        catalogued: committed.promise,
      },
      runtime({ owner: owner.binding }),
    );
    // Dispatch is observed meanwhile, and that is all.
    await vi.waitFor(async () =>
      expect(
        await env.MAIL_CATALOG.prepare("SELECT 1 FROM routing_dispatch_control").first(),
      ).not.toBeNull(),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    await live(1);
    committed.resolve();
    expect(await offered).toMatchObject({ status: "offered", result: "handled" });
  });

  it("does not offer unmatched mail or offer while dispatch is paused", async () => {
    await configure(await withOwner(artifact(), fields));
    const item = await unextracted();
    const owner = service();
    const run = runtime({ owner: owner.binding });
    const config = await loadDispatchConfiguration(env);
    expect(
      await offerOwnerAtIngress(
        env,
        {
          config: config!,
          rawKey: item.rawKey,
          rawSha256: rawSha,
          metadata: { ...metadata, subject: "unrelated" },
          text: ingressText,
          deadline: clock + 20_000,
        },
        run,
      ),
    ).toEqual({ status: "no_owner" });
    await activateRoutingDispatch(env, run);
    await drainRoutingDispatch(env.MAIL_CATALOG);
    expect(await offer(item.rawKey, run)).toEqual({ status: "inactive" });
    expect(owner.requests).toHaveLength(0);
  });

  it("walks exclusive owners in priority order at ingress, moving on only after a decline", async () => {
    const config = await withOwner(artifact(), fields);
    const routing = JSON.parse(config.routing.configJson) as {
      adoptions: Record<string, unknown>[];
    };
    const manifest = JSON.parse(config.routing.manifests[0]!.json) as Record<string, unknown>;
    const second = { ...manifest, pluginId: "second-owner" };
    const secondJson = JSON.stringify(second);
    routing.adoptions.push({ pluginId: "second-owner", ref: "second", priority: 2, enabled: true });
    config.routing.configJson = JSON.stringify(routing);
    config.routing.manifests.push({ json: secondJson });
    await configure(config);
    const item = await unextracted();
    const first = service("not_applicable"),
      next = service();
    const run = runtime({ owner: first.binding, second: next.binding });
    expect(await offer(item.rawKey, run)).toMatchObject({
      status: "offered",
      result: "handled",
      sends: 2,
    });
    expect(first.requests).toHaveLength(1);
    expect(next.requests).toHaveLength(1);
    expect(next.requests[0]!.pluginId).toBe("second-owner");
  });

  it("retries an owner from the Workflow hook within seconds instead of waiting for Cron", async () => {
    await configure(await withOwner(artifact(), fields));
    const item = await source(1, atClock());
    const owner = service("retryable_error");
    const run = runtime({ owner: owner.binding });
    const waits = sleeping(run);
    let calls = 0;
    const offerOnce = owner.binding.offer.bind(owner.binding);
    owner.binding.offer = async (request) => {
      if (++calls === 3) owner.setOffer("handled");
      return offerOnce(request);
    };
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(owner.requests).toHaveLength(3);
    expect(waits).toEqual([1000, 2000]);
    expect((await rows())[0]).toMatchObject({ state: "handled", attempts: 3 });
  });
  it("keeps the last attempt past the owner's window, so a busy owner ends in a decline and ordinary routing", async () => {
    await configure(await withOwner(artifact(), fields));
    const item = await unextracted(1, atClock());
    const owner = service("retryable_error"),
      destination = service();
    const run = runtime({ owner: owner.binding, "active-a": destination.binding });
    const waits = sleeping(run);
    // Offers at 0, 1, 3 and 7 seconds; the fifth is due a minute later, after the deadline.
    expect(await offer(item.rawKey, run)).toMatchObject({ result: "retry", sends: 4 });
    expect(waits).toEqual([1000, 2000, 4000]);
    await item.extract();
    // The hook does not wait a minute in place; the fifth offer comes from a later pass.
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(owner.requests).toHaveLength(4);
    owner.setOffer("not_applicable");
    clock += 60_000;
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(5);
    expect(new Set(owner.requests.map((request) => request.requestSha256)).size).toBe(1);
    expect(destination.requests).toHaveLength(1);
  });

  it("retries a sent ingress offer before notifying a MIME failure", async () => {
    const config = await withOwner(artifact(), fields);
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    const item = await unextracted(1, atClock());
    const owner = service("retryable_error");
    const sent: string[] = [];
    const run: RoutingDispatchRuntime = {
      ...webhookRuntime({ synthetic: signingSecret }, async (request) => {
        sent.push(await request.text());
        return new Response(null, { status: 200 });
      }),
    };
    run.transport = { ...run.transport!, rpcServices: { owner: owner.binding } };
    sleeping(run);
    expect(await offer(item.rawKey, run, { deadline: clock })).toMatchObject({
      result: "retry",
      sends: 1,
    });
    await processing(item.rawKey, "failed");
    owner.setOffer("handled");
    clock += 1000;
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(owner.requests).toHaveLength(2);
    expect(owner.requests[1]!.requestSha256).toBe(owner.requests[0]!.requestSha256);
    expect(sent).toHaveLength(0);
    expect(await jobRow(item.rawKey)).toMatchObject({ state: "complete" });
  });

  it("notifies a MIME failure after a sent ingress offer ends in a decline", async () => {
    const config = await withOwner(artifact(), fields);
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    const item = await unextracted(1, atClock());
    const owner = service("retryable_error");
    const sent: string[] = [];
    const run: RoutingDispatchRuntime = {
      ...webhookRuntime({ synthetic: signingSecret }, async (request) => {
        sent.push(await request.text());
        return new Response(null, { status: 200 });
      }),
    };
    run.transport = { ...run.transport!, rpcServices: { owner: owner.binding } };
    sleeping(run);
    await offer(item.rawKey, run, { deadline: clock });
    await processing(item.rawKey, "failed");
    owner.setOffer("not_applicable");
    clock += 1000;
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(owner.requests).toHaveLength(2);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toMatchObject({
      classification: { evidenceCode: "extraction_failed" },
    });
  });

  it("notifies a MIME failure as such, not as an owner failure, after a rejected ingress offer", async () => {
    const config = await withOwner(artifact(), fields);
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    const item = await unextracted(1, atClock());
    const owner = service("rejected");
    const sent: string[] = [];
    const run: RoutingDispatchRuntime = {
      ...webhookRuntime({ synthetic: signingSecret }, async (request) => {
        sent.push(await request.text());
        return new Response(null, { status: 200 });
      }),
    };
    run.transport = { ...run.transport!, rpcServices: { owner: owner.binding } };
    sleeping(run);
    await offer(item.rawKey, run);
    await processing(item.rawKey, "failed");
    clock += 1000;
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(owner.requests).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toMatchObject({
      classification: { category: null, evidenceCode: "extraction_failed" },
    });
  });

  it("retries a refused MIME failure notification while an ingress owner's answer is lost", async () => {
    const config = await withOwner(artifact(), fields);
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    await configure(config);
    const item = await unextracted(1, atClock());
    const owner = service("uncertain");
    const sent: string[] = [];
    const run: RoutingDispatchRuntime = {
      ...webhookRuntime({ synthetic: signingSecret }, async (request) => {
        sent.push(await request.text());
        return new Response(null, { status: sent.length === 1 ? 503 : 200 });
      }),
    };
    run.transport = { ...run.transport!, rpcServices: { owner: owner.binding } };
    sleeping(run);
    await offer(item.rawKey, run);
    await processing(item.rawKey, "failed");
    for (let pass = 0; pass < 12 && sent.length < 2; pass++) {
      clock += 300_000;
      // oxlint-disable-next-line no-await-in-loop -- Passes run one after another.
      await repairRoutingDispatch(env, run, undefined, true);
    }
    expect(owner.requests).toHaveLength(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(JSON.parse(sent[0]!)).toMatchObject({
      classification: { evidenceCode: "extraction_failed" },
    });
    expect(await jobRow(item.rawKey)).toMatchObject({ state: "complete" });
  });

  it("starts no offer after the deadline", async () => {
    await configure(await withOwner(artifact(), fields));
    const item = await unextracted();
    const owner = service();
    const run = runtime({ owner: owner.binding });
    expect(await offer(item.rawKey, run, { deadline: clock - 1 })).toEqual({ status: "late" });
    expect(owner.requests).toHaveLength(0);
  });

  it("lets the Workflow hook wait for an ingress round that holds the lease", async () => {
    await configure(await withOwner(artifact(), fields));
    const item = await source();
    await env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,
      revision,state,updated_at,lease_token,lease_until) VALUES(?,?,0,1,'waiting',0,'ingress',?)`)
      .bind(item.rawKey, rawSha, Date.now() + 45_000)
      .run();
    const owner = service();
    const run = runtime({ owner: owner.binding });
    run.sleep = async () => {
      await env.MAIL_CATALOG.prepare(
        "UPDATE routing_dispatch_jobs SET lease_token=NULL,lease_until=0 WHERE raw_key=?",
      )
        .bind(item.rawKey)
        .run();
    };
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(owner.requests).toHaveLength(1);
  });
});

describe("SMS offers and two exclusive owners (ADR 0014)", () => {
  interface OwnerSpec {
    id: string;
    priority: number;
    match: string;
    inputFields: string[];
    offerFields: OfferField[];
    enabled?: boolean;
  }
  /** Adopts each owner with its own manifest, behind a binding named after it. */
  async function withOwners<T extends Artifact>(config: T, owners: OwnerSpec[]) {
    const rules = JSON.parse(config.routing.configJson) as { adoptions: unknown[] };
    config.routing.manifests = [];
    rules.adoptions = [];
    for (const owner of owners) {
      const manifest = JSON.stringify({
        schemaVersion: 1,
        pluginId: owner.id,
        version: "1.0.0",
        protocol: "fumi-offer-v1",
        mode: "exclusive",
        inputFields: owner.inputFields,
        offerInputFields: owner.offerFields,
        capabilities: ["offer"],
        match: owner.match,
      });
      config.routing.manifests.push({ json: manifest });
      rules.adoptions.push({
        pluginId: owner.id,
        ref: owner.id,
        priority: owner.priority,
        enabled: owner.enabled ?? true,
      });
    }
    config.routing.configJson = JSON.stringify(rules);
    return config;
  }
  const otp: OwnerSpec = {
    id: "synthetic-otp",
    priority: 1,
    match: 'subject.contains("確認")',
    inputFields: ["subject"],
    offerFields: ["subject", "envelope", "text"],
  };
  const signIn: OwnerSpec = {
    id: "synthetic-sign-in",
    priority: 10,
    match: 'channel == "sms" || subject.contains("確認")',
    inputFields: ["subject", "channel"],
    offerFields: ["channel", "envelope"],
  };
  async function ownerRows() {
    return (
      await env.MAIL_CATALOG.prepare(
        "SELECT lane,state FROM routing_dispatch_outbox WHERE lane!='action' ORDER BY lane",
      ).all<{ lane: string; state: string }>()
    ).results;
  }

  it("offers one code to both owners in priority order and stops at the first handled", async () => {
    await configure(await withOwners(artifact(), [signIn, otp]));
    const item = await source();
    const first = service("not_applicable"),
      second = service("handled"),
      destination = service();
    const run = runtime({
      "synthetic-otp": first.binding,
      "synthetic-sign-in": second.binding,
      "active-a": destination.binding,
    });
    await dispatchRoutingSource(env, item.rawKey, run);
    expect(first.requests).toHaveLength(1);
    expect(second.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(0);
    expect(first.requests[0]!.input).toEqual({
      subject: "合成の確認",
      envelope: expect.any(Object),
      text: item.text,
    });
    expect(second.requests[0]!.input).toEqual({
      channel: "mail",
      envelope: expect.any(Object),
    });
    expect(await ownerRows()).toEqual([
      { lane: "owner:synthetic-otp", state: "not_applicable" },
      { lane: "owner:synthetic-sign-in", state: "handled" },
    ]);
    // Handled once: later passes offer nothing again.
    await advance();
    await repairRoutingDispatch(env, run);
    expect(first.requests).toHaveLength(1);
    expect(second.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(0);
  });
  it("routes a source neither owner claims to the ordinary destination", async () => {
    await configure(await withOwners(artifact(), [otp, signIn]));
    const item = await source();
    const first = service("not_applicable"),
      second = service("not_applicable"),
      destination = service("handled");
    await dispatchRoutingSource(
      env,
      item.rawKey,
      runtime({
        "synthetic-otp": first.binding,
        "synthetic-sign-in": second.binding,
        "active-a": destination.binding,
      }),
    );
    expect(first.requests).toHaveLength(1);
    expect(second.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(1);
  });
  it("sends a revoked owner nothing and writes it no row", async () => {
    await configure(await withOwners(artifact(), [otp, { ...signIn, enabled: false }]));
    const item = await source();
    const first = service("not_applicable"),
      second = service("handled"),
      destination = service("handled");
    await dispatchRoutingSource(
      env,
      item.rawKey,
      runtime({
        "synthetic-otp": first.binding,
        "synthetic-sign-in": second.binding,
        "active-a": destination.binding,
      }),
    );
    expect(second.requests).toHaveLength(0);
    expect(await ownerRows()).toEqual([{ lane: "owner:synthetic-otp", state: "not_applicable" }]);
    expect(destination.requests).toHaveLength(1);
  });
  it("offers an SMS at once only to the owner that reads channel, with its line as the envelope", async () => {
    // The mail owner's manifest would match every SMS if it were evaluated for one.
    await configure(
      await withOwners(artifact(), [
        { ...otp, match: "true" },
        { ...signIn, offerFields: ["channel", "envelope", "text", "from"] },
      ]),
    );
    await env.MAIL_CATALOG.prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
      .bind(new Date(clock - 60_000).toISOString())
      .run();
    const message = await sms("Synthetic code 000000");
    const first = service("handled"),
      second = service("handled"),
      destination = service("handled");
    const run = runtime({
      "synthetic-otp": first.binding,
      "synthetic-sign-in": second.binding,
      "active-a": destination.binding,
    });
    expect(await offerSmsOwners(env, message.rawKey, run)).toMatchObject({
      status: "offered",
      result: "handled",
      sends: 1,
    });
    expect(first.requests).toHaveLength(0);
    expect(second.requests).toHaveLength(1);
    expect(second.requests[0]!.input).toEqual({
      channel: "sms",
      envelope: {
        from: "+81000000009",
        to: "+817000000001",
        receivedAt: new Date(clock).toISOString(),
      },
      text: "Synthetic code 000000",
      from: "+81000000009",
    });
    // The owner's handled answer closes it at once: a completed SMS job is not routed
    // again (ADR 0017 item 7).
    expect(
      await env.MAIL_CATALOG.prepare("SELECT kind,state,actor FROM mail_states WHERE raw_key=?")
        .bind(message.rawKey)
        .first(),
    ).toEqual({ kind: "sms", state: "done", actor: "owner:synthetic-sign-in" });
    // The scheduled pass finds it handled and notifies nothing.
    await advance();
    await repairRoutingDispatch(env, run, undefined, true);
    expect(second.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(0);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT state FROM routing_dispatch_jobs WHERE raw_key=?")
        .bind(message.rawKey)
        .first(),
    ).toEqual({ state: "complete" });
  });
  it("leaves a declined SMS waiting and due for the scheduled pass's ordinary routing", async () => {
    const config = await withOwners(artifact(), [signIn]);
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    config.notifyReceivedAfter = new Date(clock - 60_000).toISOString();
    await configure(config);
    const message = await sms("Synthetic notice");
    const owner = service("not_applicable");
    const sent: globalThis.Request[] = [];
    const base = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(request);
      return new Response(null, { status: 202 });
    });
    const run: RoutingDispatchRuntime = {
      ...base,
      transport: { ...base.transport!, rpcServices: { "synthetic-sign-in": owner.binding } },
      resolveFallback: async () => ({
        outcome: "notify",
        category: null,
        urgent: false,
        evidenceCode: "synthetic_review",
      }),
    };
    expect(await offerSmsOwners(env, message.rawKey, run)).toMatchObject({
      status: "offered",
      result: "not_applicable",
    });
    expect(sent).toHaveLength(0);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(message.rawKey)
        .first(),
    ).toEqual({ state: "waiting", failure_code: "owner_declined" });
    await advance();
    await repairRoutingDispatch(env, run, undefined, true);
    expect(owner.requests).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });
  it("offers no owner an SMS whose line is unknown, and nothing when no owner reads channel", async () => {
    // Granted no envelope, so only the unknown line can keep the offer back.
    await configure(await withOwners(artifact(), [{ ...signIn, offerFields: ["channel"] }]));
    const message = await sms("Synthetic code 000000");
    await env.MAIL_CATALOG.prepare("UPDATE sms_messages SET line_number=NULL WHERE raw_key=?")
      .bind(message.rawKey)
      .run();
    const owner = service("handled");
    const run = runtime({ "synthetic-sign-in": owner.binding });
    expect(await offerSmsOwners(env, message.rawKey, run)).toEqual({ status: "no_owner" });
    await repairRoutingDispatch(env, run, undefined, true);
    expect(owner.requests).toHaveLength(0);
    await configure(await withOwners(artifact(), [{ ...otp, match: "true" }]));
    const other = await sms("Synthetic code 000001");
    expect(
      await offerSmsOwners(env, other.rawKey, runtime({ "synthetic-otp": owner.binding })),
    ).toEqual({ status: "no_owner" });
    expect(owner.requests).toHaveLength(0);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT 1 FROM routing_dispatch_jobs WHERE raw_key=?")
        .bind(other.rawKey)
        .first(),
    ).toBeNull();
  });
  it("offers an SMS to its owner from the scheduled pass when the ingest request did not", async () => {
    await configure(await withOwners(artifact(), [signIn]));
    await sms("Synthetic code 000000");
    const owner = service("handled"),
      destination = service("handled");
    await repairRoutingDispatch(
      env,
      runtime({ "synthetic-sign-in": owner.binding, "active-a": destination.binding }),
      undefined,
      true,
    );
    expect(owner.requests).toHaveLength(1);
    expect(owner.requests[0]!.input).toMatchObject({ channel: "sms" });
    expect(destination.requests).toHaveLength(0);
  });
  it("routes a rejected SMS through ordinary rules, logs the plugin error, and starts no round after the window", async () => {
    const config = await withOwners(artifact(), [signIn]);
    config.destination.adapter = webhookAdapter("https://notification.example.com/notify");
    config.destination.offerFields = [];
    config.notifyReceivedAfter = new Date(clock - 60_000).toISOString();
    await configure(config);
    const message = await sms("Synthetic code 000000");
    const owner = service("rejected");
    const sent: globalThis.Request[] = [];
    const base = webhookRuntime({ synthetic: signingSecret }, async (request) => {
      sent.push(request);
      return new Response(null, { status: 202 });
    });
    const run: RoutingDispatchRuntime = {
      ...base,
      transport: { ...base.transport!, rpcServices: { "synthetic-sign-in": owner.binding } },
      resolveFallback: vi.fn(),
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await offerSmsOwners(env, message.rawKey, run)).toMatchObject({
        status: "offered",
        result: "rejected",
      });
      expect(
        await env.MAIL_CATALOG.prepare(
          "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
        )
          .bind(message.rawKey)
          .first(),
      ).toEqual({ state: "waiting", failure_code: "owner_failed" });
      await advance();
      await repairRoutingDispatch(env, run, undefined, true);
      expect(owner.requests).toHaveLength(1);
      // Fallback is static `notify`, so ordinary routing notifies without invoking the classifier.
      expect(run.resolveFallback).not.toHaveBeenCalled();
      expect(sent).toHaveLength(1);
      const row = (await rows()).find((entry) => entry.lane === "action")!;
      expect(
        JSON.parse(await verifiedWebhook(sent[0]!, signingSecret, row.operation_id)),
      ).toMatchObject({
        messageId: message.id,
        classification: {
          outcome: "review",
          category: null,
          urgent: false,
          evidenceCode: "static_rule",
        },
        input: {},
      });
      const logged = errors.mock.calls.map(
        (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
      );
      expect(logged).toContainEqual(
        expect.objectContaining({
          event: "plugin_error",
          mode: "exclusive",
          pluginId: "synthetic-sign-in",
          failureCode: "adapter_rejected",
          state: "rejected",
        }),
      );
      expect(errors.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain("000000");
      const late = await sms("Synthetic code 000001", new Date(clock - 21_000).toISOString());
      expect(await offerSmsOwners(env, late.rawKey, run)).toEqual({ status: "late" });
      expect(owner.requests).toHaveLength(1);
    } finally {
      errors.mockRestore();
    }
  });
  it("sends nothing to an owner whose adoption is disabled", async () => {
    const config = await withOwners(artifact(), [otp, { ...signIn, enabled: false }]);
    await configure(config);
    const item = await source();
    const first = service("not_applicable"),
      second = service("handled"),
      destination = service("handled");
    await dispatchRoutingSource(
      env,
      item.rawKey,
      runtime({
        "synthetic-otp": first.binding,
        "synthetic-sign-in": second.binding,
        "active-a": destination.binding,
      }),
    );
    expect(second.requests).toHaveLength(0);
    expect(await ownerRows()).toEqual([{ lane: "owner:synthetic-otp", state: "not_applicable" }]);
    expect(destination.requests).toHaveLength(1);
  });
  it("refuses a configuration that offers an SMS-reading owner no channel", async () => {
    // Its own manifest reads `channel` but does not ask to be offered it.
    const config = await withOwners(artifact(), [{ ...signIn, offerFields: ["envelope"] }]);
    // Stored rows that the loader refuses.
    await storeUncheckedRuleSet(config as never);
    await sms("Synthetic code 000000");
    const owner = service("handled");
    expect(
      await repairRoutingDispatch(env, runtime({ "synthetic-sign-in": owner.binding })),
    ).toEqual({ status: "invalid_config", processed: 0 });
    expect(owner.requests).toHaveLength(0);
  });
});

describe("owner failures fall through to ordinary routing and log Workers errors (ADR 0014 amendment, #807)", () => {
  /** Runs `count` passes 100 seconds apart, as Cron would. */
  async function passes(run: RoutingDispatchRuntime, count: number) {
    for (let index = 0; index < count; index++) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential scheduled passes.
      await repairRoutingDispatch(env, run);
      clock += 100_000;
    }
  }
  function ordinaryNotification(request: PluginOfferRequest) {
    expect(request).toMatchObject({
      kind: "notification",
      classification: {
        outcome: "review",
        category: null,
        urgent: false,
        evidenceCode: "static_rule",
      },
    });
  }
  async function jobState(rawKey: string) {
    return env.MAIL_CATALOG.prepare(
      "SELECT state,failure_code FROM routing_dispatch_jobs WHERE raw_key=?",
    )
      .bind(rawKey)
      .first();
  }
  function watched(bindings: Record<string, RoutingOfferService>) {
    const run = runtime(bindings);
    run.resolveFallback = vi.fn();
    run.gateNotification = vi.fn(async () => ({
      outcome: "allow" as const,
      evidenceCode: "synthetic_allowed",
    }));
    return run;
  }

  it.each(["rejected", "retryable_error"] as const)(
    "falls through to ordinary routing and logs a structured error when the owner's lane ends %s",
    async (result) => {
      await configure(await withOwner(artifact()));
      await source(1, atClock());
      const owner = service(result),
        destination = service();
      const run = watched({ owner: owner.binding, "active-a": destination.binding });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await passes(run, 7);
        expect(owner.requests).toHaveLength(result === "rejected" ? 1 : 5);
        expect(destination.requests).toHaveLength(1);
        ordinaryNotification(destination.requests[0]!);
        expect(run.resolveFallback).not.toHaveBeenCalled();
        expect(run.gateNotification).toHaveBeenCalled();
        expect((await rows()).map((row) => [row.lane, row.state])).toEqual([
          ["action", "handled"],
          ["owner:synthetic-owner", result === "rejected" ? "rejected" : "dead"],
        ]);
        const logged = errors.mock.calls.map(
          (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
        );
        expect(logged).toContainEqual(
          expect.objectContaining({
            event: "plugin_error",
            mode: "exclusive",
            pluginId: "synthetic-owner",
            failureCode: result === "rejected" ? "adapter_rejected" : "retry_exhausted",
            state: result === "rejected" ? "rejected" : "dead",
          }),
        );
      } finally {
        errors.mockRestore();
      }
    },
  );
  it.each(["rejected", "retryable_error", "uncertain"] as const)(
    "routes a %s owner through CEL ignore rules and Claude classifier instead of forcing notification",
    async (result) => {
      const config = await withOwner(artifact());
      const parsed = JSON.parse(config.routing.configJson) as {
        adoptions: unknown[];
        rules: unknown[];
        fallback: string;
      };
      parsed.rules = [
        {
          id: "ignore-quiet",
          priority: 10,
          match: 'subject.contains("確認")',
          outcome: "ignore",
        },
      ];
      parsed.fallback = "unresolved";
      config.routing.configJson = JSON.stringify(parsed);
      await configure(config);
      const ignoredItem = await source(1, atClock());
      const owner = service(result),
        destination = service();
      const run = watched({ owner: owner.binding, "active-a": destination.binding });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await passes(run, result === "uncertain" ? 2 : 7);
        if (result === "uncertain") {
          clock += 15 * 60_000;
          await passes(run, 2);
        }
        expect(destination.requests).toHaveLength(0);
        expect(await jobState(ignoredItem.rawKey)).toEqual({
          state: "ignored",
          failure_code: "static_rule",
        });

        // Without an ignore rule, unresolved fallback invokes the classifier (`resolveFallback`).
        config.revision = 2;
        parsed.rules = [];
        config.routing.configJson = JSON.stringify(parsed);
        await configure(config);
        const classifiedItem = await source(2, atClock());
        run.resolveFallback = vi.fn(async () => ({
          outcome: "leave" as const,
          category: null,
          urgent: false,
          evidenceCode: "model_low_priority",
        }));
        await passes(run, result === "uncertain" ? 2 : 7);
        if (result === "uncertain") {
          clock += 15 * 60_000;
          await passes(run, 2);
        }
        expect(run.resolveFallback).toHaveBeenCalledTimes(1);
        expect(destination.requests).toHaveLength(0);
        expect(await jobState(classifiedItem.rawKey)).toEqual({
          state: "ignored",
          failure_code: "model_low_priority",
        });
        expect(errors).toHaveBeenCalled();
      } finally {
        errors.mockRestore();
      }
    },
  );
  it("continues to the next exclusive owner on rejected/dead, but skips it on timed-out uncertain", async () => {
    await configure(withRankedOwners(artifact(), ["synthetic-first", "synthetic-second"]));
    // Case 1: owner 1 returns `rejected` -> owner 2 is offered and handles it.
    await source(1, atClock());
    const owner1 = service("rejected"),
      owner2 = service("handled"),
      destination = service();
    const run = watched({
      "synthetic-first": owner1.binding,
      "synthetic-second": owner2.binding,
      "active-a": destination.binding,
    });
    await passes(run, 2);
    expect(owner1.requests).toHaveLength(1);
    expect(owner2.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(0);

    // Case 2: owner 1 exhausts `retryable_error` (`dead`) -> owner 2 is offered and handles it.
    await source(2, atClock());
    owner1.setOffer("retryable_error");
    await passes(run, 7);
    expect(owner1.requests).toHaveLength(6);
    expect(owner2.requests).toHaveLength(2);
    expect(destination.requests).toHaveLength(0);

    // Case 3: owner 1 times out (`uncertain`) past 15m -> owner 2 is SKIPPED (no double OTP
    // consumption), and ordinary routing runs.
    await source(3, atClock());
    owner1.setOffer("uncertain");
    await repairRoutingDispatch(env, run);
    clock += 15 * 60_000;
    await passes(run, 2);
    expect(owner1.requests).toHaveLength(7);
    expect(owner2.requests).toHaveLength(2);
    expect(destination.requests).toHaveLength(1);
    ordinaryNotification(destination.requests[0]!);
  });
  it("skips the next exclusive owner once an unknown result exhausts reconciliation", async () => {
    await configure(withRankedOwners(artifact(), ["synthetic-first", "synthetic-second"]));
    await source(1, atClock());
    const owner1 = service("uncertain"),
      owner2 = service(),
      destination = service();
    const run = watched({
      "synthetic-first": owner1.binding,
      "synthetic-second": owner2.binding,
      "active-a": destination.binding,
    });
    // Five status lookups, each at least a minute apart, still inside 15 minutes.
    await passes(run, 7);
    expect(owner1.lookups).toHaveLength(5);
    expect(owner2.requests).toHaveLength(0);
    expect(destination.requests).toHaveLength(1);
    ordinaryNotification(destination.requests[0]!);
  });
  it("releases a retry owner lane after 15 minutes even when the extraction was written again", async () => {
    await configure(await withOwner(artifact()));
    const item = await source(1, atClock());
    const owner = service("retryable_error"),
      destination = service();
    const run = watched({ owner: owner.binding, "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(1);
    await env.MAIL_CATALOG.prepare("UPDATE mail_extractions SET updated_at=2 WHERE raw_key=?")
      .bind(item.rawKey)
      .run();
    // The frozen offer no longer matches the extraction: it is held, not sent again.
    clock += 100_000;
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(0);
    clock += 15 * 60_000;
    await passes(run, 2);
    expect(owner.requests).toHaveLength(1);
    expect((await rows()).map((row) => [row.lane, row.state, row.failure_code])).toEqual([
      ["action", "handled", null],
      ["owner:synthetic-owner", "dead", "owner_settle_timeout"],
    ]);
    expect(destination.requests).toHaveLength(1);
    ordinaryNotification(destination.requests[0]!);
  });
  it("records an unreachable owner granted signIn as unavailable, not as a decline", async () => {
    await configure(await withOwner(artifact(), ["subject", "signIn"]));
    await source(1, atClock());
    const destination = service();
    const run = watched({ "active-a": destination.binding });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await repairRoutingDispatch(env, run);
      expect(await rows()).toHaveLength(0);
      clock += 15 * 60_000;
      await passes(run, 3);
      expect((await rows()).map((row) => [row.lane, row.state, row.failure_code])).toEqual([
        ["action", "handled", null],
        ["owner:synthetic-owner", "dead", "owner_unavailable_timeout"],
      ]);
      expect(destination.requests).toHaveLength(1);
      ordinaryNotification(destination.requests[0]!);
      const logged = errors.mock.calls
        .map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
        .filter((entry) => entry["event"] === "plugin_error");
      expect(logged).toEqual([
        expect.objectContaining({
          pluginId: "synthetic-owner",
          failureCode: "owner_unavailable_timeout",
        }),
      ]);
    } finally {
      errors.mockRestore();
    }
  });
  it("ends an owner lane whose offer would be over 32 KiB instead of holding the source", async () => {
    await configure(await withOwner(artifact(), ["subject", "text"]));
    // 6,000 bytes of text, within its 16 KiB, but six bytes each once escaped in JSON.
    await source(1, { ...atClock(), text: "\u0001".repeat(6000) });
    const owner = service(),
      destination = service();
    await passes(watched({ owner: owner.binding, "active-a": destination.binding }), 2);
    expect(owner.requests).toHaveLength(0);
    expect((await rows()).map((row) => [row.lane, row.state, row.failure_code])).toEqual([
      ["action", "handled", null],
      ["owner:synthetic-owner", "dead", "input_unavailable"],
    ]);
    expect(destination.requests).toHaveLength(1);
    ordinaryNotification(destination.requests[0]!);
  });
  it("does not notify when a timed-out owner turns out to have handled the source during the gate", async () => {
    await configure(await withOwner(artifact()));
    const item = await source(1, atClock());
    const owner = service("uncertain"),
      destination = service();
    const run = watched({ owner: owner.binding, "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    clock += 15 * 60_000;
    run.gateNotification = vi.fn(async () => {
      // A concurrent reconciliation records the owner's late answer.
      await env.MAIL_CATALOG.prepare(
        "UPDATE routing_dispatch_outbox SET state='handled',failure_code=NULL WHERE lane!='action'",
      ).run();
      return { outcome: "allow" as const, evidenceCode: "synthetic_allowed" };
    });
    await passes(run, 3);
    expect(run.gateNotification).toHaveBeenCalled();
    expect(destination.requests).toHaveLength(0);
    expect(await jobState(item.rawKey)).toMatchObject({ state: "complete" });
  });
  it("finalizes a timed-out retry owner lane as dead once and never re-offers it after advancing to owner 2", async () => {
    await configure(withRankedOwners(artifact(), ["synthetic-first", "synthetic-second"]));
    await source(1, atClock());
    const owner1 = service("retryable_error"),
      owner2 = service("retryable_error"),
      destination = service();
    const run = watched({
      "synthetic-first": owner1.binding,
      "synthetic-second": owner2.binding,
      "active-a": destination.binding,
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await repairRoutingDispatch(env, run);
      expect(owner1.requests).toHaveLength(1);
      expect(owner2.requests).toHaveLength(0);
      // 15 minutes pass while owner1 is still in `retry`; owner1 recovers, but must NOT be re-offered.
      clock += 15 * 60_000;
      owner1.setOffer("handled");
      await repairRoutingDispatch(env, run);
      expect(owner1.requests).toHaveLength(1);
      expect(owner2.requests).toHaveLength(1);
      expect((await rows()).find((r) => r.lane === "owner:synthetic-first")).toMatchObject({
        state: "dead",
        failure_code: "owner_settle_timeout",
      });
      // Subsequent pass retries owner2 without re-offering owner1 or re-logging owner_settle_timeout.
      clock += 100_000;
      owner2.setOffer("handled");
      await repairRoutingDispatch(env, run);
      expect(owner1.requests).toHaveLength(1);
      expect(owner2.requests).toHaveLength(2);
      expect(destination.requests).toHaveLength(0);
      const timeoutLogs = errors.mock.calls
        .map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
        .filter((entry) => entry["failureCode"] === "owner_settle_timeout");
      expect(timeoutLogs).toHaveLength(1);
    } finally {
      errors.mockRestore();
    }
  });
  it("retries a pre-deploy owner_failed action row with empty grant_fields_json and skips the gate", async () => {
    const config = artifact();
    config.destination.offerFields = ["subject"];
    await configure(config);
    const item = await source(1, atClock());
    const destination = service("handled");
    const run = watched({ "active-a": destination.binding });
    run.gateNotification = vi.fn(async () => ({
      outcome: "ignore" as const,
      evidenceCode: "policy_ignore",
    }));
    const operationId = await routingOperationId(item.rawKey, "action");
    const payload = canonicalOfferJson({
      schemaVersion: 1,
      kind: "notification",
      operationId,
      source: {
        eventId: "synthetic-event",
        rawSha256: rawSha,
        receivedAt: new Date(clock).toISOString(),
      },
      classification: {
        outcome: "review",
        category: "owner_failed",
        urgent: false,
        evidenceCode: "owner_failed",
      },
      input: {},
    });
    const hash = await dispatchDigest(payload);
    await env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,
      source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,
      request_sha256,grant_fields_json,state,attempts,next_attempt_at,created_at,updated_at)
      VALUES(?,?,'action',1,1,?,1,?,'active-a',?,NULL,?,?,'[]','retry',1,?,?,?)`)
      .bind(
        operationId,
        item.rawKey,
        rawSha,
        item.manifestKey,
        JSON.stringify(config.destination.adapter),
        payload,
        hash,
        clock,
        clock,
        clock,
      )
      .run();
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    expect(destination.requests[0]!.classification).toMatchObject({
      category: "owner_failed",
      evidenceCode: "owner_failed",
    });
    expect(run.gateNotification).not.toHaveBeenCalled();
    expect((await rows()).find((r) => r.lane === "action")?.state).toBe("handled");
  });
  it("logs owner_unavailable_timeout and owner_settle_timeout once even when ordinary routing stays held", async () => {
    const config: Artifact = await withOwner(artifact());
    config.destination = null;
    await configure(config);
    await source(1, atClock());
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // Missing binding past 15 minutes: recorded dead once and logged once across repeated passes.
      clock += 15 * 60_000;
      await passes(watched({}), 4);
      expect(await rows()).toEqual([
        expect.objectContaining({
          lane: "owner:synthetic-owner",
          state: "dead",
          failure_code: "owner_unavailable_timeout",
          attempts: 0,
        }),
      ]);
      const unavailableLogs = errors.mock.calls
        .map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
        .filter((entry) => entry["failureCode"] === "owner_unavailable_timeout");
      expect(unavailableLogs).toHaveLength(1);

      // Uncertain owner past 15 minutes while destination is unconfigured: logged once across passes,
      // and reconciliation polls do not repeat outcome_uncertain.
      errors.mockClear();
      await source(2, atClock());
      const owner = service("uncertain");
      const run = watched({ owner: owner.binding });
      await repairRoutingDispatch(env, run);
      clock += 15 * 60_000;
      await passes(run, 4);
      const parsed = errors.mock.calls.map(
        (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
      );
      expect(parsed.filter((entry) => entry["failureCode"] === "outcome_uncertain")).toHaveLength(
        1,
      );
      expect(
        parsed.filter((entry) => entry["failureCode"] === "owner_settle_timeout"),
      ).toHaveLength(1);
    } finally {
      errors.mockRestore();
    }
  });
  it("advances past rejected owners but stops on uncertain owners during offerSmsOwners", async () => {
    const config = artifact();
    const parsed = JSON.parse(config.routing.configJson) as { adoptions: unknown[] };
    const smsManifest = (pluginId: string) =>
      JSON.stringify({
        schemaVersion: 1,
        pluginId,
        version: "1.0.0",
        protocol: "fumi-offer-v1",
        mode: "exclusive",
        inputFields: ["channel"],
        offerInputFields: ["channel", "envelope"],
        capabilities: ["offer"],
        match: 'channel == "sms"',
      });
    config.routing.manifests = [
      { json: smsManifest("synthetic-sms-1") },
      { json: smsManifest("synthetic-sms-2") },
    ];
    parsed.adoptions = [
      { pluginId: "synthetic-sms-1", ref: "synthetic-sms-1", priority: 1, enabled: true },
      { pluginId: "synthetic-sms-2", ref: "synthetic-sms-2", priority: 2, enabled: true },
    ];
    config.routing.configJson = JSON.stringify(parsed);
    await configure(config);
    const owner1 = service("rejected"),
      owner2 = service("handled");
    const run = watched({
      "synthetic-sms-1": owner1.binding,
      "synthetic-sms-2": owner2.binding,
    });
    const rejectedSms = await sms("Code 111111");
    expect(await offerSmsOwners(env, rejectedSms.rawKey, run)).toMatchObject({
      status: "offered",
      result: "handled",
      sends: 2,
    });
    expect(owner1.requests).toHaveLength(1);
    expect(owner2.requests).toHaveLength(1);

    owner1.setOffer("uncertain");
    const uncertainSms = await sms("Code 222222");
    expect(await offerSmsOwners(env, uncertainSms.rawKey, run)).toMatchObject({
      status: "offered",
      result: "uncertain",
      sends: 1,
    });
    expect(owner1.requests).toHaveLength(2);
    expect(owner2.requests).toHaveLength(1);
  });
  it.each([
    "altered",
    "tampered",
    "not UTF-8",
    "missing",
    "oversized",
    "absent",
    "from an altered HTML part",
    "from HTML over the bound",
    "from an HTML part over 512 KiB",
  ] as const)(
    "records input_unavailable without offering the owner and falls through when its granted text is %s",
    async (text) => {
      await configure(await withOwner(artifact(), ["subject", "text"]));
      const item = await source(1, {
        ...atClock(),
        ...(text === "oversized" ? { text: "あ".repeat(6000) } : {}),
        ...(text === "absent" ? { noBody: true } : {}),
        ...(text === "from an altered HTML part"
          ? { html: "<p>合成の確認コード: 123456</p>" }
          : {}),
        // Within the HTML part's bound, but its text is over the 16 KiB of a granted text.
        ...(text === "from HTML over the bound" ? { html: `<p>${"あ".repeat(6000)}</p>` } : {}),
        // Its text is short; the stored part is over the 512 KiB read for it.
        ...(text === "from an HTML part over 512 KiB"
          ? { html: `<!--${"x".repeat(512 * 1024)}--><p>合成の確認コード: 123456</p>` }
          : {}),
      });
      if (text === "from an altered HTML part")
        await env.MAIL_ARCHIVE.put(item.htmlKey!, "<p>合成の確認コード: 654321</p>");
      if (text === "altered") await env.MAIL_ARCHIVE.put(item.textKey, "altered");
      // Same length, other bytes: only the SHA-256 check catches it.
      if (text === "tampered")
        await env.MAIL_ARCHIVE.put(item.textKey, item.text.replace("123456", "654321"));
      if (text === "missing") await env.MAIL_ARCHIVE.delete(item.textKey);
      if (text === "not UTF-8") {
        // Same length as the stored text, so only decoding fails.
        const bytes = new TextEncoder().encode(item.text);
        bytes[0] = 0xff;
        await env.MAIL_ARCHIVE.put(item.textKey, bytes);
      }
      const owner = service(),
        destination = service();
      const run = watched({ owner: owner.binding, "active-a": destination.binding });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await passes(run, 1);
        expect(owner.requests).toHaveLength(0);
        expect(destination.requests).toHaveLength(1);
        ordinaryNotification(destination.requests[0]!);
        expect(run.resolveFallback).not.toHaveBeenCalled();
        expect(
          (await rows()).map((row) => [row.lane, row.state, row.failure_code, row.attempts]),
        ).toEqual([
          ["action", "handled", null, 1],
          ["owner:synthetic-owner", "dead", "input_unavailable", 0],
        ]);
        const logged = errors.mock.calls.map(
          (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
        );
        expect(logged).toContainEqual(
          expect.objectContaining({
            event: "plugin_error",
            mode: "exclusive",
            pluginId: "synthetic-owner",
            failureCode: "input_unavailable",
            state: "dead",
          }),
        );
        // Later passes neither offer the owner nor notify again.
        await passes(run, 3);
        expect(owner.requests).toHaveLength(0);
        expect(destination.requests).toHaveLength(1);
      } finally {
        errors.mockRestore();
      }
    },
  );
  it("offers the text a reader of the HTML part sees when the mail has no text part", async () => {
    // As a sign-in mail sent only as HTML (2026-12-12, seen live for an owner granted
    // `text`): the owner is offered, and no owner failure is notified.
    await configure(await withOwner(artifact(), ["subject", "text"]));
    await source(1, {
      ...atClock(),
      html: '<html><head><style>p{}</style></head><body><p>合成の確認コード: <b>123456</b></p><p><a href="https://example.invalid/x">開く</a></p></body></html>',
    });
    const owner = service(),
      destination = service();
    const run = watched({ owner: owner.binding, "active-a": destination.binding });
    await passes(run, 2);
    expect(owner.requests).toHaveLength(1);
    expect(owner.requests[0]!.input).toEqual({
      subject: "合成の確認",
      text: "合成の確認コード: 123456\n\n開く",
    });
    expect(destination.requests).toHaveLength(0);
    expect((await rows()).map((row) => [row.lane, row.state])).toEqual([
      ["owner:synthetic-owner", "handled"],
    ]);
  });
  it("gives a destination granted text the text of the HTML part of mail without a text part", async () => {
    const config = artifact();
    config.destination.offerFields = ["subject", "text"];
    await configure(config);
    await source(1, { ...atClock(), html: "<p>合成の確認コード: 123456</p>" });
    const destination = service();
    await passes(runtime({ "active-a": destination.binding }), 1);
    expect(destination.requests).toHaveLength(1);
    expect(destination.requests[0]!.input).toEqual({
      subject: "合成の確認",
      text: "合成の確認コード: 123456",
    });
  });
  it("still holds a notification whose destination grants a text the source lacks", async () => {
    const config = artifact();
    config.destination.offerFields = ["subject", "text"];
    await configure(config);
    const item = await source(1, { ...atClock(), noBody: true });
    const destination = service();
    await passes(runtime({ "active-a": destination.binding }), 2);
    expect(destination.requests).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
    expect(await jobState(item.rawKey)).toEqual({
      state: "held",
      failure_code: "processing_unavailable",
    });
  });
  it.each(["text", "HTML"] as const)(
    "retries a %s part read that failed instead of ending the owner's lane",
    async (part) => {
      await configure(await withOwner(artifact(), ["subject", "text"]));
      const item = await source(1, {
        ...atClock(),
        ...(part === "HTML" ? { html: "<p>合成の確認コード: 123456</p>" } : {}),
      });
      const failingKey = part === "HTML" ? item.htmlKey : item.textKey;
      const owner = service(),
        destination = service();
      const run = watched({ owner: owner.binding, "active-a": destination.binding });
      let failing = true;
      const archive = new Proxy(env.MAIL_ARCHIVE, {
        get(target, property) {
          if (property === "get")
            return async (key: string, ...rest: unknown[]) => {
              if (failing && key === failingKey) throw new Error("synthetic R2 outage");
              return (target.get as (...args: unknown[]) => unknown).call(target, key, ...rest);
            };
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await repairRoutingDispatch({ ...env, MAIL_ARCHIVE: archive }, run);
      expect(owner.requests).toHaveLength(0);
      expect(destination.requests).toHaveLength(0);
      expect(await rows()).toHaveLength(0);
      expect(await jobState(item.rawKey)).toEqual({
        state: "held",
        failure_code: "processing_unavailable",
      });
      failing = false;
      clock += 100_000;
      await repairRoutingDispatch({ ...env, MAIL_ARCHIVE: archive }, run);
      expect(owner.requests).toHaveLength(1);
      expect(owner.requests[0]?.input).toMatchObject({
        text: part === "HTML" ? "合成の確認コード: 123456" : item.text,
      });
      expect(destination.requests).toHaveLength(0);
    },
  );
  it("falls through to ordinary routing once an unknown owner result exhausts reconciliation", async () => {
    await configure(await withOwner(artifact()));
    await source(1, atClock());
    const owner = service("uncertain"),
      destination = service();
    const run = watched({ owner: owner.binding, "active-a": destination.binding });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await passes(run, 3);
      expect(destination.requests).toHaveLength(0);
      // Five status lookups, each at least a minute apart, still inside 15 minutes.
      await passes(run, 4);
      expect(owner.lookups).toHaveLength(5);
      expect(destination.requests).toHaveLength(1);
      ordinaryNotification(destination.requests[0]!);
      const logged = errors.mock.calls.map(
        (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
      );
      expect(logged).toContainEqual(
        expect.objectContaining({
          event: "plugin_error",
          mode: "exclusive",
          pluginId: "synthetic-owner",
          failureCode: "reconciliation_exhausted",
          state: "uncertain",
        }),
      );
    } finally {
      errors.mockRestore();
    }
  });
  it("holds an owner without a binding for 15 minutes, then falls through to ordinary routing", async () => {
    await configure(await withOwner(artifact()));
    const item = await source(1, atClock());
    const destination = service();
    const run = watched({ "active-a": destination.binding });
    await passes(run, 8);
    expect(destination.requests).toHaveLength(0);
    clock = Date.parse(
      (await env.MAIL_CATALOG.prepare("SELECT received_at FROM archive_sources WHERE raw_key=?")
        .bind(item.rawKey)
        .first<{ received_at: string }>())!.received_at,
    );
    clock += 15 * 60_000;
    await passes(run, 2);
    expect(destination.requests).toHaveLength(1);
    ordinaryNotification(destination.requests[0]!);
    // Nothing is sent twice.
    await passes(run, 2);
    expect(destination.requests).toHaveLength(1);
  });
  it("never notifies a handled owner lane as a failure, however late", async () => {
    await configure(await withOwner(artifact()));
    await source(1, atClock());
    await source(2, atClock());
    const owner = service("handled"),
      destination = service();
    const run = watched({ owner: owner.binding, "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    clock += 16 * 60_000;
    await passes(run, 2);
    expect(owner.requests).toHaveLength(2);
    expect(destination.requests).toHaveLength(0);
  });
  it("keeps the cutoff for an owner failure", async () => {
    const config = await withOwner(artifact());
    config.notifyReceivedAfter = new Date(clock + 60_000).toISOString();
    await configure(config);
    const item = await source(1, atClock());
    const owner = service("rejected"),
      destination = service();
    await passes(watched({ owner: owner.binding, "active-a": destination.binding }), 3);
    expect(owner.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(0);
    expect(await jobState(item.rawKey)).toEqual({
      state: "ignored",
      failure_code: "received_before_cutoff",
    });
  });
  it("gives a source first routed long after receipt its owner's retries", async () => {
    await configure(await withOwner(artifact()));
    await source(1, { receivedAt: new Date(clock - 60 * 60_000).toISOString() });
    const owner = service("retryable_error"),
      destination = service();
    const run = watched({ owner: owner.binding, "active-a": destination.binding });
    await passes(run, 2);
    expect(owner.requests).toHaveLength(2);
    expect(destination.requests).toHaveLength(0);
    owner.setOffer("handled");
    await passes(run, 2);
    expect(owner.requests).toHaveLength(3);
    expect(destination.requests).toHaveLength(0);
    expect((await rows()).map((row) => row.state)).toEqual(["handled"]);
  });
  it("falls through to ordinary routing when an offer is still unsettled 15 minutes after it was first sent", async () => {
    await configure(await withOwner(artifact()));
    await source(1, atClock());
    // The owner never answers: every offer and status lookup stays unknown.
    const owner = service("uncertain"),
      destination = service();
    const run = watched({ owner: owner.binding, "active-a": destination.binding });
    await repairRoutingDispatch(env, run);
    clock += 14 * 60_000;
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(0);
    clock += 61_000;
    await passes(run, 2);
    expect(destination.requests).toHaveLength(1);
    ordinaryNotification(destination.requests[0]!);
  });
  it.each(["rejected", "uncertain"] as const)(
    "retries the ordinary notification until it is delivered, after a %s owner",
    async (result) => {
      await configure(await withOwner(artifact()));
      await source(1, atClock());
      const owner = service(result),
        destination = service("retryable_error");
      const run = watched({ owner: owner.binding, "active-a": destination.binding });
      if (result === "uncertain") {
        await repairRoutingDispatch(env, run);
        clock += 15 * 60_000;
      }
      await repairRoutingDispatch(env, run);
      expect(destination.requests).toHaveLength(1);
      ordinaryNotification(destination.requests[0]!);
      destination.setOffer("handled");
      await passes(run, 3);
      expect(destination.requests).toHaveLength(2);
      expect(destination.requests[1]!.requestSha256).toBe(destination.requests[0]!.requestSha256);
      expect(run.resolveFallback).not.toHaveBeenCalled();
      expect((await rows()).find((row) => row.lane === "action")?.state).toBe("handled");
    },
  );
  it("keeps a notification that already left fumi on its own classification", async () => {
    const config = artifact();
    await configure(config);
    await source(1, atClock());
    const owner = service("rejected"),
      destination = service("retryable_error");
    const run = watched({ owner: owner.binding, "active-a": destination.binding });
    run.gateNotification = async () => ({ outcome: "allow", evidenceCode: "synthetic_allowed" });
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    // An owner adopted afterwards is not offered the source: the notification in flight
    // keeps its classification and body.
    config.revision = 2;
    await withOwner(config);
    await configure(config);
    destination.setOffer("handled");
    clock += 16 * 60_000;
    await passes(run, 2);
    expect(owner.requests).toHaveLength(0);
    expect(destination.requests).toHaveLength(2);
    expect(destination.requests[1]!.requestSha256).toBe(destination.requests[0]!.requestSha256);
    expect((await rows()).map((row) => [row.lane, row.state])).toEqual([["action", "handled"]]);
  });
  it.each([
    ["never sent", 0, 0],
    ["sent", 1, 1],
  ] as const)(
    "treats a revoked owner offer that was %s accordingly once late",
    async (_label, attempts, notified) => {
      await configure(await withOwner(artifact()));
      const item = await source(1, atClock());
      const owner = service(),
        destination = service();
      const run = watched({ owner: owner.binding, "active-a": destination.binding });
      clock += 16 * 60_000;
      // A withdrawn owner row; its owner is now bound, but the row stays revoked.
      await env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,
        source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,credential_sha256,payload_json,
        request_sha256,grant_fields_json,state,attempts,created_at,updated_at)
        VALUES(?,?,'owner:synthetic-owner',1,1,?,1,?,'synthetic-owner','{}','x','{}','x','[]','revoked',?,?,?)`)
        .bind(
          await routingOperationId(item.rawKey, "owner:synthetic-owner"),
          item.rawKey,
          rawSha,
          item.manifestKey,
          attempts,
          clock - 16 * 60_000,
          clock - 16 * 60_000,
        )
        .run();
      await passes(run, 2);
      expect(destination.requests).toHaveLength(notified);
      if (notified) ordinaryNotification(destination.requests[0]!);
    },
  );
});

describe("sign-in offers to an exclusive owner (ADR 0014)", () => {
  // A synthetic message with the block Cloudflare's MX writes above the sender's fields
  // at receipt: fumi reads its verdict and the passing signature's tags (dkim.ts).
  const original = (results: string) =>
    `Received: from mail.football.example.com (192.0.2.1) by cloudflare-email.net (cloudflare) id x for <suzie@shopping.example.net>; Fri, 11 Dec 2026 00:00:00 +0000
ARC-Seal: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=none; b=AAAA
Authentication-Results: mx.cloudflare.net; ${results}
X-CF-SpamH-Score: 1
DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=football.example.com;
 s=brisbane; h=from:to:subject:date:message-id; bh=AAAA; b=AAAA
From: Joe SixPack <joe@football.example.com>
To: Suzie Q <suzie@shopping.example.net>
Subject: Is dinner ready?
Date: Fri, 11 Dec 2026 00:00:00 +0000
Message-ID: <synthetic.1@football.example.com>

Hi.

We lost the game.  Are you hungry yet?

Joe.

`.replace(/\r?\n/g, "\r\n");
  const signed = original(
    "dkim=pass header.d=football.example.com header.s=brisbane header.b=AAAAAAAA; dmarc=pass header.from=football.example.com policy.dmarc=reject; spf=pass smtp.mailfrom=bounce@football.example.com",
  );
  const forgedMail = original(
    "dkim=fail header.d=football.example.com header.s=brisbane header.b=AAAAAAAA; dmarc=fail header.from=football.example.com policy.dmarc=reject; spf=fail smtp.mailfrom=bounce@football.example.com",
  );
  const signInHtml =
    '<p>Use the button below to finish signing in.</p><p><a href="https://football.example.com/login?token=a1b2a1b2a1b2a1b2">Sign in</a></p>';
  const link = {
    url: "https://football.example.com/login?token=a1b2a1b2a1b2a1b2",
    host: "football.example.com",
  };
  const code = { value: "123456", display: "123456" };
  const signInRuntime = runtime;
  async function ownerRow() {
    return env.MAIL_CATALOG.prepare(
      "SELECT state,failure_code,payload_json,request_sha256 FROM routing_dispatch_outbox WHERE lane!='action'",
    ).first<{
      state: string;
      failure_code: string | null;
      payload_json: string;
      request_sha256: string;
    }>();
  }

  it("offers the code of code mail to an owner granted signIn, and other mail goes on to the rules", async () => {
    await configure(await withOwner(artifact(), ["subject", "signIn"]));
    const codeMail = await source(41, atClock());
    const otherMail = await source(42, { ...atClock(), text: "合成のお知らせです。" });
    const oldCodeMail = await source(53, {
      receivedAt: new Date(clock - 15 * 60_000).toISOString(),
    });
    const owner = service("handled"),
      destination = service("handled");
    const run = signInRuntime({ owner: owner.binding, "active-a": destination.binding });
    await dispatchRoutingSource(env, codeMail.rawKey, run);
    await dispatchRoutingSource(env, otherMail.rawKey, run);
    await dispatchRoutingSource(env, oldCodeMail.rawKey, run);
    expect(owner.requests).toHaveLength(1);
    expect(owner.requests[0]!.input).toEqual({
      subject: "合成の確認",
      signIn: { codes: [code], links: [] },
    });
    // The mail without a code, and the code received 15 minutes ago, are notified, and
    // the owner's lane records the decline without a payload.
    expect(destination.requests).toHaveLength(2);
    expect(
      (await rows()).map((row) => [row.lane, row.state, row.failure_code, row.payload_json]),
    ).toEqual(
      expect.arrayContaining([
        // Handled: the code left the frozen payload with the receipt.
        ["owner:synthetic-owner", "handled", null, expect.not.stringContaining("123456")],
        ["owner:synthetic-owner", "not_applicable", "no_sign_in", "{}"],
        ["owner:synthetic-owner", "not_applicable", "no_sign_in", "{}"],
      ]),
    );
  });

  it("offers mail whose subject alone names a code with empty lists, at ingress and on the later pass", async () => {
    await configure(
      await withOwner(
        artifact(),
        ["subject", "text", "signIn"],
        "1.0.0",
        'subject.contains("ワンタイム")',
      ),
    );
    const subject = "【合成】ワンタイムパスワードのお知らせ";
    const text = "画像の数字を入力してください。";
    const input = { subject, text, signIn: { codes: [], links: [] } };
    const owner = service("not_applicable"),
      destination = service("handled");
    const run = signInRuntime({ owner: owner.binding, "active-a": destination.binding });

    const later = await source(56, { ...atClock(), subject, text });
    await dispatchRoutingSource(env, later.rawKey, run);
    expect(owner.requests.map((request) => request.input)).toEqual([input]);
    // Declined by the owner, the mail goes on to the rules, and its text is scrubbed.
    expect(destination.requests).toHaveLength(1);
    const row = await ownerRow();
    expect(row).toMatchObject({ state: "not_applicable", failure_code: null });
    expect((JSON.parse(row!.payload_json) as { input: unknown }).input).toEqual({ subject });

    const early = await source(57, { ...atClock(), subject, text });
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions WHERE raw_key=?")
      .bind(early.rawKey)
      .run();
    expect(
      await offerOwnerAtIngress(
        env,
        {
          config: (await loadDispatchConfiguration(env))!,
          rawKey: early.rawKey,
          rawSha256: rawSha,
          metadata: { subject, from: "", to: "", hasAttachments: false },
          text,
          mail: { text, html: null, raw: new TextEncoder().encode("Subject: synthetic\r\n\r\n") },
          deadline: clock + 20_000,
        },
        run,
      ),
    ).toMatchObject({ status: "offered", result: "not_applicable", sends: 1 });
    expect(owner.requests.map((request) => request.input)).toEqual([input, input]);

    // Received 15 minutes ago, it is not offered.
    const old = await source(58, {
      subject,
      text,
      receivedAt: new Date(clock - 15 * 60_000).toISOString(),
    });
    await dispatchRoutingSource(env, old.rawKey, run);
    expect(owner.requests).toHaveLength(2);
  });

  it("does not hold other mail while an owner granted signIn cannot be reached", async () => {
    await configure(await withOwner(artifact(), ["subject", "signIn"]));
    const otherMail = await source(43, { ...atClock(), text: "合成のお知らせです。" });
    const destination = service("handled");
    await dispatchRoutingSource(
      env,
      otherMail.rawKey,
      signInRuntime({ "active-a": destination.binding }),
    );
    expect(destination.requests).toHaveLength(1);
    expect(await ownerRow()).toMatchObject({ state: "not_applicable", failure_code: "no_sign_in" });
  });

  it("offers sign-in links only with a verified sender domain", async () => {
    await configure(
      await withOwner(
        artifact(),
        ["signIn", "authenticatedDomain"],
        "1.0.0",
        'subject.contains("Sign in")',
      ),
    );
    const verified = await source(44, {
      ...atClock(),
      subject: "Sign in to Football",
      html: signInHtml,
      raw: signed,
    });
    const forged = await source(45, {
      ...atClock(),
      subject: "Sign in to Football",
      html: signInHtml,
      raw: forgedMail,
    });
    const owner = service("handled"),
      destination = service("handled");
    const run = signInRuntime({ owner: owner.binding, "active-a": destination.binding });
    await dispatchRoutingSource(env, verified.rawKey, run);
    expect(owner.requests).toHaveLength(1);
    expect(owner.requests[0]!.input).toEqual({
      authenticatedDomain: "football.example.com",
      signIn: { codes: [], links: [link] },
    });
    // Cloudflare's DKIM and DMARC fail: no domain, so no link, and a mail with neither a
    // code nor a link is not offered.
    await dispatchRoutingSource(env, forged.rawKey, run);
    expect(owner.requests).toHaveLength(1);
    expect(destination.requests).toHaveLength(1);
  });

  it("offers no link to an owner granted signIn without authenticatedDomain", async () => {
    await configure(
      await withOwner(artifact(), ["signIn"], "1.0.0", 'subject.contains("Sign in")'),
    );
    const item = await source(46, {
      ...atClock(),
      subject: "Sign in to Football",
      html: `<p>Your verification code is 482913.</p>${signInHtml}`,
      raw: signed,
    });
    const owner = service("handled");
    await dispatchRoutingSource(env, item.rawKey, signInRuntime({ owner: owner.binding }));
    expect(owner.requests[0]!.input).toEqual({
      signIn: { codes: [{ value: "482913", display: "482913" }], links: [] },
    });
  });

  it("gives authenticatedDomain null when the stored original is not the one routed", async () => {
    await configure(await withOwner(artifact(), ["subject", "authenticatedDomain"]));
    const item = await source(47, { raw: signed });
    // Another object under the same key, with its own SHA-256, which is not the source's.
    const other = signed.replace("Hi.", "Hi!");
    await env.MAIL_ARCHIVE.put(item.rawKey, other, { sha256: await dispatchDigest(other) });
    const owner = service("handled");
    await dispatchRoutingSource(env, item.rawKey, signInRuntime({ owner: owner.binding }));
    expect(owner.requests[0]!.input).toEqual({ subject: "合成の確認", authenticatedDomain: null });
  });

  it("removes codes, links and text from the frozen payload with a terminal receipt", async () => {
    await configure(await withOwner(artifact(), ["subject", "text", "signIn"]));
    const item = await source(48, atClock());
    const owner = service("not_applicable"),
      destination = service("handled");
    await dispatchRoutingSource(
      env,
      item.rawKey,
      signInRuntime({ owner: owner.binding, "active-a": destination.binding }),
    );
    expect(owner.requests[0]!.input).toMatchObject({ text: item.text });
    const row = await ownerRow();
    expect(row).toMatchObject({
      state: "not_applicable",
      request_sha256: owner.requests[0]!.requestSha256,
    });
    expect((JSON.parse(row!.payload_json) as { input: unknown }).input).toEqual({
      subject: "合成の確認",
    });
    expect(row!.payload_json).not.toContain("123456");
  });

  it("never sends a sign-in offer again 15 minutes after it was created, logs the error, and falls through to ordinary routing", async () => {
    await configure(await withOwner(artifact(), ["subject", "signIn"]));
    const item = await source(49, atClock());
    const owner = service("retryable_error"),
      destination = service("handled");
    const run = signInRuntime({ owner: owner.binding, "active-a": destination.binding });
    const waits = sleeping(run);
    const created = clock;
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await dispatchRoutingSource(env, item.rawKey, run);
      // The owner's quick retries run in place; the next one is not due within four seconds.
      expect(waits).toEqual([1000, 2000, 4000]);
      expect(owner.requests).toHaveLength(4);
      expect((await ownerRow())?.state).toBe("retry");
      // Exactly 15 minutes after the first offer, while the fifth is due.
      clock = created + 15 * 60_000;
      owner.setOffer("handled");
      await repairRoutingDispatch(env, run);
      expect(owner.requests).toHaveLength(4);
      const row = await ownerRow();
      expect(row).toMatchObject({ state: "dead", failure_code: "sign_in_expired" });
      expect(row!.payload_json).not.toContain("123456");
      expect(destination.requests).toHaveLength(1);
      expect(destination.requests[0]!.classification).toMatchObject({
        outcome: "review",
        category: null,
        evidenceCode: "static_rule",
      });
      const logged = errors.mock.calls.map(
        (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
      );
      expect(logged).toContainEqual(
        expect.objectContaining({
          event: "plugin_error",
          mode: "exclusive",
          pluginId: "synthetic-owner",
          failureCode: "sign_in_expired",
          state: "dead",
        }),
      );
      expect(errors.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain("123456");
    } finally {
      errors.mockRestore();
    }
  });

  it("scrubs an unknown sign-in offer after 15 minutes and still looks up its receipt", async () => {
    await configure(await withOwner(artifact(), ["subject", "signIn"]));
    const item = await source(50, atClock());
    const owner = service("uncertain");
    const run = signInRuntime({ owner: owner.binding });
    await dispatchRoutingSource(env, item.rawKey, run);
    expect((await ownerRow())?.state).toBe("uncertain");
    expect((await ownerRow())?.payload_json).toContain("123456");
    clock += 15 * 60_000;
    owner.setStatus("handled");
    await repairRoutingDispatch(env, run);
    expect(owner.requests).toHaveLength(1);
    expect(owner.lookups).toHaveLength(1);
    const row = await ownerRow();
    expect(row).toMatchObject({
      state: "handled",
      request_sha256: owner.requests[0]!.requestSha256,
    });
    expect(row!.payload_json).not.toContain("123456");
  });

  it("refuses a configuration that grants a notification destination signIn", async () => {
    const config = artifact();
    config.destination.offerFields = ["subject", "signIn"];
    // Stored rows that the loader refuses.
    await storeUncheckedRuleSet(config as never);
    await source(51);
    const destination = service("handled");
    expect(
      await repairRoutingDispatch(env, signInRuntime({ "active-a": destination.binding })),
    ).toEqual({ status: "invalid_config", processed: 0 });
    expect(destination.requests).toHaveLength(0);
  });

  it("offers an SMS code, never a link or a domain, and no SMS without a code", async () => {
    await configure(
      await withOwner(
        artifact(),
        ["channel", "signIn", "authenticatedDomain"],
        "1.0.0",
        'channel == "sms"',
        ["subject", "channel"],
      ),
    );
    const codeSms = await sms("Your verification code is 482913. https://example.com/login");
    const otherSms = await sms("Synthetic hello");
    const owner = service("handled");
    const run = signInRuntime({ owner: owner.binding });
    expect(await offerSmsOwners(env, codeSms.rawKey, run)).toMatchObject({
      status: "offered",
      result: "handled",
    });
    expect(owner.requests[0]!.input).toEqual({
      channel: "sms",
      authenticatedDomain: null,
      signIn: { codes: [{ value: "482913", display: "482913" }], links: [] },
    });
    expect(await offerSmsOwners(env, otherSms.rawKey, run)).toMatchObject({
      status: "offered",
      result: "not_applicable",
      sends: 0,
    });
    expect(owner.requests).toHaveLength(1);
  });

  it("offers the code decoded at ingress, and leaves an owner granted signIn to the Workflow without the decoded mail", async () => {
    await configure(await withOwner(artifact(), ["subject", "signIn"]));
    const item = await source(52, atClock());
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions WHERE raw_key=?")
      .bind(item.rawKey)
      .run();
    const config = (await loadDispatchConfiguration(env))!;
    const owner = service("handled");
    const run = signInRuntime({ owner: owner.binding });
    const offer = {
      config,
      rawKey: item.rawKey,
      rawSha256: rawSha,
      text: null,
      deadline: clock + 20_000,
    };
    const metadata = { subject: "合成の確認", from: "", to: "", hasAttachments: false };
    expect(await offerOwnerAtIngress(env, { ...offer, metadata }, run)).toEqual({
      status: "input_unavailable",
    });
    expect(
      await offerOwnerAtIngress(
        env,
        {
          ...offer,
          metadata,
          mail: {
            text: "合成の確認コード: 654321",
            html: null,
            raw: new TextEncoder().encode("Subject: synthetic\r\n\r\n"),
          },
        },
        run,
      ),
    ).toMatchObject({ status: "offered", result: "handled", sends: 1 });
    expect(owner.requests[0]!.input).toEqual({
      subject: "合成の確認",
      signIn: { codes: [{ value: "654321", display: "654321" }], links: [] },
    });
  });

  it("keeps a decline even when the sender's domain verifies on a later pass", async () => {
    await configure(
      await withOwner(
        artifact(),
        ["signIn", "authenticatedDomain"],
        "1.0.0",
        'subject.contains("Sign in")',
      ),
    );
    const item = await source(54, {
      ...atClock(),
      subject: "Sign in to Football",
      html: signInHtml,
      raw: signed,
    });
    const owner = service("handled");
    // On the first pass the stored original is not the one routed: no domain, so no link
    // and no offer.
    const other = signed.replace("Hi.", "Hi!");
    await env.MAIL_ARCHIVE.put(item.rawKey, other, { sha256: await dispatchDigest(other) });
    await dispatchRoutingSource(env, item.rawKey, signInRuntime({ owner: owner.binding }));
    await env.MAIL_ARCHIVE.put(item.rawKey, signed, { sha256: await dispatchDigest(signed) });
    await dispatchRoutingSource(env, item.rawKey, signInRuntime({ owner: owner.binding }));
    expect(owner.requests).toHaveLength(0);
    expect(await ownerRow()).toMatchObject({ state: "not_applicable", failure_code: "no_sign_in" });
  });

  it("reads the verdict on the original decoded at ingress from memory", async () => {
    await configure(
      await withOwner(
        artifact(),
        ["signIn", "authenticatedDomain"],
        "1.0.0",
        'subject.contains("Sign in")',
      ),
    );
    const item = await source(55, { ...atClock(), raw: signed });
    await env.MAIL_ARCHIVE.delete(item.rawKey);
    const owner = service("handled");
    const config = (await loadDispatchConfiguration(env))!;
    expect(
      await offerOwnerAtIngress(
        env,
        {
          config,
          rawKey: item.rawKey,
          rawSha256: item.sha,
          metadata: { subject: "Sign in to Football", from: "", to: "", hasAttachments: false },
          text: null,
          mail: { text: null, html: signInHtml, raw: new TextEncoder().encode(signed) },
          deadline: clock + 20_000,
        },
        signInRuntime({ owner: owner.binding }),
      ),
    ).toMatchObject({ status: "offered", result: "handled" });
    expect(owner.requests[0]!.input).toEqual({
      authenticatedDomain: "football.example.com",
      signIn: { codes: [], links: [link] },
    });
  });

  it("refuses to resend a sign-in offer 15 minutes old even before the sweep runs", async () => {
    await configure(await withOwner(artifact(), ["subject", "signIn"]));
    const item = await source(56, atClock());
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions WHERE raw_key=?")
      .bind(item.rawKey)
      .run();
    const config = (await loadDispatchConfiguration(env))!;
    const owner = service("retryable_error");
    const run = signInRuntime({ owner: owner.binding });
    const offer = {
      config,
      rawKey: item.rawKey,
      rawSha256: rawSha,
      metadata: { subject: "合成の確認", from: "", to: "", hasAttachments: false },
      text: null,
      mail: { text: "合成の確認コード: 654321", html: null, raw: new Uint8Array() },
    };
    expect(await offerOwnerAtIngress(env, { ...offer, deadline: clock }, run)).toMatchObject({
      result: "retry",
      sends: 1,
    });
    clock += 15 * 60_000;
    owner.setOffer("handled");
    // An ingress round runs no reconciliation sweep: the attempt itself ends the row.
    expect(
      await offerOwnerAtIngress(env, { ...offer, deadline: clock + 20_000 }, run),
    ).toMatchObject({ result: "dead", sends: 0 });
    expect(owner.requests).toHaveLength(1);
    const row = await ownerRow();
    expect(row).toMatchObject({ state: "dead", failure_code: "sign_in_expired" });
    expect(row!.payload_json).not.toContain("654321");
  });

  it("ends a reconciled sign-in offer that the owner never received 15 minutes later", async () => {
    await configure(await withOwner(artifact(), ["subject", "signIn"]));
    const item = await source(57, atClock());
    const owner = service("uncertain");
    const run = signInRuntime({ owner: owner.binding });
    await dispatchRoutingSource(env, item.rawKey, run);
    clock += 15 * 60_000;
    owner.setStatus("not_found");
    owner.setOffer("handled");
    await repairRoutingDispatch(env, run);
    expect(owner.lookups).toHaveLength(1);
    expect(owner.requests).toHaveLength(1);
    const row = await ownerRow();
    expect(row).toMatchObject({ state: "dead", failure_code: "sign_in_expired" });
    expect(row!.payload_json).not.toContain("123456");
  });

  it("removes the code with a rejection", async () => {
    await configure(await withOwner(artifact(), ["subject", "signIn"]));
    const item = await source(58, atClock());
    const owner = service("rejected");
    await dispatchRoutingSource(env, item.rawKey, signInRuntime({ owner: owner.binding }));
    const row = await ownerRow();
    expect(row?.state).toBe("rejected");
    expect(row!.payload_json).not.toContain("123456");
  });

  it("scrubs sign-in offers 15 minutes old while dispatch is switched off", async () => {
    const config = await withOwner(artifact(), ["subject", "signIn"]);
    await configure(config);
    const item = await source(59, atClock());
    const owner = service("retryable_error");
    const run = signInRuntime({ owner: owner.binding });
    sleeping(run);
    const created = clock;
    await dispatchRoutingSource(env, item.rawKey, run);
    expect((await ownerRow())?.payload_json).toContain("123456");
    await configure({ ...config, enabled: false });
    clock = created + 15 * 60_000;
    expect(await repairRoutingDispatch(env, run)).toMatchObject({ status: "disabled" });
    const row = await ownerRow();
    expect(row).toMatchObject({ state: "dead", failure_code: "sign_in_expired" });
    expect(row!.payload_json).not.toContain("123456");
  });
});

describe("copies of one message", () => {
  const copyRaw = (
    to: string,
    options: { authenticated?: boolean; bodyHash?: string; from?: string } = {},
  ) =>
    [
      `Received: from mail.example.com (192.0.2.1) by cloudflare-email.net (cloudflare) id x for <${to}>; Thu, 12 Nov 2026 16:55:00 +0000`,
      `Authentication-Results: mx.cloudflare.net; ${options.authenticated === false ? "dkim=fail header.d=example.com header.s=synthetic header.b=AAAAAAAA; dmarc=fail" : "dkim=pass header.d=example.com header.s=synthetic header.b=AAAAAAAA; dmarc=pass"} header.from=example.com policy.dmarc=reject; spf=none`,
      "X-CF-SpamH-Score: 1",
      `DKIM-Signature: v=1; a=rsa-sha256; d=example.com; s=synthetic; h=from:to:subject:message-id; bh=${options.bodyHash ?? "c3ludGhldGljLWJvZHktaGFzaA=="}; b=AAAA`,
      `From: Example <${options.from ?? "notice@example.com"}>`,
      "To: owner@example.net",
      "Subject: Synthetic notice",
      "Message-ID: <synthetic-copy@example.com>",
      "",
      "Body",
      "",
    ].join("\r\n");
  /** Two live copies of one message, sent to two addresses a few seconds apart. */
  async function copies(second: Parameters<typeof copyRaw>[1] = {}) {
    return {
      first: await source(1, { ...atClock(), raw: copyRaw("first@example.net") }),
      second: await source(2, { ...atClock(), raw: copyRaw("second@example.net", second) }),
    };
  }
  const job = (rawKey: string) =>
    env.MAIL_CATALOG.prepare(
      "SELECT state,failure_code,outcome FROM routing_dispatch_jobs WHERE raw_key=?",
    )
      .bind(rawKey)
      .first();
  const mailState = (rawKey: string) =>
    env.MAIL_CATALOG.prepare("SELECT state,actor FROM mail_states WHERE raw_key=?")
      .bind(rawKey)
      .first();
  /** The offer a pass left for a copy, in the given state. */
  async function offer(
    rawKey: string,
    lane: string,
    state: string,
    attempts = 1,
    manifestKey = "synthetic",
  ) {
    await indexMailIdentity(env, rawKey);
    await env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,
      source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,request_sha256,grant_fields_json,
      state,attempts,created_at,updated_at) VALUES(?,?,?,1,1,?,1,?,'synthetic','{}','{}','','[]',?,?,?,?)`)
      .bind(
        await routingOperationId(rawKey, lane),
        rawKey,
        lane,
        rawSha,
        manifestKey,
        state,
        attempts,
        clock,
        clock,
      )
      .run();
  }

  it("does not notify, and closes, a copy of a message an owner handled", async () => {
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO mail_state_start(id,start_at) VALUES(1,'2026-11-01T00:00:00.000Z')",
    ).run();
    await configure(await withOwner(artifact()));
    const { first, second } = await copies();
    const owner = service("handled"),
      destination = service("handled");
    const run = runtime({ owner: owner.binding, "active-a": destination.binding });
    await dispatchRoutingSource(env, second.rawKey, run);
    // The receipt workflow writes the identity beside routing.
    await indexMailIdentity(env, second.rawKey);
    // One login explains one notice: the owner declines the other copy.
    owner.setOffer("not_applicable");
    await dispatchRoutingSource(env, first.rawKey, run);
    expect(owner.requests).toHaveLength(2);
    expect(destination.requests).toHaveLength(0);
    expect(await job(first.rawKey)).toEqual({
      state: "ignored",
      failure_code: "copy_handled",
      outcome: "ignore",
    });
    expect(await mailState(first.rawKey)).toEqual({
      state: "done",
      actor: "owner:synthetic-owner",
    });
  });

  it("notifies a message once and leaves its copy open", async () => {
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO mail_state_start(id,start_at) VALUES(1,'2026-11-01T00:00:00.000Z')",
    ).run();
    await configure(artifact());
    const { first, second } = await copies();
    const destination = service("handled");
    const run = runtime({ "active-a": destination.binding });
    await dispatchRoutingSource(env, first.rawKey, run);
    // Hours later the message is still the same one.
    clock += 3 * 60 * 60_000;
    await dispatchRoutingSource(env, second.rawKey, run);
    expect(destination.requests).toHaveLength(1);
    expect(await job(second.rawKey)).toEqual({
      state: "ignored",
      failure_code: "copy_notified",
      outcome: "leave",
    });
    expect(await mailState(second.rawKey)).toBeNull();
  });

  it("sends one notification when two copies are routed at the same time", async () => {
    await configure(artifact());
    const { first, second } = await copies();
    const destination = service("handled");
    const run = runtime({ "active-a": destination.binding });
    let gates = 0;
    await dispatchRoutingSource(env, first.rawKey, {
      ...run,
      gateNotification: async () => {
        // The other copy is notified after this one looked for copies.
        if (++gates === 2) await dispatchRoutingSource(env, second.rawKey, run);
        return { outcome: "allow", evidenceCode: "synthetic_allowed" };
      },
    });
    expect(gates).toBe(2);
    expect(destination.requests).toHaveLength(1);
    expect(await job(first.rawKey)).toMatchObject({ state: "waiting" });
    await advance();
    await repairRoutingDispatch(env, run);
    expect(destination.requests).toHaveLength(1);
    expect(await job(first.rawKey)).toMatchObject({
      state: "ignored",
      failure_code: "copy_notified",
    });
    expect((await rows()).map((row) => [row.state, row.attempts]).toSorted()).toEqual([
      ["handled", 1],
      ["revoked", 0],
    ]);
  });

  it("is refused by the claim while the other copy is being sent", async () => {
    await configure(artifact());
    const { first, second } = await copies();
    const destination = service("handled");
    let gates = 0;
    await dispatchRoutingSource(env, first.rawKey, {
      ...runtime({ "active-a": destination.binding }),
      gateNotification: async () => {
        if (++gates === 2) {
          await routingSignals(env, second.rawKey, second.sha);
          await offer(second.rawKey, "action", "sending");
        }
        return { outcome: "allow", evidenceCode: "synthetic_allowed" };
      },
    });
    expect(gates).toBe(2);
    expect(destination.requests).toHaveLength(0);
    expect((await rows()).map((row) => [row.state, row.attempts]).toSorted()).toEqual([
      ["ready", 0],
      ["sending", 1],
    ]);
  });

  it.each([
    ["action", "retry"],
    ["action", "uncertain"],
    ["owner:synthetic-owner", "retry"],
    ["owner:synthetic-owner", "uncertain"],
  ])("waits at most 15 minutes for a copy whose %s offer is %s", async (lane, state) => {
    await configure(artifact());
    const { first, second } = await copies();
    await offer(first.rawKey, lane, state);
    const destination = service("handled");
    const run = runtime({ "active-a": destination.binding });
    await dispatchRoutingSource(env, second.rawKey, run);
    expect(destination.requests).toHaveLength(0);
    expect(await job(second.rawKey)).toEqual({
      state: "waiting",
      failure_code: "copy_pending",
      outcome: "notify",
    });
    clock += 15 * 60_000;
    await dispatchRoutingSource(env, second.rawKey, run);
    expect(destination.requests).toHaveLength(1);
    expect(await job(second.rawKey)).toMatchObject({ state: "complete", outcome: "notify" });
  });

  it("does not notify while a copy is being sent, however long ago it was received", async () => {
    await configure(artifact());
    const { first, second } = await copies();
    await offer(first.rawKey, "action", "sending");
    clock += 60 * 60_000;
    const destination = service("handled");
    await dispatchRoutingSource(env, second.rawKey, runtime({ "active-a": destination.binding }));
    expect(destination.requests).toHaveLength(0);
    expect(await job(second.rawKey)).toMatchObject({ failure_code: "copy_pending" });
  });

  it.each([
    ["was never sent", "action", "ready", 0, "synthetic"],
    [
      "has a result nothing looks up again",
      "owner:synthetic-owner",
      "uncertain",
      1,
      "synthetic",
      "reconciliation_exhausted",
    ],
    ["was given up", "action", "dead", 5, "synthetic"],
    ["was refused", "action", "rejected", 1, "synthetic"],
    ["was withdrawn", "action", "revoked", 1, "synthetic"],
    ["was declined by an owner", "owner:synthetic-owner", "not_applicable", 1, "synthetic"],
    ["only notified its failed extraction", "action", "accepted", 1, "mime-v1:failed"],
  ])(
    "notifies when the other copy %s",
    async (_name, lane, state, attempts, manifestKey, failure?: string) => {
      await configure(artifact());
      const { first, second } = await copies();
      await offer(first.rawKey, lane, state, attempts, manifestKey);
      if (failure)
        await env.MAIL_CATALOG.prepare("UPDATE routing_dispatch_outbox SET failure_code=?")
          .bind(failure)
          .run();
      const destination = service("handled");
      await dispatchRoutingSource(env, second.rawKey, runtime({ "active-a": destination.binding }));
      expect(destination.requests).toHaveLength(1);
    },
  );

  it.each([
    ["its sender is not authenticated", { authenticated: false }],
    ["its body is another one", { bodyHash: "YW5vdGhlci1ib2R5LWhhc2g=" }],
    ["its sender is another address", { from: "other@example.com" }],
  ])("notifies mail with the same Message-ID when %s", async (_name, options) => {
    await configure(artifact());
    const { first, second } = await copies(options);
    const destination = service("handled");
    const run = runtime({ "active-a": destination.binding });
    await dispatchRoutingSource(env, first.rawKey, run);
    await dispatchRoutingSource(env, second.rawKey, run);
    expect(destination.requests).toHaveLength(2);
  });

  it("lets no unauthenticated mail stand in for the message it imitates", async () => {
    await configure(artifact());
    const forged = await source(1, {
      ...atClock(),
      raw: copyRaw("first@example.net", { authenticated: false }),
    });
    const real = await source(2, { ...atClock(), raw: copyRaw("second@example.net") });
    const destination = service("handled");
    const run = runtime({ "active-a": destination.binding });
    await dispatchRoutingSource(env, forged.rawKey, run);
    await dispatchRoutingSource(env, real.rawKey, run);
    expect(destination.requests).toHaveLength(2);
  });

  it("notifies when this mail's identity cannot be written", async () => {
    await configure(artifact());
    const { first, second } = await copies();
    const destination = service("handled");
    const run = runtime({ "active-a": destination.binding });
    await dispatchRoutingSource(env, first.rawKey, run);
    const archive = new Proxy(env.MAIL_ARCHIVE, {
      get(target, property) {
        if (property === "get")
          return (key: string, options?: R2GetOptions) =>
            key === second.rawKey && options?.range
              ? Promise.reject(new Error("synthetic R2 outage"))
              : target.get(key, options);
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await dispatchRoutingSource({ ...env, MAIL_ARCHIVE: archive }, second.rawKey, run);
    expect(destination.requests).toHaveLength(2);
  });
});
