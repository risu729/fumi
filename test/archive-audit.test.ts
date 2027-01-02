import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_GRACE_MS, auditPage } from "../src/catalog/archive-audit.ts";
import { readCheckpoint } from "../src/catalog/catalog.ts";
import {
  ARCHIVE_AUDIT,
  auditRecentArchive,
  auditWholeArchive,
  recoverSource,
  startArchiveAudit,
} from "../src/processing/archive-recovery.ts";
import { smsInstanceId } from "../src/processing/sms-processing.ts";
import { clearMail } from "./synthetic-live-mail.ts";

// What the audits of the archive find and bring in (#778). Synthetic mail and SMS only.
const bytes = new TextEncoder().encode("Subject: Synthetic\r\n\r\nBody\r\n");
const DAY_MS = 24 * 60 * 60_000;
/** Objects carry the time of their upload, so an audit at this time has passed the grace. */
const later = () => Date.now() + AUDIT_GRACE_MS + 1000;
const dayAt = (at: number) => new Date(at).toISOString().slice(0, 10);

const created = vi.fn(async (_instance: { id: string }) => ({}));
const queued = vi.fn(async (_task: unknown, _options: unknown) => ({}));
/** No Workflow runs here: each start is only noted. */
const bindings = {
  ...env,
  MAIL_TASKS: { send: queued },
  MAIL_PROCESSING: {
    create: created,
    createBatch: async ({ instances }: { instances: { id: string }[] }) => {
      for (const instance of instances) void created(instance);
      return { created: instances, errors: [] };
    },
    get: async () => ({ status: async () => ({ status: "queued" }) }),
  },
} as unknown as Env;

async function digest(body: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", body)).toHex();
}

/** A mail of a UTC day as its request leaves it in R2. */
async function putMail(day: string, { receipt = true, id = crypto.randomUUID() as string } = {}) {
  const prefix = `ingest/${day}/${id}`;
  const rawKey = `${prefix}/raw.eml`;
  const receivedAt = `${day}T00:00:00.000Z`;
  const sha256 = await digest(bytes);
  const envelope = { from: "sender@example.invalid", to: "recipient@example.invalid" };
  await env.MAIL_ARCHIVE.put(rawKey, bytes, {
    sha256: await crypto.subtle.digest("SHA-256", bytes),
    customMetadata: {
      schemaVersion: "1",
      ingestId: id,
      receivedAt,
      sha256,
      envelopeFrom: envelope.from,
      envelopeTo: envelope.to,
      eventNotifications: "1",
    },
  });
  if (receipt)
    await env.MAIL_ARCHIVE.put(
      `${prefix}/receipt.json`,
      JSON.stringify({
        schemaVersion: 1,
        ingestId: id,
        receivedAt,
        envelope,
        reportedRawSize: bytes.byteLength,
        archive: { status: "stored", key: rawKey, size: bytes.byteLength, sha256 },
        forward: { status: "forwarded" },
      }),
    );
  return rawKey;
}

/** The body of an SMS as its request stores it first, before the receipt and the row. */
async function putSmsBody(envelopeId: string = crypto.randomUUID(), event = "sms:received") {
  const receivedAt = new Date().toISOString();
  const body = new TextEncoder().encode(
    JSON.stringify({
      deviceId: "synthetic-device",
      event,
      id: envelopeId,
      payload: {
        messageId: "synthetic-message",
        message: "Synthetic text",
        sender: "+81000000009",
        recipient: "+817000000000",
        simNumber: 1,
        receivedAt: "2026-12-10T20:15:00.000+09:00",
      },
    }),
  );
  const rawKey = `sms/${receivedAt.slice(0, 10)}/${crypto.randomUUID()}/raw.json`;
  await env.MAIL_ARCHIVE.put(rawKey, body, {
    customMetadata: {
      schemaVersion: "1",
      receivedAt,
      sha256: await digest(body),
      signature: "verified",
    },
  });
  return rawKey;
}

const sources = async () =>
  (
    await env.MAIL_CATALOG.prepare(
      "SELECT raw_key,raw_state,receipt_state FROM archive_sources ORDER BY raw_key",
    ).all<{ raw_key: string; raw_state: string; receipt_state: string }>()
  ).results;
const started = () => created.mock.calls.map(([{ id }]) => id);
const logged = (spy: { mock: { calls: unknown[][] } }, event: string) =>
  spy.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter((entry) => entry["event"] === event);
const checkpoint = () => readCheckpoint(env.MAIL_CATALOG.withSession("first-primary"));

