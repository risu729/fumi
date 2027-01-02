import { SCHEDULE_LIMITS } from "../src/outbound/outbound-limits.ts";
import { env } from "cloudflare:workers";
import { applyD1Migrations, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailInput, OutboundContext } from "../src/outbound/outbound-input.ts";
import {
  cancelScheduledSend,
  scheduleSend,
  sendWithUndo,
} from "../src/outbound/outbound-schedule.ts";
import {
  type OutboundScheduler,
  repairScheduledSends,
} from "../src/outbound/outbound-scheduler.ts";
import { armScheduledSends } from "../src/outbound/schedule-alarm.ts";
import { createDraft } from "../src/outbound/outbound-drafts.ts";
import { getSendStatus } from "../src/outbound/outbound-submission.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";

// The object behind the alarm of scheduled sends (ADR 0025). What one pass sends and holds is
// tested in outbound-schedule.test.ts.

const { id: ownerId, ...grant } = {
  id: "user:scheduler",
  scopes: ["mail:read", "mail:draft", "mail:send"],
  fromAddresses: ["sender@example.invalid"],
};
const owner: MailPrincipal = { id: ownerId, ...grant };
const mail: MailInput = {
  from_address: "sender@example.invalid",
  to: ["recipient@example.invalid"],
  subject: "Approved subject",
  payload: { text: "Synthetic body" },
};
const request = { mail, resolve: async () => mail };
const MINUTE = 60_000;
const send = vi.fn(async () => ({ messageId: `<${crypto.randomUUID()}@provider.invalid>` }));
const bindings = {
  MAIL_CATALOG: env.MAIL_CATALOG,
  MAIL_ARCHIVE: env.MAIL_ARCHIVE,
  MAIL_GRANTS: JSON.stringify({ [ownerId]: grant }),
  EMAIL: { send } as unknown as SendEmail,
};
const withAlarm = { ...bindings, OUTBOUND_SCHEDULER: env.OUTBOUND_SCHEDULER };

const object = () =>
  (env.OUTBOUND_SCHEDULER as DurableObjectNamespace<OutboundScheduler>).getByName("schedule");
const alarm = () => runInDurableObject(object(), (_object, state) => state.storage.getAlarm());
/** Gives the object the synthetic provider and grants, with `over` in place of theirs. */
const use = (over: Partial<Env> = {}) =>
  runInDurableObject(object(), (scheduler) => {
    Object.assign(scheduler, { env: { ...env, ...bindings, ...over }, failures: 0 });
  });
/** Moves a stored send, and with it the time it is due, as if its time had come. */
const due = (id: string, at: number) =>
  env.MAIL_CATALOG.prepare(
    "UPDATE outbound_schedules SET send_at=?,next_attempt_at=? WHERE operation_id=?",
  )
    .bind(at, at, id)
    .run();
const later = (key: string, at: number, ctx: OutboundContext = withAlarm) =>
  scheduleSend(ctx, owner, key, new Date(at).toISOString(), request);
