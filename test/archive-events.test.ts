import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { recoverSource } from "../src/processing/archive-recovery.ts";
import {
  PROCESSING_CHECK_INTERVAL_MS,
  processingInstanceId,
} from "../src/processing/processing-jobs.ts";
import { smsInstanceId } from "../src/processing/sms-processing.ts";
import { ARCHIVE_EVENTS_QUEUE } from "../worker-runtime.ts";
import {
  bindings,
  clearArchive,
  created,
  putMail,
  putSmsBody,
  queued,
  sources,
  started,
} from "./synthetic-archive.ts";

// What fumi does when R2 tells of a receipt (#778). Synthetic mail and SMS only.
const receiptOf = (rawKey: string) => rawKey.replace(/raw\.(eml|json)$/, "receipt.json");
/** As R2 sends it. */
const message = (key: string, attempts = 1, body?: unknown) => ({
  id: crypto.randomUUID(),
  timestamp: new Date(),
  body: body ?? {
    account: "synthetic",
    action: "PutObject",
    bucket: "synthetic",
    object: { key, size: 1, eTag: "synthetic" },
    eventTime: "2027-01-02T00:00:00.000Z",
  },
  attempts,
  ack: vi.fn(),
  retry: vi.fn(),
});
const deliver = (...messages: ReturnType<typeof message>[]) =>
  worker.queue({ queue: ARCHIVE_EVENTS_QUEUE, messages } as unknown as MessageBatch, bindings);
/** The event of one message, the `attempts`th time that it comes. */
async function event(rawKey: string, attempts: number) {
  const one = message(receiptOf(rawKey), attempts);
  await deliver(one);
  return one;
}

