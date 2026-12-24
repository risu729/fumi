import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import type { MailPushEnvironment } from "../src/mail-push.ts";
import { pushFailedSends } from "../src/send-push.ts";
import { openPush, pushDevice, vapidPair } from "./push-device.ts";

// Synthetic sends and subscriptions only.
const OWNER = "user:synthetic-owner";
const grants = (scopes: string[]) => JSON.stringify({ [OWNER]: { scopes, fromAddresses: [] } });
let configured: MailPushEnvironment;
let phone: Awaited<ReturnType<typeof pushDevice>>;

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
      "mail_events",
    ].map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
  phone = await pushDevice("synthetic-phone");
  await env.MAIL_CATALOG.prepare(
    "INSERT INTO web_push_subscriptions(endpoint,principal_id,p256dh,auth,created_at) VALUES(?,?,?,?,0)",
  )
    .bind(
      phone.subscription.endpoint,
      OWNER,
      phone.subscription.keys.p256dh,
      phone.subscription.keys.auth,
    )
    .run();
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

/** One send by the owner, over MCP or not: nothing in it says which. */
async function send(id: string, recipients: Record<string, string>, state = "accepted") {
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(
      `INSERT INTO outbound_operations(operation_id,principal_id,idempotency_key,input_hash,request_hash,
        from_address,input_key,receipt_key,state,provider_message_id,created_at,updated_at,subject)
      VALUES(?,?,?,'synthetic','synthetic','sender@example.invalid','synthetic','synthetic',?,?,0,0,'Synthetic subject')`,
    ).bind(id, OWNER, id, state, `<${id}@provider.invalid>`),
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

async function held(id: string, code: string, state = "needs_review") {
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO outbound_schedules(operation_id,principal_id,idempotency_key,request_hash,input_hash,
      send_at,next_attempt_at,state,failure_code,created_at,updated_at)
    VALUES(?,?,?,'synthetic','synthetic',0,0,?,?,0,0)`,
  )
    .bind(id, OWNER, id, state, code)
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

  it("pushes again when another recipient of the same mail fails", async () => {
    const sent = pushService();
    await send("send_a", { "a@example.invalid": "failed", "b@example.invalid": "pending" });
    await pushFailedSends(configured);
    await deliver("send_a", "b@example.invalid", "suppressed");
    expect(await pushFailedSends(configured)).toEqual({ failed: 1, pushed: 1, accepted: 1 });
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
    await held("send_cancelled", "draft_changed", "cancelled");
    expect(await pushFailedSends(configured)).toEqual({ failed: 3, pushed: 3, accepted: 3 });
    expect(await pushFailedSends(configured)).toEqual({ failed: 0, pushed: 0, accepted: 0 });
    expect(await Promise.all(sent)).toEqual(
      expect.arrayContaining([
        {
          title: "Mail not sent",
          body: "a@example.invalid · Synthetic subject",
          path: "/sent",
          tag: "send:send_refused",
        },
        {
          title: "Scheduled mail not sent",
          body: "Its time passed before fumi could send it.",
          path: "/sent",
          tag: "send:send_late",
        },
        {
          title: "Scheduled mail not sent",
          body: "It needs another look.",
          path: "/sent",
          tag: "send:send_other",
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
