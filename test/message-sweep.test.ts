import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { routingAdminRoutes } from "../src/http/routing-admin-http.ts";
import { handleMailTasks } from "../src/processing/mail-tasks.ts";
import { sweepMessages } from "../src/processing/message-sweep.ts";
import { startSmsProcessing } from "../src/processing/sms-processing.ts";
import { changeRuleSet } from "../src/routing/routing-rule-sets.ts";
import {
  activateRoutingDispatch,
  drainRoutingDispatch,
} from "../src/routing/routing-dispatch-control.ts";
import { parseMailTask, MAIL_TASK_LIMITS, type MailTask } from "../src/shared/mail-tasks.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";
import { clearMail, insertSms } from "./synthetic-live-mail.ts";
import { mounted } from "./mounted-routes.ts";

const handleRoutingAdmin = mounted("/api/admin/routing", routingAdminRoutes);

// Synthetic SMS and rules only.
const queue = {
  send: vi.fn(async (_task: MailTask, _options?: QueueSendOptions) => ({}) as never),
};
const bindings = { ...env, MAIL_TASKS: queue } as unknown as Env;
const operator = {
  id: "service:synthetic-operator",
  scopes: ["mail:routing", "mail:import"],
  fromAddresses: [],
};
const jobs = () =>
  env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM routing_dispatch_jobs").first("n");

/** Stores a rule set that ignores every SMS, unless notifications are not configured. */
async function configure(revision: number, notifyReceivedAfter?: string) {
  await storeRuleSet({
    revision,
    generation: revision,
    enabled: true,
    notifyReceivedAfter,
    routing: {
      configJson: JSON.stringify({
        schemaVersion: 1,
        adoptions: [],
        rules: [{ id: "synthetic-sms", priority: 1, match: 'channel == "sms"', outcome: "ignore" }],
        fallback: "leave",
      }),
      manifests: [],
    },
  });
}
const messages = (count: number) =>
  insertSms(
    env.MAIL_CATALOG,
    Array.from({ length: count }, () => ({ at: new Date().toISOString() })),
  );

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  await clearMail(env.MAIL_CATALOG);
  await clearRoutingConfiguration();
  await env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_control").run();
  await configure(1, "2026-01-01T00:00:00.000Z");
  await activateRoutingDispatch(env);
  queue.send.mockClear();
});
afterEach(() => vi.restoreAllMocks());

it("goes on in tasks while messages are left, until the next hourly sweep", async () => {
  await messages(4);
  const until = Date.now() + MAIL_TASK_LIMITS.sweepMs;
  expect(await sweepMessages(bindings, until)).toMatchObject({ routing: "complete", processed: 3 });
  const task = { task: "sweep_messages", until };
  expect(queue.send.mock.calls).toEqual([[task, { delaySeconds: 15 }]]);
  expect(parseMailTask(task)).toEqual(task);
  const message = { body: task, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  await handleMailTasks({ messages: [message] } as unknown as MessageBatch, bindings);
  expect(message.ack).toHaveBeenCalledOnce();
  expect(await jobs()).toBe(4);
  // Nothing was left.
  expect(queue.send).toHaveBeenCalledOnce();
  await messages(3);
  expect(await sweepMessages(bindings, Date.now() + 10_000)).toMatchObject({ processed: 3 });
  expect(queue.send).toHaveBeenCalledOnce();
});

it("comes less often while no message of a run can be decided", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  // Notifications are not configured, so each of them is held.
  await configure(2);
  await activateRoutingDispatch(env);
  await messages(4);
  const result = await sweepMessages(bindings);
  expect(result).toMatchObject({ routing: "complete", processed: 3 });
  expect(queue.send).toHaveBeenCalledExactlyOnceWith(expect.anything(), { delaySeconds: 300 });
});

it("is tried again when the rules could not be read", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await env.MAIL_CATALOG.prepare("UPDATE routing_rule_versions SET match='not CEL ('").run();
  await env.MAIL_CATALOG.prepare("UPDATE routing_rule_sets SET created_at=created_at+1").run();
  const body = { task: "sweep_messages", until: Date.now() + MAIL_TASK_LIMITS.sweepMs };
  const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  await handleMailTasks({ messages: [message] } as unknown as MessageBatch, bindings);
  expect(message.retry).toHaveBeenCalledOnce();
  expect(message.ack).not.toHaveBeenCalled();
});

it("is queued when a rule set is stored and when dispatch is active again", async () => {
  const swept = { task: "sweep_messages", until: expect.any(Number) };
  await changeRuleSet(bindings, operator, {
    operation: "rules",
    expectedRuleSetId: 1,
    remove: ["synthetic-sms"],
  });
  expect(queue.send.mock.calls).toEqual([[swept, { delaySeconds: 0 }]]);
  await drainRoutingDispatch(env.MAIL_CATALOG);
  queue.send.mockClear();
  const answer = await handleRoutingAdmin(
    new Request("https://fumi.example.invalid/api/admin/routing/activate", {
      method: "POST",
      headers: { origin: "https://fumi.example.invalid" },
    }),
    bindings,
    operator,
  );
  expect(await answer.json()).toMatchObject({ status: "active" });
  expect(queue.send.mock.calls).toEqual([[swept, { delaySeconds: 0 }]]);
});

it("does not wait for a sweep when the Workflow of an SMS cannot start", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const [sms] = await messages(1);
  const createBatch = vi.fn().mockRejectedValue(new Error("Synthetic outage"));
  await startSmsProcessing({ MAIL_PROCESSING: { createBatch }, MAIL_TASKS: queue }, sms!.rawKey);
  const task = queue.send.mock.calls[0]![0];
  expect(queue.send.mock.calls).toEqual([
    [
      { task: "look_at_message", rawKey: sms!.rawKey, since: expect.any(Number) },
      { delaySeconds: 60 },
    ],
  ]);
  const message = { body: task, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  await handleMailTasks({ messages: [message] } as unknown as MessageBatch, bindings);
  expect(message.ack).toHaveBeenCalledOnce();
  expect(await jobs()).toBe(1);
});