const state = async (id: string) => (await getSendStatus(bindings, owner, id)).state;

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  send.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  await env.MAIL_CATALOG.batch(
    ["outbound_recipients", "outbound_operations", "outbound_schedules", "outbound_drafts"].map(
      (table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`),
    ),
  );
  await use();
  await runInDurableObject(object(), (_object, storage) => storage.storage.deleteAlarm());
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the alarm of scheduled sends", () => {
  it("is set for the earliest send, whichever was scheduled first", async () => {
    const hour = Date.now() + 60 * MINUTE;
    await later("second", hour);
    await vi.waitFor(async () => expect(await alarm()).toBe(hour));
    await later("first", hour - MINUTE);
    await vi.waitFor(async () => expect(await alarm()).toBe(hour - MINUTE));
    await later("third", hour + MINUTE);
    const draft = await createDraft(bindings, owner, mail);
    const waiting = await sendWithUndo(withAlarm, owner, "undo", {
      id: draft.draft_id,
      revision: 1,
    });
    const goes = "send_at" in waiting ? Date.parse(waiting.send_at) : 0;
    expect(goes).toBeLessThanOrEqual(Date.now() + SCHEDULE_LIMITS.undoSeconds * 1000);
    await vi.waitFor(async () => expect(await alarm()).toBe(goes));
  });

  it("submits what is due, then waits for the next send", async () => {
    const hour = Date.now() + 60 * MINUTE;
    const first = await later("first", hour - MINUTE);
    const second = await later("second", hour);
    await vi.waitFor(async () => expect(await alarm()).toBe(hour - MINUTE));
    await due(first.operation_id, Date.now());
    expect(await runDurableObjectAlarm(object())).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(await state(first.operation_id)).toBe("accepted");
    expect(await alarm()).toBe(hour);
    // One that was taken back costs a wake, and then nothing waits.
    await cancelScheduledSend(bindings, owner, second.operation_id);
    expect(await runDurableObjectAlarm(object())).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(await alarm()).toBeNull();
  });

  it("fires by itself at the time", async () => {
    const at = Date.now() + 1_500;
    const { operation_id } = await later("soon", at);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { timeout: 8_000, interval: 50 });
    expect(Date.now()).toBeGreaterThanOrEqual(at);
    await vi.waitFor(async () => expect(await state(operation_id)).toBe("accepted"));
  });

  it("keeps an earlier wake that was asked for while it ran", async () => {
    const hour = Date.now() + 60 * MINUTE;
    const first = await later("first", hour - MINUTE);
    await later("second", hour);
    await vi.waitFor(async () => expect(await alarm()).toBe(hour - MINUTE));
    await due(first.operation_id, Date.now());
    const earlier = hour - 30 * MINUTE;
    send.mockImplementationOnce(async () => {
      await object().arm(earlier);
      return { messageId: "<synthetic@provider.invalid>" };
    });
    await runDurableObjectAlarm(object());
    expect(await alarm()).toBe(earlier);
  });

  it("wakes again soon for a send that met a transient failure", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { operation_id } = await later("transient", Date.now() + 60 * MINUTE);
    await vi.waitFor(async () => expect(await alarm()).not.toBeNull());
    await due(operation_id, Date.now());
    const get = async () => {
      throw new Error("private storage diagnostic");
    };
    await use({ MAIL_ARCHIVE: { get } as unknown as R2Bucket });
    const before = Date.now();
    await runDurableObjectAlarm(object());
    expect(await alarm()).toBeGreaterThanOrEqual(before + 5_000);
    expect(await alarm()).toBeLessThanOrEqual(Date.now() + 5_000);
    expect(JSON.stringify(error.mock.calls)).toContain(operation_id);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/private storage/);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not make the next send wait for a cleanup that failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gone = await later("gone", Date.now() + 60 * MINUTE, bindings);
    await cancelScheduledSend(bindings, owner, gone.operation_id);
    const next = await later("next", Date.now() + 60 * MINUTE, bindings);
    const at = Date.now() + 30_000;
    await due(next.operation_id, at);
    await use({
      MAIL_ARCHIVE: {
        delete: async () => {
          throw new Error("synthetic");
        },
      } as unknown as R2Bucket,
    });
    // The pause after one more failure is a minute.
    await runInDurableObject(object(), (scheduler) => Object.assign(scheduler, { failures: 4 }));
    await object().arm(Date.now() + 60 * MINUTE);
    await runDurableObjectAlarm(object());
    expect(await alarm()).toBe(at);
  });

  it("does not wait behind an alarm that failed and was left in the past", async () => {
    await runInDurableObject(object(), async (scheduler, { storage }) => {
      const set = vi.spyOn(storage, "setAlarm").mockResolvedValue();
      const get = vi.spyOn(storage, "getAlarm");
      const at = Date.now() + MINUTE;
      get.mockResolvedValueOnce(Date.now() - MINUTE);
      await scheduler.arm(at);
      expect(set).toHaveBeenCalledOnce();
      expect(set.mock.calls[0]![0]).toBeLessThanOrEqual(Date.now());
      // One that is only just due is about to run.
      get.mockResolvedValueOnce(Date.now() - 100);
      await scheduler.arm(at);
      expect(set).toHaveBeenCalledOnce();
    });
  });

  it("tries again by itself, later each time, when the catalog cannot be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { operation_id } = await later("outage", Date.now() + 60 * MINUTE);
    await vi.waitFor(async () => expect(await alarm()).not.toBeNull());
    await due(operation_id, Date.now());
    await use({
      MAIL_CATALOG: {
        withSession: () => {
          throw new Error("private database diagnostic");
        },
      } as unknown as D1Database,
    });
    for (const pause of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
      const before = Date.now();
      // oxlint-disable-next-line no-await-in-loop -- Each wake follows the one that failed.
      await runDurableObjectAlarm(object());
      // oxlint-disable-next-line no-await-in-loop -- See above.
      const next = (await alarm())!;
      expect(next).toBeGreaterThanOrEqual(before + pause);
      expect(next).toBeLessThanOrEqual(Date.now() + pause);
    }
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/private database/);
    await use();
    await runDurableObjectAlarm(object());
    expect(send).toHaveBeenCalledOnce();
    expect(await alarm()).toBeNull();
  });
});

describe("a send whose alarm was lost", () => {
  const broken = (arm: () => Promise<void>) =>
    ({ getByName: () => ({ arm }) }) as unknown as DurableObjectNamespace;
  const refuses = async (): Promise<void> => {
    throw new Error("private object diagnostic");
  };

  it("asks a few times, then leaves it to the scheduled handler", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const arm = vi.fn(refuses);
    const waits: number[] = [];
    const ask = () =>
      armScheduledSends({ OUTBOUND_SCHEDULER: broken(arm) }, 1, async (ms) => waits.push(ms));
    expect(await ask()).toBe(false);
    expect(arm).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([500, 1_500]);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/private object/);
    arm.mockRejectedValueOnce(new Error("synthetic")).mockResolvedValueOnce();
    expect(await ask()).toBe(true);
    expect(arm).toHaveBeenCalledTimes(5);
  });

  it("gets it back from the scheduled handler, which leaves the send to it", async () => {
    const { operation_id } = await later("lost", Date.now() + 60 * MINUTE, bindings);
    expect(await alarm()).toBeNull();
    const at = Date.now() + 59 * MINUTE;
    await due(operation_id, at);
    expect(await repairScheduledSends(withAlarm, () => at + MINUTE)).toMatchObject({
      armed: true,
      submitted: 0,
    });
    expect(await alarm()).toBe(at);
  });

  it("gets it back from a retry with the same key", async () => {
    const at = Date.now() + 60 * MINUTE;
    await later("retried", at, bindings);
    expect(await alarm()).toBeNull();
    await later("retried", at);
    await vi.waitFor(async () => expect(await alarm()).toBe(at));
  });

  it("is submitted by the scheduled handler once it is late", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { operation_id } = await later("late", Date.now() + 60 * MINUTE, bindings);
    const at = Date.now();
    await due(operation_id, at);
    const unreachable = { ...bindings, OUTBOUND_SCHEDULER: broken(refuses) };
    // Without the pauses between the tries, which took four of this test's five seconds.
    const repair = (now: number) =>
      repairScheduledSends(
        unreachable,
        () => now,
        async () => undefined,
      );
    expect(await repair(at + 2 * MINUTE - 1)).toMatchObject({
      armed: false,
      submitted: 0,
    });
    expect(await repair(at + 2 * MINUTE)).toMatchObject({
      submitted: 1,
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it("asks for nothing while nothing waits", async () => {
    const arm = vi.fn(async () => undefined);
    const idle = { ...bindings, OUTBOUND_SCHEDULER: broken(arm) };
    expect(await repairScheduledSends(idle)).toMatchObject({ armed: null, submitted: 0 });
    expect(arm).not.toHaveBeenCalled();
  });
});