beforeAll(() => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await clearArchive();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("an event of R2", () => {
  it("costs one query and no R2 call when the request did its work", async () => {
    const mail = await putMail("2026-11-10");
    await recoverSource(bindings, mail);
    created.mockClear();
    const calls = (["head", "get", "list", "put"] as const).map((name) =>
      vi.spyOn(env.MAIL_ARCHIVE, name),
    );
    const session = vi.spyOn(env.MAIL_CATALOG, "withSession");
    const one = await event(mail, 1);
    expect(one.ack).toHaveBeenCalledOnce();
    expect(one.retry).not.toHaveBeenCalled();
    expect(session).toHaveBeenCalledOnce();
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(started()).toEqual([]);
  });

  it("leaves a mail to its own request for a minute, then brings it in", async () => {
    const rawKey = await putMail("2026-11-10");
    const first = await event(rawKey, 1);
    expect(first.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(first.ack).not.toHaveBeenCalled();
    expect(await sources()).toEqual([]);

    const second = await event(rawKey, 2);
    expect(second.ack).toHaveBeenCalledOnce();
    expect(await sources()).toMatchObject([
      { raw_key: rawKey, raw_state: "present", receipt_state: "valid" },
    ]);
    expect(started()).toEqual([processingInstanceId(rawKey)]);
  });

  it("starts a live mail that is in the catalog and was never handed over", async () => {
    const rawKey = await putMail("2026-11-10");
    await recoverSource(bindings, rawKey);
    created.mockClear();
    // The object of its head start claimed the job and stopped before it asked for the Workflow.
    await env.MAIL_CATALOG.prepare(
      "UPDATE processing_jobs SET state='running',dispatched_at=NULL,next_check_at=?",
    )
      .bind(Date.now() - 60_000 + PROCESSING_CHECK_INTERVAL_MS)
      .run();
    expect((await event(rawKey, 1)).retry).toHaveBeenCalledOnce();
    expect((await event(rawKey, 2)).ack).toHaveBeenCalledOnce();
    expect(started()).toEqual([processingInstanceId(rawKey)]);
  });

  it("comes again while Workflows refuses the start", async () => {
    const rawKey = await putMail("2026-11-10");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    created.mockRejectedValueOnce(new Error("synthetic outage"));
    created.mockRejectedValueOnce(new Error("synthetic outage"));
    const one = await event(rawKey, 2);
    expect(one.ack).not.toHaveBeenCalled();
    expect(one.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    // A minute later the claim of this try holds the job no more.
    expect((await event(rawKey, 3)).retry).toHaveBeenCalledOnce();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    expect((await event(rawKey, 3)).ack).toHaveBeenCalledOnce();
  });

  it("starts nothing for imported mail, whose importer does", async () => {
    const rawKey = await putMail("2026-11-10");
    await recoverSource(bindings, rawKey);
    created.mockClear();
    await env.MAIL_CATALOG.exec("DELETE FROM processing_jobs");
    await env.MAIL_CATALOG.prepare(
      "UPDATE archive_sources SET source_kind='gmail',receipt_snapshot=NULL,forward_status=NULL,notify_events=0",
    ).run();
    expect((await event(rawKey, 1)).ack).toHaveBeenCalledOnce();
    expect(started()).toEqual([]);
  });

  it("stores an SMS that the catalog lacks, and starts it", async () => {
    const rawKey = await putSmsBody();
    await env.MAIL_ARCHIVE.put(receiptOf(rawKey), JSON.stringify({ status: "stored" }));
    expect((await event(rawKey, 1)).retry).toHaveBeenCalledOnce();
    expect((await event(rawKey, 2)).ack).toHaveBeenCalledOnce();
    expect(await sources()).toMatchObject([{ raw_key: rawKey }]);
    expect(started()).toEqual([smsInstanceId(rawKey)]);
  });

  it("only starts a stored SMS that was not routed: its receipt would be a new event", async () => {
    const rawKey = await putSmsBody();
    await recoverSource(bindings, rawKey);
    created.mockClear();
    const put = vi.spyOn(env.MAIL_ARCHIVE, "put");
    expect((await event(rawKey, 1)).retry).toHaveBeenCalledOnce();
    expect((await event(rawKey, 2)).ack).toHaveBeenCalledOnce();
    expect(started()).toEqual([smsInstanceId(rawKey)]);
    expect(put).not.toHaveBeenCalled();
  });

  it("gives a duplicate SMS no row", async () => {
    const envelopeId = crypto.randomUUID();
    const first = await putSmsBody(envelopeId);
    await recoverSource(bindings, first);
    const second = await putSmsBody(envelopeId);
    expect(await recoverSource(bindings, second)).toBe("settled");
    created.mockClear();
    const put = vi.spyOn(env.MAIL_ARCHIVE, "put");
    expect((await event(second, 2)).ack).toHaveBeenCalledOnce();
    expect(await sources()).toMatchObject([{ raw_key: first }]);
    expect(started()).toEqual([]);
    expect(put).not.toHaveBeenCalled();
  });

  it("records nothing of a mail whose objects were deleted since", async () => {
    const rawKey = await putMail("2026-11-10");
    await env.MAIL_ARCHIVE.delete([rawKey, receiptOf(rawKey)]);
    expect((await event(rawKey, 2)).ack).toHaveBeenCalledOnce();
    expect(await sources()).toEqual([]);
    expect(started()).toEqual([]);
  });

  it("comes again when an SMS could neither be started nor be queued for a look", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rawKey = await putSmsBody();
    await recoverSource(bindings, rawKey);
    for (let call = 0; call < 4; call++) created.mockRejectedValueOnce(new Error("outage"));
    queued.mockRejectedValueOnce(new Error("outage"));
    const one = await event(rawKey, 2);
    expect(one.ack).not.toHaveBeenCalled();
    expect(one.retry).toHaveBeenCalledOnce();
    // With its look queued the SMS is taken care of.
    expect((await event(rawKey, 3)).ack).toHaveBeenCalledOnce();
    created.mockReset();
    created.mockResolvedValue({});
  });

  it("records a key that belongs to no message", async () => {
    const one = message("ingest/not-a-day/receipt.json");
    await deliver(one);
    expect(one.ack).toHaveBeenCalledOnce();
    expect(
      (await env.MAIL_CATALOG.prepare("SELECT object_key,code FROM archive_issues").all()).results,
    ).toEqual([{ object_key: "ingest/not-a-day/receipt.json", code: "invalid_key" }]);
  });
});

describe("a batch", () => {
  it("holds no message for another that fails, and logs no content", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = await putMail("2026-11-10");
    const whole = await putMail("2026-11-10");
    const head = env.MAIL_ARCHIVE.head.bind(env.MAIL_ARCHIVE);
    vi.spyOn(env.MAIL_ARCHIVE, "head").mockImplementation(async (key) => {
      if (key === broken) throw new Error("private storage detail");
      return head(key);
    });
    const messages = [
      message(receiptOf(broken), 3),
      message("", 1, { unexpected: "private body" }),
      message(receiptOf(whole), 2),
    ];
    await deliver(...messages);
    expect(messages.map(({ ack }) => ack.mock.calls.length)).toEqual([0, 0, 1]);
    expect(messages[0]!.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 120 });
    expect(messages[1]!.retry).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledTimes(2);
    expect(error.mock.calls.join()).not.toMatch(/private/);
  });

  it("comes again as a whole when D1 cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(env.MAIL_CATALOG, "withSession").mockImplementation(() => {
      throw new Error("synthetic D1 outage");
    });
    const messages = [message("ingest/a", 1), message("ingest/b", 2)];
    await deliver(...messages);
    for (const { ack, retry } of messages) {
      expect(ack).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledOnce();
    }
  });
});
