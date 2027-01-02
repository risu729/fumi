import { env } from "cloudflare:workers";
import { applyD1Migrations, createScheduledController } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import type { MailPushEnvironment } from "../src/push/mail-text.ts";
import { pushFailedSends, SEND_PUSH_LIMITS } from "../src/push/send-push.ts";
import { HOURLY_CRON } from "../worker-runtime.ts";
import { openPush, pushDevice, vapidPair } from "./push-device.ts";

// Synthetic sends and subscriptions only.
const OWNER = "user:synthetic-owner";
const grants = (scopes: string[]) =>
  JSON.stringify({
    [OWNER]: { scopes, fromAddresses: [] },
    "user:synthetic-other": { scopes: ["mail:send"], fromAddresses: [] },
  });
let configured: MailPushEnvironment;
let phone: Awaited<ReturnType<typeof pushDevice>>;

async function subscribe(principal: string, path: string) {
  const device = await pushDevice(path);
  const { endpoint, keys } = device.subscription;
  await env.MAIL_CATALOG.prepare(
    "INSERT INTO web_push_subscriptions(endpoint,principal_id,p256dh,auth,created_at) VALUES(?,?,?,?,0)",
  )
    .bind(endpoint, principal, keys.p256dh, keys.auth)
    .run();
  return device;
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
  configured = {
    MAIL_CATALOG: env.MAIL_CATALOG,
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    API_ORIGIN: "https://mail.example.invalid",
    WEB_PUSH_VAPID: JSON.stringify(await vapidPair()),
    MAIL_GRANTS: grants(["mail:read", "mail:send"]),
  };
});
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    [
      "send_failure_pushes",
      "outbound_provider_events",
      "outbound_recipients",
      "outbound_operations",
      "outbound_schedules",
      "web_push_subscriptions",
    ].map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
  phone = await subscribe(OWNER, "synthetic-phone");
  // The browser of a sign-in that may not read mail hears nothing in any test.
  await subscribe("user:synthetic-other", "synthetic-other");
});
afterEach(() => vi.restoreAllMocks());

/** The push service; `sent` has what each push says. */
function pushService() {
  const sent: Promise<unknown>[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    sent.push(openPush(new Uint8Array(init!.body as ArrayBuffer), phone).then(JSON.parse));
    return new Response(null, { status: 201 });
  });
  return sent;
}

/** One send, by the owner when nothing else is said. */
async function send(
  id: string,
  recipients: Record<string, string>,
  state = "accepted",
  sender = OWNER,
) {
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(
      `INSERT INTO outbound_operations(operation_id,principal_id,idempotency_key,input_hash,request_hash,
        from_address,input_key,receipt_key,state,provider_message_id,created_at,updated_at,subject)
      VALUES(?,?,?,'synthetic','synthetic','sender@example.invalid',?,'synthetic',?,?,0,0,'Synthetic subject')`,
    ).bind(id, sender, id, `outbound/sent/${id}/input.json`, state, `<${id}@provider.invalid>`),
    ...Object.entries(recipients).map(([address, delivery]) =>
      env.MAIL_CATALOG.prepare(
        "INSERT INTO outbound_recipients(operation_id,address,kind,state) VALUES(?,?,'to',?)",
      ).bind(id, address, delivery),
    ),
  ]);
}
const deliver = (id: string, address: string, state: string) =>
  env.MAIL_CATALOG.prepare(
    "UPDATE outbound_recipients SET state=? WHERE operation_id=? AND address=?",
  )
    .bind(state, id, address)
    .run();