beforeAll(() => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  const { objects } = await env.MAIL_ARCHIVE.list();
  if (objects.length > 0) await env.MAIL_ARCHIVE.delete(objects.map(({ key }) => key));
  await clearMail(env.MAIL_CATALOG);
  await env.MAIL_CATALOG.exec(
    "DELETE FROM archive_issues; UPDATE archive_scan SET cursor=NULL,revision=0,pass=0 WHERE id=1;",
  );
  created.mockClear();
  queued.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the hourly audit", () => {
  it("lists the last three UTC days of mail and SMS, and nothing older, by default", async () => {
    const list = vi.spyOn(env.MAIL_ARCHIVE, "list");
    expect(await auditRecentArchive(bindings, Date.parse("2026-03-01T00:30:00.000Z"))).toEqual({
      listed: 0,
      recovered: 0,
      failed: 0,
      settled: 0,
      waiting: 0,
      gaps: 0,
      left: 0,
    });
    expect(list.mock.calls.map(([options]) => options?.prefix)).toEqual([
      "ingest/2026-03-01/",
      "ingest/2026-02-28/",
      "ingest/2026-02-27/",
      "sms/2026-03-01/",
      "sms/2026-02-28/",
      "sms/2026-02-27/",
    ]);
  });

  it("brings in mail that only R2 holds and starts its processing, once", async () => {
    const now = later();
    const today = await putMail(dayAt(now));
    const oldest = await putMail(dayAt(now - 2 * DAY_MS));
    await putMail(dayAt(now - 3 * DAY_MS));
    expect(await auditRecentArchive(bindings, now)).toMatchObject({
      listed: 4,
      recovered: 2,
      failed: 0,
      left: 0,
    });
    expect(await sources()).toEqual(
      [oldest, today].map((raw_key) => ({
        raw_key,
        raw_state: "present",
        receipt_state: "valid",
      })),
    );
    expect(started()).toHaveLength(2);

    // Settled mail costs one list a day and one query: no object is looked at.
    const head = vi.spyOn(env.MAIL_ARCHIVE, "head");
    const get = vi.spyOn(env.MAIL_ARCHIVE, "get");
    expect(await auditRecentArchive(bindings, now)).toMatchObject({ listed: 4, recovered: 0 });
    expect(head).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(started()).toHaveLength(2);
  });

  it("leaves a message alone while its own request may still run", async () => {
    await putMail(dayAt(Date.now()), { receipt: false });
    await putSmsBody();
    expect(await auditRecentArchive(bindings, Date.now())).toMatchObject({
      recovered: 0,
      waiting: 2,
    });
    expect(await sources()).toEqual([]);
  });

  it("counts a mail without its receipt as a gap once the catalog says so", async () => {
    await putMail(dayAt(later()), { receipt: false });
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 1, gaps: 0 });
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 0, gaps: 1 });
    // A receipt that comes after all is taken in.
    const [row] = await sources();
    expect(row).toMatchObject({ raw_state: "present", receipt_state: "missing" });
    await putMail(dayAt(later()), { id: row!.raw_key.split("/")[2]! });
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 1, gaps: 0 });
    expect(await sources()).toMatchObject([{ receipt_state: "valid" }]);
  });

  it("looks again at a mail whose original is gone or has another size", async () => {
    const rawKey = await putMail(dayAt(later()));
    await recoverSource(bindings, rawKey);
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_size=1").run();
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 1 });
    await env.MAIL_ARCHIVE.delete(rawKey);
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 1 });
    expect(await sources()).toMatchObject([{ raw_state: "missing", receipt_state: "valid" }]);
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 0, gaps: 1 });
  });

  it("goes on after a message that fails, and says so without its content", async () => {
    const day = dayAt(later());
    const [first, second] = [await putMail(day), await putMail(day)].toSorted();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const head = env.MAIL_ARCHIVE.head.bind(env.MAIL_ARCHIVE);
    vi.spyOn(env.MAIL_ARCHIVE, "head").mockImplementation(async (key) => {
      if (key === first) throw new Error("private storage detail");
      return head(key);
    });
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 1, failed: 1 });
    expect(await sources()).toMatchObject([{ raw_key: second }]);
    expect(logged(error, "archive_recovery")).toMatchObject([{ status: "deferred" }]);
    expect(error.mock.calls.join()).not.toMatch(/private storage detail|example\.invalid/);
  });

  it("brings in at most its share, and the next audit the rest", async () => {
    const day = dayAt(later());
    await Promise.all(Array.from({ length: 5 }, () => putMail(day)));
    vi.spyOn(ARCHIVE_AUDIT as { recoveries: number }, "recoveries", "get").mockReturnValue(3);
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 3, left: 2 });
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 2, left: 0 });
  });

  it("finishes an SMS that has no receipt and starts its processing", async () => {
    const rawKey = await putSmsBody();
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 1, failed: 0 });
    expect(await sources()).toEqual([
      { raw_key: rawKey, raw_state: "present", receipt_state: "valid" },
    ]);
    expect(started()).toEqual([smsInstanceId(rawKey)]);
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 0, gaps: 0 });
  });

  it("never turns a duplicate or malformed SMS into a row or starts its processing", async () => {
    const envelopeId = crypto.randomUUID();
    const first = await putSmsBody(envelopeId);
    await recoverSource(bindings, first);
    created.mockClear();
    await putSmsBody(envelopeId);
    await putSmsBody(crypto.randomUUID(), "sms:sent");
    // The first audit gives them their receipts, and the next one finds those.
    for (let run = 0; run < 2; run++) {
      // oxlint-disable-next-line no-await-in-loop -- One audit after the other.
      expect(await auditRecentArchive(bindings, later())).toMatchObject({
        recovered: 0,
        failed: 0,
        settled: 2,
      });
      // oxlint-disable-next-line no-await-in-loop -- As above.
      expect(await sources()).toMatchObject([{ raw_key: first }]);
    }
    expect(await env.MAIL_CATALOG.prepare("SELECT raw_key FROM sms_messages").all()).toMatchObject({
      results: [{ raw_key: first }],
    });
    expect(started()).toEqual([]);
  });

  it("starts nothing for a mail that the catalog has under another day", async () => {
    const first = await putMail(dayAt(later()));
    await recoverSource(bindings, first);
    created.mockClear();
    const id = first.split("/")[2]!;
    await putMail(dayAt(later() - DAY_MS), { id });
    expect(await auditRecentArchive(bindings, later())).toMatchObject({ recovered: 0, settled: 1 });
    expect(await sources()).toMatchObject([{ raw_key: first }]);
    expect(started()).toEqual([]);
  });

  it("records a key that belongs to no message", async () => {
    const key = `ingest/${dayAt(later())}/not-an-ingest`;
    await env.MAIL_ARCHIVE.put(key, "unexpected");
    await auditRecentArchive(bindings, later());
    expect(
      (await env.MAIL_CATALOG.prepare("SELECT object_key,code FROM archive_issues").all()).results,
    ).toEqual([{ object_key: key, code: "invalid_key" }]);
  });
});

