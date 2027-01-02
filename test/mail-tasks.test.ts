import { env } from "cloudflare:workers";
import { applyD1Migrations, createScheduledController } from "cloudflare:test";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import worker from "../src/index.ts";
import { applyProviderEvent } from "../src/outbound/outbound-events.ts";
import type { MailInput, OutboundContext } from "../src/outbound/outbound-input.ts";
import { settleSend } from "../src/outbound/outbound-settle.ts";
import { sendMail } from "../src/outbound/outbound-submission.ts";
import * as messageLook from "../src/processing/message-look.ts";
import * as sendPush from "../src/push/send-push.ts";
import { parseMailTask, queueMailTask, type MailTask } from "../src/shared/mail-tasks.ts";
import { HOURLY_CRON, MAIL_TASKS_QUEUE } from "../worker-runtime.ts";

// Synthetic sends only.
const MINUTE = 60_000;
let logged: MockInstance<typeof console.log>;
let failed: MockInstance<typeof console.error>;
/** The event of each line that was logged. */
const events = (spy: MockInstance<typeof console.log>) =>
  spy.mock.calls.map(([line]) => (JSON.parse(String(line)) as { event: string }).event);
const owner = {
  id: "user:synthetic-owner",
  scopes: ["mail:read", "mail:send"],
  fromAddresses: ["sender@example.invalid"],
};
const mail: MailInput = {
  from_address: "sender@example.invalid",
  to: ["recipient@example.invalid"],
  subject: "Synthetic subject",
  payload: { text: "A synthetic body to find" },
};
const queue = {
  send: vi.fn(async (_task: MailTask, _options?: QueueSendOptions) => ({}) as never),
};
const provider = vi.fn(async () => ({ messageId: "<synthetic@provider.invalid>" }));
const ctx = {
  MAIL_CATALOG: env.MAIL_CATALOG,
  MAIL_ARCHIVE: env.MAIL_ARCHIVE,
  MAIL_TASKS: queue,
  EMAIL: { send: provider },
} as unknown as OutboundContext;
const bindings = { ...env, MAIL_TASKS: queue } as unknown as Env;

const message = (body: unknown, attempts = 1) => ({
  id: crypto.randomUUID(),
  timestamp: new Date(),
  body,
  attempts,
  ack: vi.fn(),
  retry: vi.fn(),
});
const deliver = async (messages: ReturnType<typeof message>[], name = MAIL_TASKS_QUEUE) =>
  worker.queue({ queue: name, messages } as unknown as MessageBatch, bindings);
const read = (id: string, column: string) =>
  env.MAIL_CATALOG.prepare(`SELECT ${column} FROM outbound_operations WHERE operation_id=?`)
    .bind(id)
    .first(column);
const indexed = () =>
  env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM mail_search_chunks").first("n");
const set = (id: string, assignments: string) =>
  env.MAIL_CATALOG.prepare(`UPDATE outbound_operations SET ${assignments} WHERE operation_id=?`)
    .bind(id)
    .run();

