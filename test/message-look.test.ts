import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import type { WorkflowStep } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  lookAtMessage,
  lookStep,
  MESSAGE_LOOK_LIMITS,
  nextLook,
} from "../src/processing/message-look.ts";
import { parseMailTask } from "../src/shared/mail-tasks.ts";

// Synthetic rows only. What a look does is tested in plugin-observers.test.ts.
const MINUTE = 60_000;
const NOW = Date.UTC(2027, 0, 2);
const KEY = "ingest/2027-01-02/01234567-89ab-4def-8123-456789abcdef/raw.eml";
const next = (age = 0, status?: Parameters<typeof nextLook>[4]) =>
  nextLook(env.MAIL_CATALOG, KEY, NOW - age, NOW, status);

const job = (state: string, due: number, lease = 0) =>
  env.MAIL_CATALOG.prepare(
    `INSERT OR REPLACE INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,
      next_attempt_at,lease_until,updated_at) VALUES(?,'synthetic',0,1,?,?,?,0)`,
  )
    .bind(KEY, state, NOW + due, lease && NOW + lease)
    .run();
const offer = (state: string, due: number, values: Record<string, number> = {}) =>
  env.MAIL_CATALOG.prepare(
    `INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
      extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,request_sha256,
      grant_fields_json,state,attempts,attempt_expires_at,reconciliation_attempts,next_attempt_at,
      lease_until,created_at,updated_at)
    VALUES(?,?,?,1,1,'synthetic',0,'synthetic','synthetic','{}','{}','synthetic','[]',?,?,?,?,?,?,0,0)`,
  )
    .bind(
      crypto.randomUUID(),
      KEY,
      `owner:${crypto.randomUUID()}`,
      state,
      values["attempts"] ?? 1,
      NOW + (values["expires"] ?? 0),
      values["asked"] ?? 0,
      NOW + due,
      NOW + (values["lease"] ?? 0),
    )
    .run();
/** A row granted a code, made `age` ago; its next try is far off. */
const code = (state: string, age: number, lease = 0, input = '{"signIn":{},"text":""}') =>
  env.MAIL_CATALOG.prepare(
    `INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
      extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,request_sha256,
      grant_fields_json,state,attempts,attempt_expires_at,reconciliation_attempts,next_attempt_at,
      lease_until,created_at,updated_at)
    VALUES(?,?,?,1,1,'synthetic',0,'synthetic','synthetic','{}',json_object('input',json(?)),
      'synthetic','["signIn"]',?,5,0,5,?,?,?,0)`,
  )
    .bind(
      crypto.randomUUID(),
      KEY,
      `owner:${crypto.randomUUID()}`,
      input,
      state,
      NOW + 600 * MINUTE,
      lease && NOW + lease,
      NOW - age,
    )
    .run();
/** The same for an observer's copy, whose last try began `tried` ago and has no answer yet when
 * `failure` is null. */
const copy = (age: number, tried = age, failure: string | null = "synthetic") =>
  env.MAIL_CATALOG.prepare(
    `INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,state,attempts,
      failure_code,next_attempt_at,grant_fields_json,payload_json,request_sha256,created_at,updated_at)
    VALUES(?,?,'synthetic','synthetic-observer',1,'pending',1,?,?,'["signIn"]','{}','synthetic',?,?)`,
  )
    .bind(crypto.randomUUID(), KEY, failure, NOW + 600 * MINUTE, NOW - age, NOW - tried)
    .run();
const payloads = async () =>
  (
    await env.MAIL_CATALOG.prepare(
      `SELECT state,payload_json FROM routing_dispatch_outbox
      UNION ALL SELECT state,payload_json FROM plugin_deliveries`,
    ).all()
  ).results;
