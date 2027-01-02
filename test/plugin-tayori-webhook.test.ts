import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { repairPluginDeliveries } from "../src/plugins/post-routing.ts";
import { tayoriNotifications } from "../src/plugins/tayori-webhook.ts";
import {
  activateRoutingDispatch,
  drainRoutingDispatch,
} from "../src/routing/routing-dispatch-control.ts";
import { repairRoutingDispatch } from "../src/routing/routing-dispatch.ts";
import type { RoutingDispatchRuntime } from "../src/routing/routing-dispatch-transport.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";
import { clearMail, insertSms } from "./synthetic-live-mail.ts";

// What routing does with a notification is in routing-dispatch.test.ts; this is what the
// plugin does with its delivery. Synthetic SMS and answers only.
const START = Date.parse("2027-01-02T00:00:00.000Z");
const MINUTE = 60_000;
let clock = START;
let forwarded = false;
let sent: { at: number; id: string; body: string }[] = [];
let lines: Record<string, unknown>[] = [];

const run: RoutingDispatchRuntime = {
  now: () => clock,
  notification: tayoriNotifications,
  transport: {
    rpcServices: {},
    notifications: {
      async notify(id, body) {
        sent.push({ at: (clock - START) / MINUTE, id, body });
        return forwarded;
      },
    },
  },
};
/** Only the schedule routes an SMS. */
const route = () => repairRoutingDispatch(env, run, undefined, true);
const repair = () => repairPluginDeliveries(env, run);
const delivery = () =>
  env.MAIL_CATALOG.prepare(
    "SELECT state,failure_code,attempts FROM plugin_deliveries WHERE plugin_id='tayori-webhook'",
  ).first();
const job = () =>
  env.MAIL_CATALOG.prepare("SELECT state,failure_code,outcome FROM routing_dispatch_jobs").first();
const body = () => env.MAIL_CATALOG.prepare("SELECT payload_json FROM plugin_deliveries").first();

/** An SMS whose notification was refused once. */
async function refused() {
  const [sms] = await insertSms(env.MAIL_CATALOG, [{ at: new Date(START).toISOString() }]);
  await route();
  expect(sent).toHaveLength(1);
  expect(await delivery()).toEqual({
    state: "pending",
    failure_code: "retryable_error",
    attempts: 1,
  });
  return sms!.rawKey;
}

const CUTOFF = "2027-01-01T00:00:00.000Z";
/** Puts a rule set in force that notifies every SMS received since `cutoff`. */
async function configure(revision: number, cutoff?: string) {
  await storeRuleSet({
    revision,
    generation: revision,
    enabled: true,
    routing: {
      configJson: JSON.stringify({
        schemaVersion: 1,
        adoptions: [],
        rules: [{ id: "synthetic-sms", priority: 1, match: 'channel == "sms"', outcome: "notify" }],
        fallback: "leave",
      }),
      manifests: [],
    },
    notifyReceivedAfter: cutoff,
  });
  await activateRoutingDispatch(env);
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  clock = START;
  forwarded = false;
  sent = [];
  lines = [];
  const read = (line: unknown) => void lines.push(JSON.parse(String(line)));
  vi.spyOn(console, "log").mockImplementation(read);
  vi.spyOn(console, "error").mockImplementation(read);
  await clearMail(env.MAIL_CATALOG);
  await clearRoutingConfiguration();
  await env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_control").run();
  await configure(1, CUTOFF);
});
afterEach(() => {
  vi.restoreAllMocks();
});

it("sends only the named message's notification again (#775)", async () => {
  const first = await refused();
  forwarded = true;
  clock += MINUTE;
  const other = first.replace(/^sms/, "ingest");
  expect(await repairPluginDeliveries(env, run, other)).toMatchObject({ retried: 0 });
  expect(await repairPluginDeliveries(env, run, first)).toMatchObject({ retried: 1 });
  expect(sent).toHaveLength(2);
});

it("tries again after 1, 4, 16 and 60 minutes, and then gives up", async () => {
  await refused();
  const decided = await job();
  expect(decided).toEqual({ state: "complete", failure_code: null, outcome: "notify" });
  for (let minute = 1; minute <= 200; minute++) {
    clock = START + minute * MINUTE;
    // oxlint-disable-next-line no-await-in-loop -- One pass after another.
    await repair();
  }
  expect(sent.map(({ at }) => at)).toEqual([0, 1, 5, 21, 81]);
  // Each is the same message to the receiver.
  expect(new Set(sent.map(({ id, body: text }) => `${id} ${text}`)).size).toBe(1);
  expect(await delivery()).toEqual({ state: "dead", failure_code: "retry_exhausted", attempts: 5 });
  expect(await body()).toEqual({ payload_json: null });
  // What routing decided stands.
  expect(await job()).toEqual(decided);
});