describe("a page", () => {
  it("never ends between an original and its receipt", async () => {
    const day = "2026-11-08";
    const keys = [await putMail(day), await putMail(day), await putMail(day)].toSorted();
    const seen: string[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      // oxlint-disable-next-line no-await-in-loop -- Pages follow each other.
      const page = await auditPage(env, "ingest/", after, later(), 3);
      seen.push(...page.differing);
      after = page.next;
      pages += 1;
    } while (after !== null);
    expect(seen).toEqual(keys);
    expect(pages).toBe(3);
  });
});

describe("the full audit", () => {
  const task = { task: "audit_archive" };

  it("covers all days of mail and SMS in its task, and counts itself", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const old = await putMail("2026-01-02");
    const sms = await putSmsBody();
    expect(await startArchiveAudit(bindings)).toBe(true);
    expect(queued).toHaveBeenCalledExactlyOnceWith(task, { delaySeconds: 0 });
    expect(await checkpoint()).toMatchObject({ cursor: "ingest/", pass: 0 });
    await auditWholeArchive(bindings, later());
    expect((await sources()).map(({ raw_key }) => raw_key)).toEqual([old, sms]);
    expect(await checkpoint()).toMatchObject({ cursor: null, pass: 1 });
    expect(logged(log, "archive_full_audit")).toMatchObject([
      { status: "complete", listed: 3, recovered: 2, failed: 0 },
    ]);
    // A task that Cloudflare delivers again finds no audit.
    await auditWholeArchive(bindings, later());
    expect(logged(log, "archive_full_audit")).toHaveLength(1);
    expect(await checkpoint()).toMatchObject({ cursor: null, pass: 1 });
    expect(queued).toHaveBeenCalledOnce();
  });

  it("goes on in a new task when its time is over", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await putMail("2026-01-02");
    await startArchiveAudit(bindings);
    queued.mockClear();
    // One page a run.
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(start).mockReturnValueOnce(start);
    clock.mockReturnValue(start + ARCHIVE_AUDIT.runMs);
    await auditWholeArchive(bindings, start + AUDIT_GRACE_MS * 2);
    expect(await checkpoint()).toMatchObject({ cursor: "sms/", pass: 0 });
    expect(queued).toHaveBeenCalledExactlyOnceWith(task, { delaySeconds: 0 });
    clock.mockRestore();
    await auditWholeArchive(bindings, later());
    expect(await checkpoint()).toMatchObject({ cursor: null, pass: 1 });
    expect(logged(log, "archive_full_audit").map(({ status }) => status)).toEqual([
      "running",
      "complete",
    ]);
  });

  it("starts from the beginning at a place that the former sweep left", async () => {
    const rawKey = await putMail("2026-01-02");
    await env.MAIL_CATALOG.prepare("UPDATE archive_scan SET cursor='opaque=='").run();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await auditWholeArchive(bindings, later());
    expect(await sources()).toMatchObject([{ raw_key: rawKey }]);
    expect(await checkpoint()).toMatchObject({ cursor: null, pass: 1 });
  });

  it("ends where another run has passed it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await startArchiveAudit(bindings);
    queued.mockClear();
    const list = env.MAIL_ARCHIVE.list.bind(env.MAIL_ARCHIVE);
    vi.spyOn(env.MAIL_ARCHIVE, "list").mockImplementationOnce(async (options) => {
      await env.MAIL_CATALOG.prepare("UPDATE archive_scan SET cursor='sms/'").run();
      return list(options);
    });
    await auditWholeArchive(bindings, later());
    expect(logged(log, "archive_full_audit")).toMatchObject([{ status: "overtaken" }]);
    expect(await checkpoint()).toMatchObject({ cursor: "sms/", pass: 0 });
    expect(queued).not.toHaveBeenCalled();
  });
});
