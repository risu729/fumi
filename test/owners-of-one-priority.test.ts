import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OfferResult, PluginOfferRequest } from "../src/routing/plugin-offer.ts";
import * as delivery from "../src/routing/routing-dispatch-delivery.ts";
import { activateRoutingDispatch } from "../src/routing/routing-dispatch-control.ts";
import { offerSmsOwners } from "../src/routing/routing-dispatch-ingress.ts";
import { dispatchRoutingSource, repairRoutingDispatch } from "../src/routing/routing-dispatch.ts";
import type { RoutingDispatchRuntime } from "../src/routing/routing-dispatch-transport.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";
import { clearMail, insertSms } from "./synthetic-live-mail.ts";

// Synthetic SMS, senders and owners only.
const SHOP = "+81000000011";
const BANK = "+81000000012";
let clock: number;

/** The contract of an exclusive owner (docs/plugins.md#owners-of-one-priority): it claims a
 * code only for a session of its own that waits for one from this sender, and once. */
function guarded(sender: string, waiting: boolean) {
  const owner = {
    waiting,
    used: [] as string[],
    answer({ input }: PluginOfferRequest): OfferResult {
      const { from, signIn } = input as { from: string; signIn: { codes: { value: string }[] } };
      const code = signIn.codes[0]?.value;
      if (!owner.waiting || from !== sender || !code) return "not_applicable";
      owner.waiting = false;
      owner.used.push(code);
      return "handled";
    },
  };
  return owner;
}

type Retry = "none" | "short" | "long";
type Answer = (request: PluginOfferRequest) => OfferResult | "lost" | Promise<OfferResult | "lost">;

/** Adopts owners that all want every SMS with a code, with these priorities and answers. */
async function adopt(owners: Record<string, { priority: number; answer: Answer; retry?: Retry }>) {
  const ids = Object.keys(owners);
  await storeRuleSet({
    revision: 1,
    generation: 1,
    enabled: true,
    routing: {
      configJson: JSON.stringify({
        schemaVersion: 1,
        adoptions: ids.map((pluginId) => ({
          pluginId,
          ref: pluginId,
          priority: owners[pluginId]!.priority,
          enabled: true,
        })),
        rules: [],
        fallback: "leave",
      }),
      manifests: ids.map((pluginId) => ({
        json: JSON.stringify({
          schemaVersion: 1,
          pluginId,
          version: "1.0.0",
          protocol: "fumi-offer-v1",
          mode: "exclusive",
          inputFields: ["channel", "hasCode"],
          offerInputFields: ["channel", "from", "signIn"],
          capabilities: ["offer"],
          match: 'channel == "sms" && hasCode',
          retry: owners[pluginId]!.retry,
        }),
      })),
    },
    notifyReceivedAfter: "2026-11-01T00:00:00.000Z",
  });
  expect(await activateRoutingDispatch(env)).toBe("active");
  const asked: string[] = [];
  const runtime: RoutingDispatchRuntime = {
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    notification: { insert: vi.fn(), send: vi.fn() },
    transport: {
      rpcServices: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            async offer(request) {
              asked.push(id);
              const result = await owners[id]!.answer(request as PluginOfferRequest);
              if (result === "lost") throw new Error("Synthetic connection loss");
              return { schemaVersion: 1, operationId: request.operationId, result };
            },
            receipt: async (request) => ({ ...request, result: "not_found" }),
          },
        ]),
      ),
    },
  };
  return { runtime, asked };
}

const sms = async (sender = SHOP) =>
  (
    await insertSms(env.MAIL_CATALOG, [
      {
        at: new Date(clock).toISOString(),
        sender,
        line: "+81000000001",
        body: "Your verification code is 482913",
      },
    ])
  )[0]!.rawKey;
const lanes = async () =>
  (
    await env.MAIL_CATALOG.prepare(
      "SELECT target_id,state,failure_code,attempts,payload_json FROM routing_dispatch_outbox ORDER BY lane",
    ).all<{ target_id: string; state: string; failure_code: string; payload_json: string }>()
  ).results;
const states = async () =>
  Object.fromEntries((await lanes()).map(({ target_id, state }) => [target_id, state]));