it("gives up a notification whose Worker stopped in its last try", async () => {
  await refused();
  await env.MAIL_CATALOG.prepare(
    "UPDATE plugin_deliveries SET attempts=5,failure_code=NULL,next_attempt_at=?",
  )
    .bind(START + 60 * MINUTE)
    .run();
  clock = START + 59 * MINUTE;
  await repair();
  expect(await delivery()).toEqual({ state: "pending", failure_code: null, attempts: 5 });
  clock = START + 60 * MINUTE;
  await repair();
  expect(sent).toHaveLength(1);
  expect(await delivery()).toEqual({ state: "dead", failure_code: "retry_exhausted", attempts: 5 });
  expect(await body()).toEqual({ payload_json: null });
});

it("keeps a notification while notifications are off", async () => {
  await refused();
  await configure(2);
  clock += 24 * 60 * MINUTE;
  await repair();
  expect(sent).toHaveLength(1);
  expect(await delivery()).toMatchObject({ state: "pending", attempts: 1 });
  await configure(3, CUTOFF);
  forwarded = true;
  clock += MINUTE;
  await repair();
  expect(sent).toHaveLength(2);
  expect(await delivery()).toMatchObject({ state: "handled", attempts: 2 });
});

it("logs each try, and nothing of the message or the receiver", async () => {
  await refused();
  clock += MINUTE;
  forwarded = true;
  await repair();
  const logged = lines.filter((line) => line["event"] === "plugin_delivery");
  const common = {
    event: "plugin_delivery",
    mode: "observer",
    pluginId: "tayori-webhook",
    ingestId: expect.any(String) as unknown,
  };
  expect(logged).toEqual([
    {
      ...common,
      result: "retryable_error",
      failureCode: "retryable_error",
      attempts: 1,
      elapsedMs: 0,
    },
    { ...common, result: "handled", attempts: 2, elapsedMs: MINUTE },
  ]);
  expect(JSON.stringify(lines)).not.toMatch(/receiver|whsec|\+81|Synthetic SMS/);
});

it("keeps a notification while dispatch is paused, however long, and then sends it", async () => {
  await refused();
  await drainRoutingDispatch(env.MAIL_CATALOG);
  forwarded = true;
  for (const hours of [1, 24, 48]) {
    clock = START + hours * 60 * MINUTE;
    // oxlint-disable-next-line no-await-in-loop -- One pass after another.
    await repair();
  }
  expect(sent).toHaveLength(1);
  expect(await delivery()).toMatchObject({ state: "pending", attempts: 1 });
  await activateRoutingDispatch(env);
  clock += 5 * MINUTE;
  await repair();
  expect(sent).toHaveLength(2);
  expect(await delivery()).toEqual({ state: "handled", failure_code: null, attempts: 2 });
});

it("withdraws a notification once an owner handled the message", async () => {
  const rawKey = await refused();
  await env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,
    generation,source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,
    request_sha256,grant_fields_json,state,attempts,created_at,updated_at)
    VALUES('synthetic',?,'owner:synthetic-owner',1,1,?,0,'sms-v1','synthetic-owner','{}','{}','','[]',
    'handled',1,0,0)`)
    .bind(rawKey, "a".repeat(64))
    .run();
  clock += MINUTE;
  await repair();
  expect(sent).toHaveLength(1);
  expect(await delivery()).toEqual({
    state: "not_applicable",
    failure_code: "owner_handled",
    attempts: 1,
  });
  expect(await job()).toMatchObject({ state: "waiting", failure_code: "owner_handled" });
  await route();
  expect(await job()).toMatchObject({ state: "complete", failure_code: "prior_routing_outcome" });
  expect(sent).toHaveLength(1);
});

it("ends the notification of a message that is gone", async () => {
  await refused();
  await env.MAIL_CATALOG.exec("DELETE FROM sms_messages; DELETE FROM archive_sources;");
  clock += MINUTE;
  await repair();
  expect(sent).toHaveLength(1);
  expect(await delivery()).toEqual({
    state: "not_applicable",
    failure_code: "source_changed",
    attempts: 1,
  });
  expect(await body()).toEqual({ payload_json: null });
});
