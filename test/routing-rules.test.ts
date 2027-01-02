import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import * as v from "valibot";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchMailTool, handleMcp } from "../src/mcp/mcp.ts";
import { toolOutputSchemas, toolSchemas } from "../src/mcp/mcp-schemas.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { dispatchDigest } from "../src/routing/plugin-offer.ts";
import { compileRuleSet } from "../src/routing/routing-dispatch-config.ts";
import { MATCH_FIELDS } from "../src/routing/routing-fields.ts";
import { compileShadowRouter } from "../src/routing/routing.ts";
import {
  explainRouting,
  listRoutingRules,
  routingRuleUsage,
  USAGE_SQL,
} from "../src/routing/routing-rules.ts";
import { clearRoutingConfiguration, storePolicy, storeRuleSet } from "./routing-store.ts";
import { insertSms } from "./synthetic-live-mail.ts";
import { loadRoutingPolicy } from "../src/routing/routing-policy.ts";
import { sha256Hex } from "../src/shared/model-request.ts";
import { recordSent } from "./sent-mail.ts";

// Synthetic rules only. The marker stands in for a private address in a rule body.
const SECRET = "rule-secret-marker@example.invalid";
const config = {
  schemaVersion: 1,
  adoptions: [],
  // In priority order, as the rule set rows return them, so the router hash of this
  // object is the stored set's.
  rules: [
    {
      id: "synthetic-alpha",
      priority: 10,
      match: 'subject.contains("alpha")',
      outcome: "notify",
      category: "notice",
      urgent: false,
      label: "Alpha notice",
    },
    { id: "synthetic-beta", priority: 20, match: 'subject.contains("beta")', outcome: "ignore" },
    { id: "synthetic-stale", priority: 30, match: `from == "${SECRET}"`, outcome: "ignore" },
  ],
  fallback: "unresolved",
};
const newerConfig = {
  ...config,
  rules: [
    { ...config.rules[0], match: 'subject.contains("alpha") || hasAttachments' },
    config.rules[1],
    { id: "synthetic-retired", priority: 40, match: "false", outcome: "notify" },
  ],
};
const routingPrincipal: MailPrincipal = {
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
const NOW = Date.parse("2026-11-22T12:00:00.000Z");
const ROUTING_TOOLS = ["list_routing_rules", "routing_rule_usage", "explain_routing"] as const;
const OWNER_MANIFEST = JSON.stringify({
  schemaVersion: 1,
  pluginId: "synthetic-owner",
  version: "3.1.0",
  protocol: "fumi-offer-v1",
  mode: "exclusive",
  inputFields: ["subject"],
  offerInputFields: ["subject", "signIn"],
  capabilities: ["offer"],
  match: 'subject.contains("owned")',
});
const ownedConfig = {
  ...config,
  adoptions: [{ pluginId: "synthetic-owner", ref: "owner", priority: 1, enabled: true }],
};

function artifact(routing: unknown = config, revision = 3) {
  return {
    revision,
    generation: 1,
    enabled: true,
    routing: {
      configJson: JSON.stringify(routing),
      manifests: routing === ownedConfig ? [{ json: OWNER_MANIFEST }] : [],
    },
  };
}
/** Store `routing` as rule set `revision`; with `activate`, the control row accepts it. */
async function configure(routing: unknown = config, revision = 3, activate = true) {
  const { configurationSha256 } = await compileRuleSet(
    await storeRuleSet(artifact(routing, revision)),
  );
  if (activate)
    await env.MAIL_CATALOG.prepare(
      `INSERT OR REPLACE INTO routing_dispatch_control(id,revision,generation,configuration_sha256,destination_sha256,accepting,paused)
      VALUES (1,?,1,?,'',1,0)`,
    )
      .bind(revision, configurationSha256)
      .run();
}
const routerHash = async (routing: unknown) =>
  (await compileShadowRouter(routing, [])).configurationSha256;

let serial = 0;
async function source(
  day: string,
  subject: string,
  options: { notify?: number; hour?: string; from?: string } = {},
) {
  serial++;
  const id = `00000000-0000-4000-8000-${String(serial).padStart(12, "0")}`;
  const rawKey = `ingest/${day}/${id}/raw.eml`;
  const metadata = {
    subject,
    from: { address: options.from ?? "sender@example.invalid" },
    to: [{ address: "recipient@example.invalid" }],
  };
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(`INSERT INTO archive_sources (
      source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,
      raw_sha256,observed_pass,observed_revision,notify_events)
      VALUES ('email_routing','ingress-v1',?,?,?,?,'present','missing',?,0,0,?)`).bind(
      id,
      rawKey,
      `${rawKey}.receipt`,
      `${day}T${options.hour ?? "09"}:00:00.000Z`,
      "a".repeat(64),
      options.notify ?? 1,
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
  return { rawKey, messageId: `mail_${id}` };
}
const day = (offset: number, from = NOW) =>
  new Date(from - offset * 86_400_000).toISOString().slice(0, 10);
const usage = (input: Partial<Parameters<typeof routingRuleUsage>[1]> = {}, now = NOW) =>
  routingRuleUsage(
    env,
    { window_days: 30, max_decisions: 2000, samples_per_rule: 3, ...input },
    now,
  );

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await clearRoutingConfiguration();
  await env.MAIL_CATALOG.batch(
    [
      "routing_classifications",
      "routing_dispatch_outbox",
      "plugin_deliveries",
      "routing_dispatch_jobs",
      "routing_dispatch_control",
      "processing_jobs",
      "mail_extractions",
      "archive_sources",
      "routing_auth_domains",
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
  // Rule bodies, addresses and expressions never reach logs.
  expect(JSON.stringify(logs)).not.toContain(SECRET);
  expect(JSON.stringify(logs)).not.toContain("subject.contains");
});

describe("routing rule tools authorization", () => {
  it("are hidden and denied without mail:routing, whatever other scopes are granted", async () => {
    for (const name of ROUTING_TOOLS)
      // oxlint-disable-next-line no-await-in-loop -- Each tool is checked independently.
      await expect(
        dispatchMailTool(
          name,
          name === "explain_routing" ? { message_id: "mail_x" } : {},
          env as never,
          reader,
          BASE,
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
    const names = await toolNames(reader);
    for (const name of ROUTING_TOOLS) expect(names).not.toContain(name);
  });

  it("are listed as read-only tools for a mail:routing principal", async () => {
    await configure();
    const client = await clientFor(routingPrincipal);
    try {
      const tools = (await client.listTools()).tools;
      for (const name of ROUTING_TOOLS)
        expect(tools.find((tool) => tool.name === name)?.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        });
      // The operator scope grants no mail tool.
      expect(tools.map((tool) => tool.name)).not.toContain("read_messages");
      const listed = await client.callTool({ name: "list_routing_rules", arguments: {} });
      expect(listed.isError).not.toBe(true);
      expect(listed.structuredContent).toMatchObject({ rule_set: { status: "configured", id: 3 } });
      const unknown = await client.callTool({
        name: "routing_rule_usage",
        arguments: { window_days: 91 },
      });
      expect(unknown).toMatchObject({ isError: true });
      const extra = await client.callTool({
        name: "list_routing_rules",
        arguments: { key: "config/other.json" },
      });
      expect(extra).toMatchObject({ isError: true });
    } finally {
      await client.close();
    }
  });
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
async function toolNames(principal: MailPrincipal) {
  const client = await clientFor(principal);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
}

describe("list_routing_rules", () => {
  it("reports absent configuration without inventing rules", async () => {
    const listed = await listRoutingRules(env);
    expect(v.is(toolOutputSchemas.list_routing_rules, listed)).toBe(true);
    expect(listed.rule_set).toMatchObject({
      status: "absent",
      id: null,
      rules: [],
      fallback: null,
      fallback_suppresses_push_only_rules: null,
      activated: null,
    });
    expect(listed.rule_sets).toEqual([]);
  });

  it("lists the newest rule set in evaluation order with its hash, history and state", async () => {
    await configure(config, 3);
    await configure(newerConfig, 4);
    const listed = await listRoutingRules(env);
    expect(v.is(toolOutputSchemas.list_routing_rules, listed)).toBe(true);
    expect(listed.rule_set).toMatchObject({
      status: "configured",
      id: 4,
      created_by: "service:synthetic-operator",
      operation: "import",
      generation: 1,
      enabled: true,
      activated: true,
      notify_received_after: null,
      configuration_sha256: await routerHash(newerConfig),
      fallback: "unresolved",
      fallback_suppresses_push_only_rules: false,
    });
    expect(listed.rule_set.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(listed.rule_set.rules.map((rule) => rule.id)).toEqual([
      "synthetic-alpha",
      "synthetic-beta",
      "synthetic-retired",
    ]);
    expect(listed.rule_set.rules[1]).toEqual({
      id: "synthetic-beta",
      priority: 20,
      match: 'subject.contains("beta")',
      outcome: "ignore",
      category: null,
      urgent: null,
      label: null,
      push: null,
      suppresses_push_only_rules: true,
      spam: null,
      expires_at: null,
      expired: false,
      added_at: null,
      changed_at: null,
    });
    expect(listed.rule_sets?.map((entry) => entry.id)).toEqual([4, 3]);
  });

  it("shows an older rule set by id, never as activated, and not_found for an unknown id", async () => {
    await configure(config, 3);
    await configure(newerConfig, 4);
    const older = await listRoutingRules(env, 3);
    expect(v.is(toolOutputSchemas.list_routing_rules, older)).toBe(true);
    expect(older.rule_set).toMatchObject({
      status: "configured",
      id: 3,
      activated: false,
      configuration_sha256: await routerHash(config),
    });
    expect(older.rule_set.rules[0]).toMatchObject({
      id: "synthetic-alpha",
      label: "Alpha notice",
      suppresses_push_only_rules: false,
    });
    // The newest set named by its id is the same set as without one.
    expect((await listRoutingRules(env, 4)).rule_set).toMatchObject({ id: 4, activated: true });
    const missing = await listRoutingRules(env, 9);
    expect(v.is(toolOutputSchemas.list_routing_rules, missing)).toBe(true);
    expect(missing.rule_set).toMatchObject({ status: "not_found", id: null, rules: [] });
    const viaTool = await dispatchMailTool(
      "list_routing_rules",
      { rule_set_id: 3 },
      env as never,
      routingPrincipal,
      BASE,
    );
    expect(viaTool).toMatchObject({ rule_set: { id: 3 } });
  });

  it("lists an owner named once with the version and fields of its pinned manifest", async () => {
    await configure(ownedConfig);
    const listed = await listRoutingRules(env);
    expect(v.is(toolOutputSchemas.list_routing_rules, listed)).toBe(true);
    expect(listed.rule_set.adoptions).toEqual([
      {
        plugin_id: "synthetic-owner",
        mode: "exclusive",
        version: "3.1.0",
        manifest_sha256: await dispatchDigest(OWNER_MANIFEST),
        enabled: true,
        priority: 1,
        input_fields: ["subject"],
      },
    ]);
  });

  it("lists an owner that reads any field a match may (#809)", async () => {
    const json = JSON.stringify({
      ...(JSON.parse(OWNER_MANIFEST) as object),
      inputFields: MATCH_FIELDS,
      offerInputFields: ["channel", "subject"],
    });
    const { routing, ...set } = artifact(ownedConfig);
    await storeRuleSet({ ...set, routing: { ...routing, manifests: [{ json }] } });
    const listed = await listRoutingRules(env);
    expect(v.is(toolOutputSchemas.list_routing_rules, listed)).toBe(true);
    expect(listed.rule_set.adoptions[0]!.input_fields).toEqual(MATCH_FIELDS);
  });

  it("does not report a rule set as activated before the control row accepts it", async () => {
    await configure(config, 3, false);
    expect((await listRoutingRules(env)).rule_set.activated).toBe(false);
  });

  it("reports unreadable configuration without echoing it", async () => {
    await configure();
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_rule_sets SET fallback=?,created_at=created_at+1",
    )
      .bind(SECRET)
      .run();
    for (const id of [undefined, 3]) {
      // oxlint-disable-next-line no-await-in-loop -- Each read is checked independently.
      const listed = await listRoutingRules(env, id);
      expect(v.is(toolOutputSchemas.list_routing_rules, listed)).toBe(true);
      expect(listed.rule_set).toMatchObject({ status: "unreadable", configuration_sha256: null });
      expect(JSON.stringify(listed)).not.toContain(SECRET);
    }
  });

  it("reports storage failures as unavailable, distinct from invalid configuration", async () => {
    await configure();
    const failing = (table: string) => {
      const catalog = {
        prepare: (sql: string) => {
          if (sql.includes(table)) throw new Error("synthetic D1 outage");
          return env.MAIL_CATALOG.prepare(sql);
        },
        batch: (statements: D1PreparedStatement[]) => env.MAIL_CATALOG.batch(statements),
        withSession: () => catalog,
      };
      return { ...env, MAIL_CATALOG: catalog as unknown as D1Database };
    };
    // A D1 failure reading the rule set is unavailable, not unreadable.
    const listed = await listRoutingRules(failing("routing_rule_sets"));
    expect(v.is(toolOutputSchemas.list_routing_rules, listed)).toBe(true);
    expect(listed).toMatchObject({
      rule_set: { status: "unavailable", rules: [], id: null },
      rule_sets: null,
    });
    const report = await routingRuleUsage(failing("routing_rule_sets"), {
      window_days: 1,
      max_decisions: 10,
      samples_per_rule: 0,
    });
    expect(v.is(toolOutputSchemas.routing_rule_usage, report)).toBe(true);
    expect(report).toMatchObject({ status: "unavailable", configuration_sha256: null });
    // An unreadable activation state leaves the rule set readable, without a claim.
    const partial = await listRoutingRules(failing("routing_dispatch_control"));
    expect(partial.rule_set).toMatchObject({ status: "configured", activated: null });
  });
});

describe("routing_rule_usage", () => {
  it("lists a push-only rule without counting it as unmatched", async () => {
    await configure({
      ...config,
      rules: [{ id: "synthetic-code", priority: 1, match: "hasCode", push: true }, ...config.rules],
    });
    await source(day(0), "alpha today", { hour: "08" });
    const report = await usage({});
    expect(report.evaluation.rules).toContainEqual(
      expect.objectContaining({ rule_id: "synthetic-code", matches: 0 }),
    );
    expect(report.evaluation.unmatched_rule_ids).not.toContain("synthetic-code");
    expect(report.evaluation.unmatched_rule_ids).toContain("synthetic-stale");
  });

  it("counts an expiring rule only for mail received before its expiry (fumi#500)", async () => {
    const expiresAt = `${day(0)}T10:00:00.000Z`;
    await configure({
      ...config,
      rules: [
        { ...config.rules[1], priority: 5, match: 'subject.contains("alpha")', expiresAt },
        config.rules[0],
      ],
    });
    const before = await source(day(0), "alpha before", { hour: "09" });
    const at = await source(day(0), "alpha at", { hour: "10" });
    const report = await usage({});
    expect(v.is(toolOutputSchemas.routing_rule_usage, report)).toBe(true);
    expect(report.evaluation.rules).toContainEqual(
      expect.objectContaining({
        rule_id: "synthetic-beta",
        sample_message_ids: [before.messageId],
      }),
    );
    expect(report.evaluation.rules).toContainEqual(
      expect.objectContaining({ rule_id: "synthetic-alpha", sample_message_ids: [at.messageId] }),
    );
  });

  it("counts matches per rule over a UTC-day window with times, samples and unmatched rules", async () => {
    await configure();
    const today = await source(day(0), "alpha today", { hour: "08" });
    const later = await source(day(0), "alpha later", { hour: "11" });
    const tenDays = await source(day(10), "alpha old");
    await source(day(5), "beta notice");
    await source(day(40), "beta outside");
    await source(day(1), "neither");
    await source(day(1), "alpha historical", { notify: 0 });

    const report = await usage({ samples_per_rule: 2 });
    expect(v.is(toolOutputSchemas.routing_rule_usage, report)).toBe(true);
    expect(report).toMatchObject({
      rule_set_id: 3,
      status: "configured",
      configuration_sha256: await routerHash(config),
    });
    expect(report.window).toEqual({
      days: 30,
      start: `${day(29)}T00:00:00.000Z`,
      end: new Date(NOW).toISOString(),
    });
    expect(report.evaluation).toMatchObject({
      source: "mail_extractions",
      scanned: 5,
      truncated: false,
      default_outcome: "unresolved",
      default_matches: 1,
      not_evaluated: [],
      unmatched_rule_ids: ["synthetic-stale"],
      unmatched_covers_window: true,
      oldest_scanned_received_at: `${day(10)}T09:00:00.000Z`,
    });
    expect(report.evaluation.rules).toEqual([
      {
        rule_id: "synthetic-alpha",
        matches: 3,
        first_matched_at: `${day(10)}T09:00:00.000Z`,
        last_matched_at: `${day(0)}T11:00:00.000Z`,
        sample_message_ids: [later.messageId, today.messageId],
      },
      {
        rule_id: "synthetic-beta",
        matches: 1,
        first_matched_at: `${day(5)}T09:00:00.000Z`,
        last_matched_at: `${day(5)}T09:00:00.000Z`,
        sample_message_ids: [expect.stringMatching(/^mail_/)],
      },
      {
        rule_id: "synthetic-stale",
        matches: 0,
        first_matched_at: null,
        last_matched_at: null,
        sample_message_ids: [],
      },
    ]);
    expect(report.evaluation.rules[0]?.sample_message_ids).not.toContain(tenDays.messageId);

    const wide = await usage({ window_days: 60, samples_per_rule: 0 });
    expect(wide.evaluation.rules.find((rule) => rule.rule_id === "synthetic-beta")).toMatchObject({
      matches: 2,
      first_matched_at: `${day(40)}T09:00:00.000Z`,
      sample_message_ids: [],
    });
    const narrow = await usage({ window_days: 1 });
    expect(narrow.evaluation.rules.map((rule) => rule.matches)).toEqual([2, 0, 0]);
    expect(narrow.evaluation.unmatched_rule_ids).toEqual(["synthetic-beta", "synthetic-stale"]);
  });

  it("reports truncation at the row cap, scanning the newest days first", async () => {
    await configure();
    await source(day(0), "alpha newest");
    await source(day(2), "beta middle");
    await source(day(4), "alpha oldest");
    const report = await usage({ max_decisions: 2 });
    expect(report.evaluation).toMatchObject({
      max_rows: 2,
      scanned: 2,
      truncated: true,
      oldest_scanned_received_at: `${day(2)}T09:00:00.000Z`,
      unmatched_covers_window: false,
    });
    expect(report.evaluation.rules.map((rule) => rule.matches)).toEqual([1, 1, 0]);
  });

  it("does not claim the window is covered while mail waits for its extraction", async () => {
    await configure();
    await source(day(0), "alpha");
    const waiting = await source(day(1), "beta waiting");
    const replaced = await source(day(1), "beta replaced");
    const retried = await source(day(1), "beta retried");
    const failed = await source(day(2), "beta failed");
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(waiting.rawKey),
      // New bytes under the same key: the old extraction no longer describes the mail.
      env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_sha256=? WHERE raw_key=?").bind(
        "e".repeat(64),
        replaced.rawKey,
      ),
      // A blocked extraction whose job was retried: the retry may still complete it.
      env.MAIL_CATALOG.prepare(
        "UPDATE mail_extractions SET status='blocked',failure_code='input_too_large' WHERE raw_key IN (?,?)",
      ).bind(retried.rawKey, failed.rawKey),
      processingJob(retried.rawKey, "pending"),
      // A failed job without a complete current extraction: dispatch notifies a failure.
      processingJob(failed.rawKey, "failed"),
      env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(failed.rawKey),
    ]);
    const lagging = await usage();
    expect(v.is(toolOutputSchemas.routing_rule_usage, lagging)).toBe(true);
    expect(lagging.evaluation).toMatchObject({
      scanned: 5,
      truncated: false,
      not_evaluated: [
        { reason: "extraction_pending", count: 3 },
        { reason: "processing_failed", count: 1 },
      ],
      unmatched_covers_window: false,
    });
    // The mail that matches synthetic-beta is not extracted yet.
    expect(lagging.evaluation.unmatched_rule_ids).toContain("synthetic-beta");
    // Mail whose processing failed cannot match a rule (dispatch notifies it as a
    // failure), so it does not hold coverage back.
    await env.MAIL_CATALOG.prepare("DELETE FROM archive_sources WHERE raw_key IN (?,?,?)")
      .bind(waiting.rawKey, replaced.rawKey, retried.rawKey)
      .run();
    expect((await usage()).evaluation).toMatchObject({
      scanned: 2,
      unmatched_covers_window: true,
      unmatched_rule_ids: ["synthetic-beta", "synthetic-stale"],
    });
    // A failed job whose retry completed the extraction is evaluated as usual.
    const recovered = await source(day(3), "beta recovered");
    await processingJob(recovered.rawKey, "failed").run();
    expect((await usage()).evaluation).toMatchObject({
      scanned: 3,
      not_evaluated: [{ reason: "processing_failed", count: 1 }],
      unmatched_rule_ids: ["synthetic-stale"],
    });
  });

  it("evaluates an authDomain rule only on mail whose domain routing has read (ADR 0017 item 9)", async () => {
    const byDomain = {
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
    };
    await configure(byDomain);
    const read = await source(day(0), "read");
    const other = await source(day(0), "other domain");
    await source(day(0), "unread");
    // A row for other bytes than the archived ones does not count.
    const stale = await source(day(0), "stale");
    await env.MAIL_CATALOG.batch(
      [
        [read.rawKey, "a".repeat(64), "example.com"],
        [other.rawKey, "a".repeat(64), ""],
        [stale.rawKey, "f".repeat(64), "example.com"],
      ].map(([rawKey, sha, domain]) =>
        env.MAIL_CATALOG.prepare(
          "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,checked_at) VALUES(?,?,?,'pass',0)",
        ).bind(rawKey, sha, domain),
      ),
    );
    // An original usage can read, decided before the rule existed: read and stored here.
    const fillable = await source(day(0), "fillable");
    const raw = [
      "Received: from mail.example.com (192.0.2.1) by cloudflare-email.net (cloudflare) id x for <me@example.net>; Sat, 12 Dec 2026 00:00:00 +0000",
      "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com header.s=s1 header.b=AAAAAAAA; dmarc=pass header.from=example.com policy.dmarc=reject; spf=pass smtp.mailfrom=bounce@example.com",
      "X-CF-SpamH-Score: 1",
      "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=example.com; s=s1; h=from:to:subject; bh=AAAA; b=AAAA",
      "From: Example <no-reply@example.com>",
      "To: me@example.net",
      "Subject: Synthetic",
      "",
      "Body",
      "",
    ].join("\r\n");
    const rawSha = await dispatchDigest(raw);
    await env.MAIL_ARCHIVE.put(fillable.rawKey, raw, { sha256: rawSha });
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_sha256=? WHERE raw_key=?").bind(
        rawSha,
        fillable.rawKey,
      ),
      env.MAIL_CATALOG.prepare("UPDATE mail_extractions SET raw_sha256=? WHERE raw_key=?").bind(
        rawSha,
        fillable.rawKey,
      ),
    ]);
    const report = await usage();
    expect(v.is(toolOutputSchemas.routing_rule_usage, report)).toBe(true);
    expect(report.evaluation).toMatchObject({
      scanned: 5,
      default_matches: 1,
      // No original to read for these two.
      not_evaluated: [{ reason: "auth_domain_unread", count: 2 }],
      unmatched_covers_window: false,
    });
    expect(report.evaluation.rules).toMatchObject([{ rule_id: "synthetic-domain", matches: 2 }]);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT auth_domain,dmarc,spam_score FROM routing_auth_domains WHERE raw_key=? AND raw_sha256=?",
      )
        .bind(fillable.rawKey, rawSha)
        .first(),
    ).toEqual({ auth_domain: "example.com", dmarc: "pass", spam_score: 1 });
  });

  it("evaluates a rule on what fumi read in the mail, and counts mail it never read for it (#809)", async () => {
    await configure({
      schemaVersion: 1,
      adoptions: [],
      rules: [{ id: "synthetic-code", priority: 1, match: "hasCode", outcome: "leave" }],
      fallback: "unresolved",
    });
    const values = { code: 1, none: 0, unread: null };
    await Promise.all(
      Object.entries(values).map(async ([name, hasCode]) => {
        const { rawKey } = await source(day(0), name);
        await env.MAIL_CATALOG.prepare(
          "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,checked_at,has_code) VALUES(?,?,'','',0,?)",
        )
          .bind(rawKey, "a".repeat(64), hasCode)
          .run();
      }),
    );
    // The body of the third is stored: it is read here and counted.
    const report = await usage();
    expect(report.evaluation.rules).toMatchObject([{ rule_id: "synthetic-code", matches: 1 }]);
    expect(
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT count(*) AS n FROM routing_auth_domains WHERE has_code IS NULL",
        ).first<{ n: number }>()
      )?.n,
    ).toBe(0);
  });

  it("finds the mail that answers sent mail, also when routing never asked (#815)", async () => {
    await configure({
      schemaVersion: 1,
      adoptions: [],
      rules: [{ id: "synthetic-answer", priority: 1, match: "answersSentMail", outcome: "leave" }],
      fallback: "unresolved",
    });
    await recordSent("<sent@owner.invalid>", "support@example.com");
    const made = {
      answer: ["example.com", "<sent@owner.invalid>"],
      stranger: ["stranger.invalid", "<sent@owner.invalid>"],
      unauthenticated: ["", "<sent@owner.invalid>"],
      first: ["example.com", null],
    } as const;
    await Promise.all(
      Object.entries(made).map(async ([name, [domain, inReplyTo]]) => {
        const { rawKey } = await source(day(0), name);
        await env.MAIL_CATALOG.batch([
          env.MAIL_CATALOG.prepare(
            "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,checked_at) VALUES(?,?,?,'',0)",
          ).bind(rawKey, "a".repeat(64), domain),
          env.MAIL_CATALOG.prepare(
            "UPDATE mail_extractions SET metadata_json=json_set(metadata_json,'$.inReplyTo',?) WHERE raw_key=?",
          ).bind(inReplyTo, rawKey),
        ]);
      }),
    );
    const { evaluation } = await usage();
    expect(evaluation).toMatchObject({ scanned: 4, default_matches: 3, not_evaluated: [] });
    expect(evaluation.rules).toMatchObject([{ rule_id: "synthetic-answer", matches: 1 }]);
  });

  it("evaluates the requested rule set, newest or older, on the same mail", async () => {
    await configure(config, 3);
    await configure(newerConfig, 4);
    const attached = await source(day(0), "neither");
    await env.MAIL_CATALOG.prepare("UPDATE mail_extractions SET attachment_count=1 WHERE raw_key=?")
      .bind(attached.rawKey)
      .run();
    const newest = await usage();
    expect(newest).toMatchObject({
      rule_set_id: 4,
      configuration_sha256: await routerHash(newerConfig),
    });
    // The newer alpha rule also matches mail with an attachment.
    expect(newest.evaluation.rules.map((rule) => [rule.rule_id, rule.matches])).toEqual([
      ["synthetic-alpha", 1],
      ["synthetic-beta", 0],
      ["synthetic-retired", 0],
    ]);
    const older = await usage({ rule_set_id: 3 });
    expect(older).toMatchObject({ rule_set_id: 3, configuration_sha256: await routerHash(config) });
    expect(older.evaluation).toMatchObject({ default_matches: 1, unmatched_covers_window: true });
    expect(older.evaluation.unmatched_rule_ids).toEqual([
      "synthetic-alpha",
      "synthetic-beta",
      "synthetic-stale",
    ]);
    const missing = await usage({ rule_set_id: 9 });
    expect(v.is(toolOutputSchemas.routing_rule_usage, missing)).toBe(true);
    expect(missing).toMatchObject({
      rule_set_id: null,
      status: "not_found",
      evaluation: { scanned: 0, rules: [], unmatched_covers_window: false },
    });
  });

  it("counts mail it cannot evaluate, plugin candidates, classifier outcomes and dispatch states", async () => {
    await configure(ownedConfig);
    const a = await source(day(0), "owned");
    const b = await source(day(1), "two");
    const c = await source(day(2), "three");
    const d = await source(day(3), "four");
    // A raw object that is gone is not live mail that can notify: it is not scanned.
    const gone = await source(day(3), "alpha gone");
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(
        "UPDATE mail_extractions SET status='blocked',failure_code='input_too_large' WHERE raw_key=?",
      ).bind(b.rawKey),
      env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(c.rawKey),
      env.MAIL_CATALOG.prepare("UPDATE mail_extractions SET metadata_json=? WHERE raw_key=?").bind(
        JSON.stringify({ injected: SECRET }),
        d.rawKey,
      ),
      env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET raw_state='missing' WHERE raw_key=?",
      ).bind(gone.rawKey),
    ]);
    const classification = (
      rawKey: string,
      state: string,
      failure: string | null,
      result: unknown,
    ) =>
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_classifications(raw_key,policy_sha256,source_sha256,
        manifest_key,state,result_json,failure_code,updated_at) VALUES (?,?,?,?,?,?,?,?)`).bind(
        rawKey,
        "b".repeat(64),
        "a".repeat(64),
        `${rawKey}.manifest`,
        state,
        JSON.stringify(result),
        failure,
        NOW,
      );
    await env.MAIL_CATALOG.batch([
      classification(a.rawKey, "complete", null, {
        outcome: "notify",
        category: "billing",
        urgent: false,
        evidenceCode: "model_action_required",
      }),
      classification(b.rawKey, "complete", null, {
        outcome: "notify",
        category: "billing",
        urgent: true,
        evidenceCode: "model_action_required",
      }),
      classification(c.rawKey, "held", "model_invalid_or_unavailable", {
        outcome: "unknown",
        category: null,
        urgent: false,
        evidenceCode: "model_invalid_or_unavailable",
      }),
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,
        revision,state,failure_code,updated_at) VALUES (?,?,1,3,'held','notification_not_configured',?),
        (?,?,1,3,'complete',NULL,?)`).bind(
        a.rawKey,
        "a".repeat(64),
        NOW,
        b.rawKey,
        "a".repeat(64),
        NOW,
      ),
      offer(b.rawKey, "owner:synthetic-owner", "handled", { input: { subject: SECRET } }),
      notification(a.rawKey, "pending"),
      processingJob(b.rawKey, "failed"),
    ]);
    const report = await usage();
    expect(v.is(toolOutputSchemas.routing_rule_usage, report)).toBe(true);
    expect(report.evaluation).toMatchObject({
      scanned: 4,
      default_matches: 1,
      not_evaluated: [
        { reason: "extraction_pending", count: 1 },
        { reason: "invalid_metadata", count: 1 },
        { reason: "processing_failed", count: 1 },
      ],
      plugin_candidates: [{ plugin_id: "synthetic-owner", mode: "exclusive", count: 1 }],
    });
    expect(report.classifier).toMatchObject({
      scanned: 3,
      truncated: false,
      outcomes: [
        {
          state: "complete",
          outcome: "notify",
          category: "billing",
          evidence_code: "model_action_required",
          count: 2,
        },
        {
          state: "held",
          outcome: "unknown",
          category: null,
          evidence_code: "model_invalid_or_unavailable",
          count: 1,
        },
      ],
    });
    expect(report.dispatch).toMatchObject({
      scanned_jobs: 2,
      jobs: [
        { state: "complete", reason: null, count: 1 },
        { state: "held", reason: "notification_not_configured", count: 1 },
      ],
      offers: [{ lane: "owner:synthetic-owner", state: "handled", count: 1 }],
      scanned_deliveries: 1,
      deliveries_truncated: false,
      deliveries: [{ plugin_id: "tayori-webhook", state: "pending", count: 1 }],
    });
    expect(JSON.stringify(report)).not.toContain(SECRET);
    const capped = await usage({ max_decisions: 1 });
    expect(capped.classifier).toMatchObject({ scanned: 1, truncated: true });
    expect(capped.dispatch).toMatchObject({ scanned_jobs: 1, jobs_truncated: true });
  });

  it("returns a schema-valid report through MCP with the default window", async () => {
    await configure();
    await source(day(0, Date.now()), "alpha now");
    const result = await dispatchMailTool(
      "routing_rule_usage",
      {},
      env as never,
      routingPrincipal,
      BASE,
    );
    expect(v.is(toolOutputSchemas.routing_rule_usage, result)).toBe(true);
    expect(result).toMatchObject({
      window: { days: 30 },
      evaluation: { max_rows: 2000, scanned: 1 },
    });
    expect(v.parse(toolSchemas.routing_rule_usage, {})).toEqual({
      window_days: 30,
      max_decisions: 2000,
      samples_per_rule: 3,
    });
  });

  it("scans every source through an index range without a sort", async () => {
    for (const [name, sql] of Object.entries(USAGE_SQL)) {
      // oxlint-disable-next-line no-await-in-loop -- One plan per query.
      const rows = await env.MAIL_CATALOG.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind("a", "b", 1)
        .all<{ detail: string }>();
      const plan = rows.results.map((row) => row.detail);
      expect(plan[0], name).toMatch(
        /^SEARCH \S+ USING (COVERING )?INDEX \S+ \(raw_key>\? AND raw_key<\?\)$/,
      );
      expect(plan.join("\n"), name).not.toMatch(/TEMP B-TREE|SCAN/);
    }
  });
});