/** A send whose result fumi did not get to store, `age` milliseconds ago. */
async function interrupted(key: string, age = MINUTE, receipt = true) {
  const { operation_id: id } = await sendMail(ctx, owner, mail, key);
  const created = Date.now() - age;
  await set(
    id,
    `state='submitting',provider_message_id=NULL,created_at=${created},updated_at=${created}`,
  );
  if (!receipt) await env.MAIL_ARCHIVE.delete(String(await read(id, "receipt_key")));
  queue.send.mockClear();
  return id;
}
const event = (status: string) => ({
  type: `cf.email.sending.message.${status}`,
  source: { type: "email.sending", domain: "example.invalid", zoneId: "synthetic" },
  payload: {
    eventId: crypto.randomUUID(),
    messageId: "<synthetic@provider.invalid>",
    sender: mail.from_address,
    recipient: mail.to[0],
    terminal: true,
    delivery: { status },
  },
  metadata: {
    accountId: "synthetic",
    eventSubscriptionId: "synthetic",
    eventSchemaVersion: 1,
    eventTimestamp: "2026-11-11T00:00:00.000Z",
  },
});

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  queue.send.mockClear();
  provider.mockClear();
  logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
  failed = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await env.MAIL_CATALOG.batch(
    [
      "send_failure_pushes",
      "outbound_provider_events",
      "outbound_recipients",
      "outbound_operations",
      "outbound_schedules",
    ].map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("the look at a message", () => {
  it("queues the next look with the time of the first one", async () => {
    const task: MailTask = {
      task: "look_at_message",
      rawKey: "sms/2027-01-02/01234567-89ab-4def-8123-456789abcdef/raw.json",
      since: 1,
    };
    const look = vi.spyOn(messageLook, "lookAtMessage").mockResolvedValueOnce(MINUTE);
    const [first, last] = [message(task), message(task)];
    await deliver([first]);
    expect(look).toHaveBeenCalledExactlyOnceWith(bindings, task.rawKey, 1);
    expect(queue.send).toHaveBeenCalledExactlyOnceWith(task, { delaySeconds: 60 });
    look.mockResolvedValueOnce(null);
    await deliver([last]);
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect([first, last].map(({ ack }) => ack.mock.calls.length)).toEqual([1, 1]);
  });
});

describe("the messages", () => {
  it("are only tasks that fumi knows, without anything else in them", () => {
    const task = { task: "settle_send", operationId: `send_${crypto.randomUUID()}` };
    expect(parseMailTask(task)).toEqual(task);
    for (const other of [
      null,
      "push_failed_sends",
      { task: "unknown" },
      { ...task, to: "recipient@example.invalid" },
      { ...task, operationId: "synthetic" },
      event("bounced"),
    ])
      expect(parseMailTask(other)).toBeNull();
  });

  it("come no sooner than asked, and at most a day later", async () => {
    const task = { task: "push_failed_sends" } as const;
    expect(await queueMailTask(ctx, task)).toBe(true);
    await queueMailTask(ctx, task, 1_001);
    await queueMailTask(ctx, task, -5);
    await queueMailTask(ctx, task, 48 * 60 * MINUTE);
    expect(queue.send.mock.calls.map(([, options]) => options?.delaySeconds)).toEqual([
      0, 2, 0, 86_400,
    ]);
  });

  it("do not hold their sender up when the Queue does not answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      queue.send.mockReturnValueOnce(new Promise(() => undefined));
      const queued = queueMailTask(ctx, { task: "push_failed_sends" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await queued).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("do not fail their sender when the Queue does", async () => {
    queue.send.mockRejectedValueOnce(new Error("synthetic Queue outage"));
    const sent = await sendMail(ctx, owner, mail, "queue-outage");
    expect(sent.state).toBe("accepted");
    expect(events(failed)).toEqual(["mail_task_send"]);
  });
});

describe("the consumer", () => {
  it("refuses a Queue that is not fumi's", async () => {
    await expect(deliver([message({ task: "push_failed_sends" })], "another")).rejects.toThrow(
      "Unexpected queue",
    );
  });

  it("takes no task from the delivery events, and no delivery event as a task", async () => {
    const id = await interrupted("mixed");
    const task = message({ task: "settle_send", operationId: id });
    await deliver([task], "fumi-delivery-events");
    expect(task.ack).not.toHaveBeenCalled();
    expect(await read(id, "state")).toBe("submitting");
    const delivery = message(event("bounced"));
    await deliver([delivery]);
    expect(delivery.ack).not.toHaveBeenCalled();
    expect(delivery.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 30 });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM outbound_provider_events").first(
        "n",
      ),
    ).toBe(0);
  });

  it("acknowledges each message alone and waits longer after each failed try", async () => {
    const id = await interrupted("batch");
    const good = message({ task: "settle_send", operationId: id });
    const bad = message({ task: "unknown" }, 3);
    await deliver([bad, good]);
    expect(good.ack).toHaveBeenCalledOnce();
    expect(good.retry).not.toHaveBeenCalled();
    expect(bad.ack).not.toHaveBeenCalled();
    expect(bad.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 120 });
    expect(await read(id, "state")).toBe("accepted");
  });

  it("queues the next look as a new message, or keeps this one when it cannot", async () => {
    const id = await interrupted("again", MINUTE, false);
    const task = { task: "settle_send", operationId: id };
    const first = message(task);
    await deliver([first]);
    expect(first.ack).toHaveBeenCalledOnce();
    expect(queue.send).toHaveBeenCalledExactlyOnceWith(task, { delaySeconds: expect.any(Number) });
    queue.send.mockRejectedValueOnce(new Error("synthetic Queue outage"));
    const second = message(task);
    await deliver([second]);
    expect(second.ack).not.toHaveBeenCalled();
    expect(second.retry).toHaveBeenCalledOnce();
  });
});