async function held(id: string, code: string, state = "needs_review", undo = 0) {
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO outbound_schedules(operation_id,principal_id,idempotency_key,request_hash,input_hash,
      send_at,next_attempt_at,undo,state,failure_code,created_at,updated_at)
    VALUES(?,?,?,'synthetic','synthetic',0,0,?,?,?,0,0)`,
  )
    .bind(id, OWNER, id, undo, state, code)
    .run();
}

describe("a push for mail that could not be delivered (ADR 0030)", () => {
  it("names the recipient and the subject once, and opens the sent mail", async () => {
    const sent = pushService();
    await send("send_a", {
      "a@example.invalid": "bounced",
      "b@example.invalid": "delivered",
      "c@example.invalid": "complained",
    });
    await send("send_fine", { "a@example.invalid": "delivered", "b@example.invalid": "deferred" });
    expect(await pushFailedSends(configured)).toEqual({ failed: 1, pushed: 1, accepted: 1 });
    expect(await pushFailedSends(configured)).toEqual({ failed: 0, pushed: 0, accepted: 0 });
    expect(await Promise.all(sent)).toEqual([
      {
        title: "Mail not delivered",
        body: "a@example.invalid · Synthetic subject",
        path: "/sent/sent_send_a",
        tag: "send:send_a",
      },
    ]);
  });

  it("tells the owner of a send by an agent's own sign-in, also once that has no grant", async () => {
    const sent = pushService();
    await send("send_a", { "a@example.invalid": "bounced" }, "accepted", "service:agent");
    expect(await pushFailedSends(configured)).toEqual({ failed: 1, pushed: 1, accepted: 1 });
    expect(await Promise.all(sent)).toMatchObject([{ path: "/sent/sent_send_a" }]);
  });

  it("tells every sign-in that may read mail", async () => {
    const reader = { scopes: ["mail:read"], fromAddresses: [] };
    const both = JSON.stringify({ [OWNER]: reader, "user:synthetic-other": reader });
    const push = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null));
    await send("send_a", { "a@example.invalid": "bounced" });
    expect(await pushFailedSends({ ...configured, MAIL_GRANTS: both })).toEqual({
      failed: 1,
      pushed: 1,
      accepted: 2,
    });
    expect(push).toHaveBeenCalledTimes(2);
  });

  it("pushes again when another recipient of the same mail fails, not at once", async () => {
    const sent = pushService();
    await send("send_a", { "a@example.invalid": "failed", "b@example.invalid": "pending" });
    const start = Date.now();
    await pushFailedSends(configured, () => start);
    await deliver("send_a", "b@example.invalid", "suppressed");
    expect(
      await pushFailedSends(configured, () => start + SEND_PUSH_LIMITS.againMs - 1),
    ).toMatchObject({
      failed: 0,
    });
    expect(await pushFailedSends(configured, () => start + SEND_PUSH_LIMITS.againMs)).toEqual({
      failed: 1,
      pushed: 1,
      accepted: 1,
    });
    expect((await Promise.all(sent)).at(-1)).toMatchObject({
      body: "a@example.invalid and 1 more · Synthetic subject",
      tag: "send:send_a",
    });
  });

  it("says what the provider refused and what a schedule held was not sent", async () => {
    const sent = pushService();
    await send("send_refused", { "a@example.invalid": "rejected" }, "rejected");
    await held("send_late", "too_late");
    await held("send_other", "unforeseen");
    await held("send_by_hand", "permission_changed", "needs_review", 1);
    await held("send_cancelled", "draft_changed", "cancelled");
    expect(await pushFailedSends(configured)).toEqual({ failed: 4, pushed: 4, accepted: 4 });
    expect(await pushFailedSends(configured)).toEqual({ failed: 0, pushed: 0, accepted: 0 });
    expect(await Promise.all(sent)).toEqual(
      expect.arrayContaining([
        {
          title: "Mail not sent",
          body: "a@example.invalid · Synthetic subject",
          path: "/sent/sent_send_refused",
          tag: "send:send_refused",
        },
        {
          title: "Scheduled mail not sent",
          body: "Its time passed before fumi could send it.",
          path: "/sent/sent_send_late",
          tag: "send:send_late",
        },
        {
          title: "Scheduled mail not sent",
          body: "It needs another look.",
          path: "/sent/sent_send_other",
          tag: "send:send_other",
        },
        {
          title: "Mail not sent",
          body: "The permission to send changed.",
          path: "/sent/sent_send_by_hand",
          tag: "send:send_by_hand",
        },
      ]),
    );
  });

  it("pushes once from passes that run at the same time", async () => {
    const sent = pushService();
    await send("send_a", { "a@example.invalid": "bounced" });
    const passes = await Promise.all([pushFailedSends(configured), pushFailedSends(configured)]);
    expect(passes.reduce((sum, pass) => sum + pass.pushed, 0)).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it("leaves the push to the next pass when the devices cannot be read", async () => {
    const sent = pushService();
    await send("send_a", { "a@example.invalid": "bounced" });
    const prepare = vi.spyOn(env.MAIL_CATALOG, "prepare").mockImplementation(() => {
      throw new Error("synthetic D1 outage");
    });
    await expect(pushFailedSends(configured)).rejects.toThrow("synthetic D1 outage");
    prepare.mockRestore();
    expect(await pushFailedSends(configured)).toEqual({ failed: 1, pushed: 1, accepted: 1 });
    expect(sent).toHaveLength(1);
  });

  it("starts no push after a minute, and the next pass takes the rest", async () => {
    pushService();
    await Promise.all(["a", "b"].map((id) => send(id, { "a@example.invalid": "bounced" })));
    let time = Date.now();
    const slow = () => (time += SEND_PUSH_LIMITS.passMs / 2);
    expect(await pushFailedSends(configured, slow)).toMatchObject({ failed: 2, pushed: 1 });
    expect(await pushFailedSends(configured)).toMatchObject({ failed: 1, pushed: 1 });
  });

  it("queues a task for what a pass leaves", async () => {
    pushService();
    const queue = { send: vi.fn(async () => ({}) as QueueSendResponse) };
    const queued = { ...configured, MAIL_TASKS: queue };
    const task = { task: "push_failed_sends" };
    await send("send_a", { "a@example.invalid": "bounced", "b@example.invalid": "pending" });
    expect(await pushFailedSends(queued)).toMatchObject({ pushed: 1 });
    expect(queue.send).not.toHaveBeenCalled();

    // Another recipient fails soon after: its push waits for the rest of the five minutes.
    await deliver("send_a", "b@example.invalid", "bounced");
    expect(await pushFailedSends(queued, () => Date.now() + 60_000)).toMatchObject({ failed: 0 });
    expect(queue.send).toHaveBeenCalledExactlyOnceWith(task, { delaySeconds: expect.any(Number) });
    const [, options] = queue.send.mock.calls[0] as unknown as [unknown, QueueSendOptions];
    expect(options.delaySeconds).toBeGreaterThan(230);
    expect(options.delaySeconds).toBeLessThanOrEqual(240);
    const later = () => Date.now() + SEND_PUSH_LIMITS.againMs;
    expect(await pushFailedSends(queued, later)).toMatchObject({ pushed: 1 });
    expect(queue.send).toHaveBeenCalledOnce();

    // A pass that ran out of time has the next one follow at once.
    queue.send.mockClear();
    await Promise.all(["b", "c"].map((id) => send(id, { "a@example.invalid": "bounced" })));
    let time = Date.now();
    await pushFailedSends(queued, () => (time += SEND_PUSH_LIMITS.passMs / 2));
    expect(queue.send).toHaveBeenCalledExactlyOnceWith(task, { delaySeconds: 0 });
  });

  it("does not push what had failed before the migration", async () => {
    const sent = pushService();
    await send("send_old", { "a@example.invalid": "bounced", "b@example.invalid": "failed" });
    await held("send_held", "too_late");
    const backfill = env.TEST_MIGRATIONS.find((migration) => migration.name.startsWith("0066"))!;
    await env.MAIL_CATALOG.batch(
      backfill.queries
        .filter((query) => query.includes("INSERT"))
        .map((query) => env.MAIL_CATALOG.prepare(query)),
    );
    expect(await pushFailedSends(configured)).toMatchObject({ failed: 0 });
    expect(sent).toHaveLength(0);
  });

  it("runs in the hourly sweep, also without a delivery event", async () => {
    const sent = pushService();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await held("send_late", "too_late");
    await worker.scheduled(createScheduledController({ cron: HOURLY_CRON }), {
      ...env,
      ...configured,
    });
    expect(await Promise.all(sent)).toEqual([
      expect.objectContaining({ title: "Scheduled mail not sent", tag: "send:send_late" }),
    ]);
  });

  it("tells nobody whose grant no longer reads mail", async () => {
    const sent = pushService();
    await send("send_a", { "a@example.invalid": "bounced" });
    const limited = { ...configured, MAIL_GRANTS: grants(["mail:send"]) };
    expect(await pushFailedSends(limited)).toEqual({ failed: 1, pushed: 1, accepted: 0 });
    expect(sent).toHaveLength(0);
  });

  it("follows the delivery event that reports the failure", async () => {
    const sent = pushService();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await send("send_a", { "a@example.invalid": "pending" });
    const message = {
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
      body: {
        type: "cf.email.sending.message.bounced",
        source: { type: "email.sending", zoneId: "synthetic", domain: "example.invalid" },
        metadata: {
          eventSchemaVersion: 1,
          accountId: "synthetic",
          eventSubscriptionId: "synthetic",
          eventTimestamp: "2026-12-24T18:00:00Z",
        },
        payload: {
          eventId: crypto.randomUUID(),
          messageId: "<send_a@provider.invalid>",
          sender: "sender@example.invalid",
          recipient: "a@example.invalid",
          terminal: true,
          delivery: { status: "bounced" },
        },
      },
    };
    await worker.queue(
      { queue: "fumi-delivery-events", messages: [message] } as unknown as MessageBatch,
      { ...env, ...configured },
    );
    expect(message.ack).toHaveBeenCalledOnce();
    expect(await Promise.all(sent)).toEqual([
      expect.objectContaining({ title: "Mail not delivered", path: "/sent/sent_send_a" }),
    ]);
  });
});