/** The `mime-v1` processing job of `rawKey` in `state`. */
function processingJob(rawKey: string, state: "pending" | "failed") {
  return env.MAIL_CATALOG.prepare(`INSERT INTO processing_jobs(raw_key,pipeline_version,attempt,
    instance_id,state,created_at,updated_at,next_check_at,failure_code)
    VALUES (?,'mime-v1',1,?,?,0,0,0,?)`).bind(
    rawKey,
    crypto.randomUUID(),
    state,
    state === "failed" ? "workflow_failed" : null,
  );
}

function offer(rawKey: string, lane: string, state: string, payload: unknown) {
  return env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,
    generation,source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,
    request_sha256,grant_fields_json,state,created_at,updated_at)
    VALUES (?,?,?,3,1,?,1,?,'synthetic-target','{}',?,?,'[]',?,?,?)`).bind(
    crypto.randomUUID(),
    rawKey,
    lane,
    "a".repeat(64),
    `${rawKey}.manifest`,
    JSON.stringify(payload),
    "d".repeat(64),
    state,
    NOW,
    NOW,
  );
}

/** The delivery of a source's notification, decided by a static rule. */
function notification(rawKey: string, state: string, ruleId: string | null = null, attempts = 1) {
  return env.MAIL_CATALOG.prepare(`INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,
    rule_set_id,state,attempts,next_attempt_at,result_json,created_at,updated_at)
    VALUES (?,?,?,'tayori-webhook',3,?,?,0,?,?,?)`).bind(
    crypto.randomUUID(),
    rawKey,
    "a".repeat(64),
    state,
    attempts,
    JSON.stringify({ category: "notice", urgent: false, evidenceCode: "static_rule", ruleId }),
    NOW,
    NOW,
  );
}

describe("explain_routing", () => {
  it("rejects unknown and malformed message IDs with closed errors", async () => {
    await expect(explainRouting(env, "mail_missing")).rejects.toMatchObject({
      code: "message_not_found",
    });
    await expect(
      dispatchMailTool(
        "explain_routing",
        { message_id: "sent_x" },
        env as never,
        routingPrincipal,
        BASE,
      ),
    ).rejects.toMatchObject({ code: "invalid_arguments" });
  });

  it("reports not_evaluated for a message without a dispatch job", async () => {
    await configure();
    const message = await source(day(0), "alpha");
    const explained = await explainRouting(env, message.messageId);
    expect(v.is(toolOutputSchemas.explain_routing, explained)).toBe(true);
    expect(explained).toMatchObject({
      provenance: "live",
      decided_by: { kind: "not_evaluated", revision: null },
      dispatch: { job: null, offers: [], deliveries: [] },
      classifications: [],
    });
    const historical = await source(day(0), "alpha", { notify: 0 });
    expect((await explainRouting(env, historical.messageId)).provenance).toBe("historical");
  });

  it("lists the expiring rules of the deciding rule set and whether each applied (fumi#500)", async () => {
    const expiresAt = `${day(0)}T10:00:00.000Z`;
    await configure({ ...config, rules: [{ ...config.rules[1], expiresAt }, config.rules[0]] });
    const before = await source(day(0), "beta before", { hour: "09" });
    const after = await source(day(0), "beta after", { hour: "11" });
    const withoutJob = await explainRouting(env, before.messageId);
    expect(withoutJob.expiring_rules).toBeNull();
    await env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,
        revision,state,failure_code,updated_at) VALUES (?,?,1,3,'complete',NULL,?),(?,?,1,3,'complete',NULL,?)`)
      .bind(before.rawKey, "a".repeat(64), NOW, after.rawKey, "a".repeat(64), NOW)
      .run();
    const applied = await explainRouting(env, before.messageId);
    expect(v.is(toolOutputSchemas.explain_routing, applied)).toBe(true);
    expect(applied.expiring_rules).toEqual([
      { rule_id: "synthetic-beta", expires_at: expiresAt, applied: true },
    ]);
    expect((await explainRouting(env, after.messageId)).expiring_rules).toEqual([
      { rule_id: "synthetic-beta", expires_at: expiresAt, applied: false },
    ]);
  });

  it("lists the expiring sender notes of the newest policy that classified the mail (fumi#500)", async () => {
    await configure();
    const expiresAt = `${day(0)}T10:00:00.000Z`;
    const note = { id: "synthetic-news", field: "from", value: "a@example.invalid", text: "N." };
    await storePolicy({
      schemaVersion: 1,
      enabled: true,
      provider: "anthropic",
      model: "claude-haiku-5-5",
      instructions: "Synthetic instructions.",
      maxCallsPerDay: 10,
      minimumConfidence: 0.65,
      allowModelIgnore: false,
      senderNotes: [
        { ...note, ignore: [], expiresAt },
        { ...note, id: "synthetic-forever", ignore: [] },
      ],
    });
    const loaded = (await loadRoutingPolicy(env))!;
    const sha = await sha256Hex(loaded.input.bytes);
    const classify = async (message: { rawKey: string }, policySha: string) =>
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_classifications(raw_key,policy_sha256,source_sha256,
        manifest_key,state,result_json,updated_at) VALUES (?,?,?,?,'complete',?,?)`)
        .bind(
          message.rawKey,
          policySha,
          "a".repeat(64),
          `${message.rawKey}.manifest`,
          JSON.stringify({
            outcome: "leave",
            category: null,
            urgent: false,
            evidenceCode: "model_uncertain",
          }),
          NOW,
        )
        .run();
    const before = await source(day(0), "before", { hour: "09" });
    const after = await source(day(0), "after", { hour: "10" });
    const older = await source(day(0), "older", { hour: "09" });
    await classify(before, sha);
    await classify(after, sha);
    await classify(older, "b".repeat(64));
    const explained = await explainRouting(env, before.messageId);
    expect(v.is(toolOutputSchemas.explain_routing, explained)).toBe(true);
    expect(explained.expiring_sender_notes).toEqual([
      { note_id: "synthetic-news", expires_at: expiresAt, applied: true },
    ]);
    expect((await explainRouting(env, after.messageId)).expiring_sender_notes).toEqual([
      { note_id: "synthetic-news", expires_at: expiresAt, applied: false },
    ]);
    // Classified under another policy, or not classified: unknown.
    expect((await explainRouting(env, older.messageId)).expiring_sender_notes).toBeNull();
    const unclassified = await source(day(0), "unclassified");
    expect((await explainRouting(env, unclassified.messageId)).expiring_sender_notes).toBeNull();
  });

  it("names no rule for a static-rule decision stored without one", async () => {
    await configure();
    const message = await source(day(0), "alpha");
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,
        revision,state,failure_code,updated_at) VALUES (?,?,1,3,'complete',NULL,?)`).bind(
        message.rawKey,
        "a".repeat(64),
        NOW,
      ),
      notification(message.rawKey, "handled"),
    ]);
    const explained = await explainRouting(env, message.messageId);
    expect(v.is(toolOutputSchemas.explain_routing, explained)).toBe(true);
    // Decided before dispatch stored the rule: the rules are not evaluated again.
    expect(explained.decided_by).toEqual({
      kind: "rule_or_default",
      plugin_id: null,
      rule_id: null,
      outcome: "notify",
      category: "notice",
      evidence_code: "static_rule",
      revision: 3,
    });
  });
  it("reports the rule dispatch stored with its decision, and each lane's attempts and manifest", async () => {
    await configure();
    const notified = await source(day(0), "notified");
    const quiet = await source(day(0), "quiet");
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,
        revision,state,failure_code,rule_id,outcome,updated_at) VALUES (?,?,1,2,'complete',NULL,NULL,'notify',?),(?,?,1,2,'ignored','static_rule','synthetic-beta','ignore',?)`).bind(
        notified.rawKey,
        "a".repeat(64),
        NOW,
        quiet.rawKey,
        "a".repeat(64),
        NOW,
      ),
      notification(notified.rawKey, "handled", "synthetic-alpha", 2),
      offer(notified.rawKey, "owner:synthetic-owner", "not_applicable", {
        pluginId: "synthetic-owner",
        manifestVersion: "2.1.0",
        input: { subject: SECRET },
      }),
    ]);
    // The stored rule decides, under an older revision too.
    const explained = await explainRouting(env, notified.messageId);
    expect(v.is(toolOutputSchemas.explain_routing, explained)).toBe(true);
    expect(explained.decided_by).toEqual({
      kind: "rule",
      plugin_id: null,
      rule_id: "synthetic-alpha",
      outcome: "notify",
      category: "notice",
      evidence_code: "static_rule",
      revision: 2,
    });
    expect(explained.dispatch.offers).toEqual([
      expect.objectContaining({
        lane: "owner:synthetic-owner",
        attempts: 0,
        manifest_version: "2.1.0",
      }),
    ]);
    expect(explained.dispatch.deliveries).toEqual([
      {
        plugin_id: "tayori-webhook",
        state: "handled",
        failure_code: null,
        attempts: 2,
        revision: 3,
        category: "notice",
        urgent: false,
        evidence_code: "static_rule",
        rule_id: "synthetic-alpha",
        updated_at: new Date(NOW).toISOString(),
      },
    ]);
    // A malformed stored ID reads as missing.
    await env.MAIL_CATALOG.prepare(
      "UPDATE plugin_deliveries SET result_json=json_set(result_json,'$.ruleId','Not An ID')",
    ).run();
    expect((await explainRouting(env, notified.messageId)).dispatch.deliveries).toEqual([
      expect.objectContaining({ rule_id: null }),
    ]);
    expect(JSON.stringify(explained)).not.toContain(SECRET);
    const ignored = await explainRouting(env, quiet.messageId);
    expect(v.is(toolOutputSchemas.explain_routing, ignored)).toBe(true);
    expect(ignored.dispatch.job).toMatchObject({ state: "ignored", rule_id: "synthetic-beta" });
    expect(ignored.decided_by).toMatchObject({
      kind: "rule",
      rule_id: "synthetic-beta",
      outcome: "ignore",
    });
  });

  it("explains a notification withdrawn for a copy of the message by the job, not by its delivery", async () => {
    const copy = await source(day(0), "copy");
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,
        revision,state,failure_code,outcome,updated_at) VALUES (?,?,1,3,'ignored','copy_notified','leave',?)`).bind(
        copy.rawKey,
        "a".repeat(64),
        NOW,
      ),
      notification(copy.rawKey, "not_applicable"),
    ]);
    expect((await explainRouting(env, copy.messageId)).decided_by).toMatchObject({
      kind: "unresolved",
      outcome: "leave",
      evidence_code: "copy_notified",
    });
  });

  it("explains plugin claims and classifier outcomes without returning granted mail input", async () => {
    const owned = await source(day(0), "owned");
    const classified = await source(day(0), "classified");
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,
        revision,state,failure_code,outcome,updated_at) VALUES (?,?,1,3,'complete',NULL,NULL,?),(?,?,1,3,'ignored','model_policy_exclusion','leave',?)`).bind(
        owned.rawKey,
        "a".repeat(64),
        NOW,
        classified.rawKey,
        "a".repeat(64),
        NOW,
      ),
      offer(owned.rawKey, "owner:synthetic-owner", "handled", {
        input: { subject: SECRET, text: SECRET },
      }),
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_classifications(raw_key,policy_sha256,source_sha256,
        manifest_key,state,result_json,updated_at) VALUES (?,?,?,?,'complete',?,?)`).bind(
        classified.rawKey,
        "b".repeat(64),
        "a".repeat(64),
        `${classified.rawKey}.manifest`,
        JSON.stringify({
          outcome: "leave",
          category: null,
          urgent: false,
          evidenceCode: "model_policy_exclusion",
        }),
        NOW,
      ),
    ]);
    const plugin = await explainRouting(env, owned.messageId);
    expect(plugin.decided_by).toMatchObject({
      kind: "plugin",
      plugin_id: "synthetic-owner",
      revision: 3,
    });
    expect(JSON.stringify(plugin)).not.toContain(SECRET);
    const model = await dispatchMailTool(
      "explain_routing",
      { message_id: classified.messageId },
      env as never,
      routingPrincipal,
      BASE,
    );
    expect(v.is(toolOutputSchemas.explain_routing, model)).toBe(true);
    expect(model).toMatchObject({
      decided_by: {
        kind: "classifier",
        outcome: "leave",
        evidence_code: "model_policy_exclusion",
      },
      classifications: [{ state: "complete", outcome: "leave", category: null }],
    });
  });

  it("explains an SMS as a mail", async () => {
    await configure();
    const [classified, waiting] = await insertSms(env.MAIL_CATALOG, [
      { at: `${day(0)}T09:00:00.000Z`, body: SECRET, sender: SECRET },
      { at: `${day(0)}T09:01:00.000Z` },
    ]);
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,
        revision,state,failure_code,outcome,spam,updated_at) VALUES (?,?,0,3,'complete','model_spam','leave',1,?)`).bind(
        classified!.rawKey,
        "a".repeat(64),
        NOW,
      ),
      offer(classified!.rawKey, "owner:synthetic-owner", "not_applicable", {
        manifestVersion: "2.1.0",
        input: { text: SECRET },
      }),
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_classifications(raw_key,policy_sha256,source_sha256,
        manifest_key,state,result_json,updated_at) VALUES (?,?,?,'sms-v1','complete',?,?)`).bind(
        classified!.rawKey,
        "b".repeat(64),
        "a".repeat(64),
        JSON.stringify({
          outcome: "leave",
          category: null,
          urgent: false,
          evidenceCode: "model_spam",
        }),
        NOW,
      ),
    ]);
    const explain = (id: string, principal: MailPrincipal = routingPrincipal) =>
      dispatchMailTool("explain_routing", { message_id: id }, env as never, principal, BASE);
    const explained = await explain(classified!.id);
    expect(v.is(toolOutputSchemas.explain_routing, explained)).toBe(true);
    expect(explained).toMatchObject({
      message_id: classified!.id,
      received_at: `${day(0)}T09:00:00.000Z`,
      provenance: "live",
      decided_by: { kind: "classifier", outcome: "leave", evidence_code: "model_spam" },
      dispatch: {
        job: { state: "complete", outcome: "leave", reason: "model_spam", revision: 3 },
        offers: [{ lane: "owner:synthetic-owner", manifest_version: "2.1.0" }],
      },
      classifications: [{ state: "complete", outcome: "leave", evidence_code: "model_spam" }],
    });
    expect(JSON.stringify(explained)).not.toContain(SECRET);
    expect(await explain(waiting!.id)).toMatchObject({
      decided_by: { kind: "not_evaluated" },
      dispatch: { job: null },
      classifications: [],
    });
    // As for a mail, mail:read alone does not see the evidence.
    await expect(
      explain(classified!.id, { ...routingPrincipal, scopes: ["mail:read"] }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(explain(`sms_${crypto.randomUUID()}`)).rejects.toMatchObject({
      code: "message_not_found",
    });
    await expect(explain("sms_x")).rejects.toMatchObject({
      code: "invalid_arguments",
    });
  });
});