describe("settling a send", () => {
  it("is queued with every send, also one whose result stays unknown", async () => {
    const sent = await sendMail(ctx, owner, mail, "first");
    provider.mockRejectedValueOnce(new Error("synthetic provider outage"));
    await sendMail(ctx, owner, mail, "second").catch(() => undefined);
    expect(queue.send.mock.calls).toHaveLength(2);
    expect(queue.send.mock.calls[0]).toEqual([
      { task: "settle_send", operationId: sent.operation_id },
      { delaySeconds: 60 },
    ]);
    // Asked for again, the same send is not handed over again and has its task.
    await sendMail(ctx, owner, mail, "first");
    expect(queue.send).toHaveBeenCalledTimes(2);
  });

  it("stores the acceptance from its receipt, indexes the body and sends nothing", async () => {
    const id = await interrupted("receipt");
    provider.mockClear();
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare("DELETE FROM mail_search_chunks"),
      env.MAIL_CATALOG.prepare("DELETE FROM mail_search_documents"),
    ]);
    expect(await settleSend(ctx, id)).toBeNull();
    expect(await read(id, "state")).toBe("accepted");
    expect(await read(id, "provider_message_id")).toBe("<synthetic@provider.invalid>");
    expect(await indexed()).toBeGreaterThan(0);
    expect(provider).not.toHaveBeenCalled();
  });

  it("gives it the delivery event that came before its provider ID was stored", async () => {
    const id = await interrupted("early", MINUTE / 2);
    await applyProviderEvent({ ...ctx, MAIL_ARCHIVE: env.MAIL_ARCHIVE }, event("delivered"));
    await settleSend(ctx, id, Date.now() + MINUTE);
    const recipient = await env.MAIL_CATALOG.prepare(
      "SELECT state FROM outbound_recipients WHERE operation_id=?",
    )
      .bind(id)
      .first("state");
    expect(recipient).toBe("delivered");
  });

  it("gives a push that fails a task of its own, and still queues its next look", async () => {
    const id = await interrupted("refused", MINUTE, false);
    const pushes = vi.spyOn(sendPush, "pushFailedSends");
    pushes.mockRejectedValue(new Error("synthetic push outage"));
    const task = message({ task: "settle_send", operationId: id });
    await deliver([task]);
    expect(pushes).toHaveBeenCalledOnce();
    expect(task.ack).toHaveBeenCalledOnce();
    expect(queue.send.mock.calls.map(([sent]) => sent.task)).toEqual([
      "push_failed_sends",
      "settle_send",
    ]);
    const push = message({ task: "push_failed_sends" });
    await deliver([push]);
    expect(push.retry).toHaveBeenCalledOnce();
  });

  it("looks again after 5 and 30 minutes, then leaves it to the hourly sweep", async () => {
    const id = await interrupted("unknown", 0, false);
    const created = Number(await read(id, "created_at"));
    const look = (age: number) => settleSend(ctx, id, created + age);
    expect(await look(MINUTE)).toBe(4 * MINUTE);
    expect(await look(5 * MINUTE)).toBe(25 * MINUTE);
    expect(await look(30 * MINUTE)).toBeNull();
    expect(await settleSend(ctx, `send_${crypto.randomUUID()}`)).toBeNull();
  });
});

it("does stages one at a time and leaves the rest of a slow batch to new messages", async () => {
  const task = {
    task: "retry_stage",
    stage: "mail_preview",
    rawKey: `ingest/2026-11-10/${crypto.randomUUID()}/raw.eml`,
    since: Date.now(),
  };
  const clock = vi.spyOn(Date, "now");
  const batch = [message(task), message(task), message(task)];
  const start = Date.now();
  batch[0]!.ack.mockImplementation(() => clock.mockReturnValue(start + 6 * MINUTE));
  await deliver(batch);
  for (const one of batch) expect(one.ack).toHaveBeenCalledOnce();
  expect(queue.send.mock.calls).toEqual([
    [task, { delaySeconds: 0 }],
    [task, { delaySeconds: 0 }],
  ]);
});

describe("the hourly sweep", () => {
  const hourly = () => worker.scheduled(createScheduledController({ cron: HOURLY_CRON }), bindings);

  it("finds the send whose task was lost", async () => {
    const id = await interrupted("lost");
    await hourly();
    expect(await read(id, "state")).toBe("accepted");
    expect(events(logged).slice(0, 7)).toEqual([
      "sign_in_offers",
      "archive_audit",
      "processing_repair",
      "message_sweep",
      "owner_manifest_repin",
      "outbound_reconcile",
      "send_failure_push",
    ]);
    expect(events(logged)).toContain("content_search");
  });

  it("fails the run after every stage had its turn", async () => {
    vi.spyOn(env.MAIL_CATALOG, "withSession").mockImplementation(() => {
      throw new Error("synthetic D1 outage");
    });
    await expect(hourly()).rejects.toThrow(`The cron ${HOURLY_CRON} did not complete`);
    expect(events(failed)).toEqual(
      expect.arrayContaining(["outbound_reconcile", "send_failure_push", "content_search"]),
    );
  });
});