const delivery = (plugin: string, due: number, state = "pending") =>
  env.MAIL_CATALOG.prepare(
    `INSERT INTO plugin_deliveries(operation_id,raw_key,plugin_id,state,next_attempt_at,result_json,created_at,updated_at)
      VALUES(?,?,?,?,?,'{"reason":"code"}',0,0)`,
  )
    .bind(crypto.randomUUID(), KEY, plugin, state, NOW + due)
    .run();

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    ["routing_dispatch_jobs", "routing_dispatch_outbox", "plugin_deliveries"].map((table) =>
      env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`),
    ),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("when a message is looked at again", () => {
  it("is never while nothing of it is open", async () => {
    expect(await next()).toBeNull();
    await job("complete", -MINUTE);
    await offer("not_applicable", -MINUTE);
    // Asked about as often as allowed, and offered as often as allowed.
    await offer("uncertain", -MINUTE, { asked: 5 });
    await offer("retry", -MINUTE, { attempts: 5 });
    await delivery("synthetic-observer", -MINUTE, "handled");
    // An offer that its decided job no longer needs.
    await offer("retry", MINUTE);
    // A push is tried once.
    await delivery("web-push", MINUTE);
    expect(await next()).toBeNull();
  });

  it("is when the first of its rows is due", async () => {
    await delivery("synthetic-observer", 9 * MINUTE);
    expect(await next()).toBe(9 * MINUTE);
    await job("waiting", MINUTE, 8 * MINUTE);
    expect(await next()).toBe(8 * MINUTE);
    await offer("uncertain", MINUTE, { expires: 7 * MINUTE });
    expect(await next()).toBe(7 * MINUTE);
    await offer("sending", 0, { lease: 6 * MINUTE });
    expect(await next()).toBe(6 * MINUTE);
    await offer("retry", MINUTE);
    expect(await next()).toBe(MINUTE);
  });

  it("comes further apart as the message ages, and then leaves it to the scheduled pass", async () => {
    await job("waiting", -MINUTE);
    expect(await next()).toBe(MESSAGE_LOOK_LIMITS.gapMs);
    expect(await next(50 * MINUTE)).toBe(5 * MINUTE);
    expect(await next(60 * MINUTE)).toBeNull();
    await delivery("synthetic-observer", -MINUTE);
    expect(await next(60 * MINUTE)).toBe(6 * MINUTE);
    expect(await next(MESSAGE_LOOK_LIMITS.endMs)).toBeNull();
  });

  it("waits longer for a message that routing holds", async () => {
    await job("held", MINUTE / 2);
    expect(await next()).toBe(5 * MINUTE);
    expect(await next(55 * MINUTE)).toBe(5.5 * MINUTE);
    expect(await next(60 * MINUTE)).toBeNull();
  });

  it("does nothing while dispatch is off, which a full scan follows", async () => {
    await offer("uncertain", MINUTE);
    await delivery("synthetic-observer", MINUTE);
    expect(await next(0, "disabled")).toBeNull();
  });

  it("comes soon for a message that a Worker with an older rule set did not route", async () => {
    expect(await next(0, "stale")).toBe(MINUTE);
    expect(await next(60 * MINUTE, "stale")).toBeNull();
  });

  it("is when a code or a link has to leave D1, whatever dispatch does", async () => {
    await code("handled", 0);
    await code("uncertain", 0, 0, "{}");
    expect(await next()).toBeNull();
    await code("uncertain", MINUTE);
    expect(await next()).toBe(14 * MINUTE);
    await copy(2 * MINUTE);
    for (const status of ["disabled", "paused", "stale", "complete"] as const)
      // oxlint-disable-next-line no-await-in-loop -- One answer of dispatch at a time.
      expect(await next(0, status)).toBe(status === "stale" ? MINUTE : 13 * MINUTE);
    // One that is being sent is left to its try.
    await code("sending", 14 * MINUTE, 3 * MINUTE);
    expect(await next(0, "disabled")).toBe(3 * MINUTE);
    await code("retry", 20 * MINUTE);
    expect(await next(MESSAGE_LOOK_LIMITS.endMs, "disabled")).toBe(MESSAGE_LOOK_LIMITS.gapMs);
  });

  it("leaves the code of a try under way to its answer, for a minute", async () => {
    await copy(15 * MINUTE, MINUTE / 4, null);
    expect(await next(0, "disabled")).toBe(0.75 * MINUTE);
  });

  it("only asks about offers that left while dispatch is paused", async () => {
    await job("waiting", MINUTE);
    await offer("retry", MINUTE);
    await delivery("synthetic-observer", MINUTE);
    expect(await next(0, "paused")).toBeNull();
    await offer("uncertain", 2 * MINUTE);
    expect(await next(0, "paused")).toBe(2 * MINUTE);
  });
});

describe("a look", () => {
  it("removes codes and links after 15 minutes, also when the rules cannot be read", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await code("retry", 15 * MINUTE);
    await code("uncertain", 15 * MINUTE);
    await copy(15 * MINUTE);
    const session = env.MAIL_CATALOG.withSession("first-primary");
    vi.spyOn(env.MAIL_CATALOG, "withSession")
      .mockImplementation(() => {
        throw new Error("synthetic outage");
      })
      .mockReturnValueOnce(session);
    await expect(lookAtMessage(env, KEY, NOW, { now: () => NOW })).rejects.toThrow();
    expect(await payloads()).toEqual([
      { state: "dead", payload_json: '{"input":{}}' },
      { state: "uncertain", payload_json: '{"input":{}}' },
      { state: "dead", payload_json: null },
    ]);
  });
});

describe("the last step of a new message", () => {
  const step = (run = async (work: () => Promise<unknown>) => work()) =>
    ({
      do: (_name: string, _config: unknown, work: () => Promise<unknown>) => run(work),
    }) as unknown as WorkflowStep;
  const queue = () => ({ send: vi.fn(async () => ({}) as QueueSendResponse) });
  const queued = (MAIL_TASKS: ReturnType<typeof queue>) => ({
    MAIL_CATALOG: env.MAIL_CATALOG,
    MAIL_TASKS,
  });

  it("queues a look when something of it is due, and nothing otherwise", async () => {
    const tasks = queue();
    await lookStep(queued(tasks), step(), KEY, "complete");
    expect(tasks.send).not.toHaveBeenCalled();
    await delivery("synthetic-observer", Date.now() - NOW + 2 * MINUTE);
    await lookStep(queued(tasks), step(), KEY, "complete");
    const [task, options] = tasks.send.mock.calls[0] as unknown as [unknown, QueueSendOptions];
    expect(parseMailTask(task)).toMatchObject({ task: "look_at_message", rawKey: KEY });
    expect(options.delaySeconds).toBeGreaterThan(110);
    expect(options.delaySeconds).toBeLessThanOrEqual(120);
  });

  it("queues one for a message that could not be routed or given, and never fails the Workflow", async () => {
    const tasks = queue();
    for (const routed of [null, "invalid_config"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- One queued look each.
      await lookStep(queued(tasks), step(), KEY, routed);
      expect(tasks.send).toHaveBeenLastCalledWith(expect.anything(), { delaySeconds: 60 });
    }
    expect(tasks.send).toHaveBeenCalledTimes(2);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    tasks.send.mockRejectedValue(new Error("synthetic Queue outage"));
    await lookStep(queued(tasks), step(), KEY, null);
    expect(error).toHaveBeenCalled();
  });
});