const job = () =>
  env.MAIL_CATALOG.prepare("SELECT state,failure_code,outcome FROM routing_dispatch_jobs").first<
    Record<string, string>
  >();

beforeAll(() => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  clock = Date.now();
  await clearMail(env.MAIL_CATALOG);
  await clearRoutingConfiguration();
  await env.MAIL_CATALOG.exec(
    "DELETE FROM routing_dispatch_outbox; DELETE FROM routing_dispatch_jobs; DELETE FROM routing_dispatch_control;",
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Both ways an owner is asked: at receipt, and by routing. */
const WAYS = {
  "at receipt": offerSmsOwners,
  "by routing": dispatchRoutingSource,
} as const;

describe.each(Object.entries(WAYS))("owners of one priority, asked %s (#809)", (_way, route) => {
  it("asks them at once, and only the one with a session for the code takes it", async () => {
    const shop = guarded(SHOP, true);
    const bank = guarded(BANK, true);
    // Each answers only when both have been asked.
    let both = () => {};
    const asking = new Promise<void>((resolve) => (both = resolve));
    const { runtime, asked } = await adopt({
      bank: {
        priority: 1,
        answer: async (request) => {
          await asking;
          return bank.answer(request);
        },
      },
      shop: {
        priority: 1,
        answer: (request) => {
          both();
          return shop.answer(request);
        },
      },
      later: { priority: 2, answer: () => "handled" },
    });
    await route(env, await sms(SHOP), runtime);
    expect(asked.toSorted()).toEqual(["bank", "shop"]);
    expect(shop.used).toEqual(["482913"]);
    expect(bank).toMatchObject({ used: [], waiting: true });
    expect(await states()).toEqual({ bank: "not_applicable", shop: "handled" });
    expect(await job()).toMatchObject({ state: "complete", outcome: null });
  });

  it("leaves a code that no owner waits for to the next priority", async () => {
    const shop = guarded(SHOP, false);
    const bank = guarded(BANK, true);
    const { runtime, asked } = await adopt({
      bank: { priority: 1, answer: bank.answer },
      shop: { priority: 1, answer: shop.answer },
      later: { priority: 2, answer: () => "not_applicable" },
    });
    await route(env, await sms(SHOP), runtime);
    expect([shop.used, bank.used]).toEqual([[], []]);
    expect(asked).toHaveLength(3);
    expect(asked[2]).toBe("later");
  });

  it("asks a busy one again without the others, before the next priority", async () => {
    const busy = vi.fn<() => OfferResult>().mockReturnValueOnce("retryable_error");
    busy.mockReturnValue("handled");
    const { runtime, asked } = await adopt({
      bank: { priority: 1, answer: busy },
      shop: { priority: 1, answer: () => "not_applicable" },
      later: { priority: 2, answer: () => "handled" },
    });
    await route(env, await sms(), runtime);
    expect(asked.toSorted()).toEqual(["bank", "bank", "shop"]);
    expect(await states()).toEqual({ bank: "handled", shop: "not_applicable" });
  });

  it("ends the retry of one when another has handled the message", async () => {
    const { runtime, asked } = await adopt({
      bank: { priority: 1, answer: () => "retryable_error" },
      shop: { priority: 1, answer: () => "handled" },
    });
    await route(env, await sms(), runtime);
    expect(asked).toHaveLength(2);
    const [bank] = await lanes();
    expect(bank).toMatchObject({ state: "not_applicable", failure_code: "other_owner_handled" });
    expect(bank!.payload_json).not.toContain("482913");
    clock += 60_000;
    await dispatchRoutingSource(env, await onlyKey(), runtime);
    expect(asked).toHaveLength(2);
  });

  it("asks no later owner while the answer of one is lost", async () => {
    const lost = await adopt({
      bank: { priority: 1, answer: () => "lost" },
      shop: { priority: 1, answer: () => "not_applicable" },
      later: { priority: 2, answer: () => "handled" },
    });
    await route(env, await sms(), lost.runtime);
    expect(lost.asked.toSorted()).toEqual(["bank", "shop"]);
    expect(await states()).toEqual({ bank: "uncertain", shop: "not_applicable" });
    expect(await job()).toMatchObject({ state: "waiting", failure_code: "owner_uncertain" });
  });

  it("closes the message when one handles it and the answer of another is lost", async () => {
    const { runtime, asked } = await adopt({
      bank: { priority: 1, answer: () => "lost" },
      shop: { priority: 1, answer: () => "handled" },
    });
    await route(env, await sms(), runtime);
    expect(await states()).toEqual({ bank: "uncertain", shop: "handled" });
    expect(await job()).toMatchObject({ state: "complete" });
    // The lookup says that the lost offer never arrived: it is not made again.
    clock += 60_000;
    await repairRoutingDispatch(env, runtime);
    expect((await lanes())[0]).toMatchObject({
      state: "not_applicable",
      failure_code: "other_owner_handled",
    });
    expect(asked).toHaveLength(2);
  });

  it("closes the message for the first by ID when two say that they handled it", async () => {
    const { runtime } = await adopt({
      shop: { priority: 1, answer: () => "handled" },
      bank: { priority: 1, answer: () => "handled" },
    });
    await env.MAIL_CATALOG.exec(
      "INSERT OR REPLACE INTO mail_state_start(id,start_at) VALUES(1,'2026-01-01T00:00:00.000Z')",
    );
    await route(env, await sms(), runtime);
    expect(await states()).toEqual({ bank: "handled", shop: "handled" });
    expect(await env.MAIL_CATALOG.prepare("SELECT actor FROM mail_states").first("actor")).toBe(
      "owner:bank",
    );
  });

  it("keeps what one answered when the offer to another cannot be made", async () => {
    const { attemptOffer } = delivery;
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    vi.spyOn(delivery, "attemptOffer").mockImplementation((turn, offer) =>
      offer.lane === "owner:bank"
        ? Promise.reject(new Error("Synthetic outage"))
        : attemptOffer(turn, offer),
    );
    const { runtime } = await adopt({
      bank: { priority: 1, answer: () => "handled" },
      shop: { priority: 1, answer: () => "handled" },
    });
    await route(env, await sms(), runtime);
    expect(await states()).toEqual({ shop: "handled" });
    expect(lines.map((line) => JSON.parse(line) as unknown)).toContainEqual(
      expect.objectContaining({ event: "owner_offer", pluginId: "bank" }),
    );
    expect(await job()).toMatchObject({ state: "complete" });
  });
});

it("makes no retry once the answer of another owner was given up", async () => {
  const { runtime, asked } = await adopt({
    bank: { priority: 1, answer: () => "lost" },
    shop: { priority: 1, answer: () => "retryable_error" },
  });
  const rawKey = await sms();
  await dispatchRoutingSource(env, rawKey, runtime);
  await env.MAIL_CATALOG.exec(
    "UPDATE routing_dispatch_outbox SET failure_code='reconciliation_exhausted',reconciliation_attempts=99 WHERE state='uncertain'",
  );
  const before = asked.length;
  clock += 60_000;
  await dispatchRoutingSource(env, rawKey, runtime);
  expect(asked).toHaveLength(before);
  expect((await lanes())[1]).toMatchObject({
    state: "not_applicable",
    failure_code: "other_owner_uncertain",
  });
  // The rules decide.
  expect(await job()).toMatchObject({ outcome: "leave" });
});

it("leaves a paused dispatch to a later pass, while another retry is still to come", async () => {
  const { runtime } = await adopt({
    bank: { priority: 1, answer: () => "retryable_error", retry: "short" },
    shop: { priority: 1, answer: () => "retryable_error", retry: "long" },
  });
  const waits: number[] = [];
  const rawKey = await sms();
  const offered = await offerSmsOwners(env, rawKey, {
    ...runtime,
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
      // Before the third offer to `bank`; `shop` is due in 10 seconds.
      if (waits.length === 2)
        await env.MAIL_CATALOG.exec("UPDATE routing_dispatch_control SET paused=1");
    },
  });
  expect(waits).toEqual([1000, 2000]);
  expect(offered).toMatchObject({ result: "retry", sends: 4 });
});

const onlyKey = async () =>
  (await env.MAIL_CATALOG.prepare("SELECT raw_key FROM routing_dispatch_jobs").first<{
    raw_key: string;
  }>())!.raw_key;
