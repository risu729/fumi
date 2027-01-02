import { env as runtimeEnv } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NonRetryableError } from "cloudflare:workflows";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import {
  runTakeoutChunk,
  TAKEOUT,
  TAKEOUT_CHUNK_ENTRIES,
  type TakeoutConfig,
} from "../src/importers/gmail-takeout-import.ts";
import { importConfig, startRun, stopFailedRun } from "../src/importers/import-run.ts";
import {
  driveImport,
  type ImportParams,
  importStepError,
  resumeImport,
} from "../src/importers/import-workflow.ts";
import { resumeImports } from "../src/importers/resume-imports.ts";
import { parseGmailProvenance } from "../src/catalog/gmail-provenance.ts";
import { reconcileArchive } from "../src/catalog/reconcile.ts";
import { ImportError } from "../src/importers/archive-original.ts";
import { TAKEOUT_BUFFER_BYTES } from "../src/importers/gmail-takeout-mbox.ts";

const workflow = {
  createBatch: vi
    .fn()
    .mockImplementation(async ({ instances }: { instances: { id: string }[] }) => ({
      created: instances.map(({ id }) => ({ id })),
      errors: [],
    })),
  get: vi.fn().mockResolvedValue({ status: async () => ({ status: "queued" }) }),
};
const env = { ...runtimeEnv, MAIL_PROCESSING: workflow };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const namespace = "synthetic-takeout";
const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

// Synthetic entries only; the From_ dates are real weekdays.
const message = (n: number, body = `Body ${n}.`) =>
  `Message-ID: <m${n}@example.invalid>\r\nSubject: Synthetic ${n}\r\n\r\n${body}\r\n`;
// A Gmail ID starts with the receipt time in milliseconds; the From_ date is that time
// in whole seconds.
const fromDate = (n: number) => Date.parse(`2025-07-08T09:44:${String(n % 60).padStart(2, "0")}Z`);
const gmailId = (n: number, lag = 250) => (BigInt(fromDate(n) + lag) << 20n) + BigInt(n);
const entry = (n: number, body?: string, labels = "Inbox,Opened", id = gmailId(n)) =>
  `From ${id}@xxx Tue Jul 08 09:44:${String(n % 60).padStart(2, "0")} +0000 2025\r\n` +
  `X-GM-THRID: ${gmailId(n - (n % 2))}\r\nX-Gmail-Labels: ${labels}\r\n${message(n, body)}\r\n`;
const mbox = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => entry(from + index)).join("");

async function upload(text: string, keys: string[]): Promise<TakeoutConfig["objects"]> {
  const bytes = encoder.encode(text);
  const size = Math.ceil(bytes.length / keys.length);
  const objects: TakeoutConfig["objects"] = [];
  for (const [index, key] of keys.entries()) {
    const part = bytes.subarray(index * size, Math.min(bytes.length, (index + 1) * size));
    // oxlint-disable-next-line no-await-in-loop -- Parts are uploaded in order.
    await env.TAKEOUT_ARCHIVE.put(key, part);
    objects.push({ key, size: part.length });
  }
  return objects;
}

const config = (runId: string, objects: TakeoutConfig["objects"], extra = {}): TakeoutConfig =>
  importConfig(TAKEOUT, {
    GMAIL_TAKEOUT_CONFIG: JSON.stringify({ runId, accountNamespace: namespace, objects, ...extra }),
  })!;

async function drain(run: TakeoutConfig) {
  await startRun(env.MAIL_CATALOG, TAKEOUT, run);
  for (let i = 0; i < 20; i++) {
    // oxlint-disable-next-line no-await-in-loop -- Chunks advance one checkpoint in order.
    const result = await runTakeoutChunk(env, run);
    if (result.status !== "advanced") return result;
  }
  throw new Error("run did not finish");
}

const outcomes = async (runId: string) =>
  (
    await env.MAIL_CATALOG.prepare(
      "SELECT outcome,COUNT(*) AS n FROM gmail_takeout_items WHERE run_id=? GROUP BY outcome",
    )
      .bind(runId)
      .all<{ outcome: string; n: number }>()
  ).results.reduce<Record<string, number>>((all, row) => ({ ...all, [row.outcome]: row.n }), {});

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  vi.clearAllMocks();
  for (const table of [
    "gmail_takeout_items",
    "gmail_takeout_runs",
    "gmail_takeout_labels",
    "gmail_messages",
    "archive_sources",
    "archive_issues",
    "processing_jobs",
  ])
    // oxlint-disable-next-line no-await-in-loop -- Delete items before their parent runs.
    await env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`).run();
  await env.MAIL_CATALOG.prepare("UPDATE archive_scan SET cursor=NULL,revision=0,pass=0").run();
  for (const bucket of [env.MAIL_ARCHIVE, env.TAKEOUT_ARCHIVE]) {
    // oxlint-disable-next-line no-await-in-loop -- Two buckets, emptied in turn.
    const objects = await bucket.list();
    // oxlint-disable-next-line no-await-in-loop -- Two buckets, emptied in turn.
    if (objects.objects.length) await bucket.delete(objects.objects.map((item) => item.key));
  }
});
afterEach(() => vi.restoreAllMocks());

describe("Google Takeout import", () => {
  // About 240 archive objects: the import and the paged rebuild take seconds in CI.
  it("imports every entry across objects and chunks with exact bytes, labels and receipts", async () => {
    const count = TAKEOUT_CHUNK_ENTRIES + 20;
    const objects = await upload(mbox(count), [
      "acct/2026-11-22/part-1.mbox",
      "acct/2026-11-22/part-2.mbox",
    ]);
    const run = config("run-1", objects);
    await startRun(env.MAIL_CATALOG, TAKEOUT, run);
    const firstChunk = await runTakeoutChunk(env, run);
    expect(firstChunk).toMatchObject({ status: "advanced", processed: TAKEOUT_CHUNK_ENTRIES });
    expect(await drain(run)).toMatchObject({ status: "complete" });
    expect(await outcomes("run-1")).toEqual({ imported: count });
    // Jobs are started 25 at a time, each after its outcome committed.
    const dispatched = workflow.createBatch.mock.calls.flatMap((call) =>
      (call[0] as { instances: { id: string }[] }).instances.map(({ id }) => id),
    );
    expect(workflow.createBatch.mock.calls.length).toBeLessThan(count / 20);
    expect(new Set(dispatched).size).toBe(count);
    expect(
      await env.MAIL_CATALOG.prepare(
        `SELECT COUNT(*) AS n FROM processing_jobs j JOIN gmail_takeout_items i ON i.raw_key=j.raw_key
        WHERE i.run_id='run-1' AND j.state='pending' AND j.dispatched_at IS NOT NULL`,
      ).first("n"),
    ).toBe(count);
    const state = await env.MAIL_CATALOG.prepare(
      "SELECT next_offset,total_bytes,status FROM gmail_takeout_runs WHERE run_id='run-1'",
    ).first<{ next_offset: number; total_bytes: number; status: string }>();
    expect(state).toEqual({
      next_offset: encoder.encode(mbox(count)).length,
      total_bytes: encoder.encode(mbox(count)).length,
      status: "complete",
    });

    const row = await env.MAIL_CATALOG.prepare(
      `SELECT g.raw_key,g.thread_id,g.internal_date,g.label_ids_json,l.labels
      FROM gmail_messages g JOIN gmail_takeout_labels l ON l.raw_key=g.raw_key
      WHERE g.account_namespace=? AND g.message_id=?`,
    )
      .bind(namespace, gmailId(3).toString(16))
      .first<Record<string, string>>();
    expect(row).toMatchObject({
      thread_id: gmailId(2).toString(16),
      internal_date: String(Date.parse("2025-07-08T09:44:03Z")),
      label_ids_json: "[]",
      labels: "Inbox,Opened",
    });
    const raw = await env.MAIL_ARCHIVE.get(row!["raw_key"]!);
    expect(decoder.decode(await raw!.arrayBuffer())).toBe(message(3));
    const receipt = await env.MAIL_ARCHIVE.get(
      row!["raw_key"]!.replace(/raw\.eml$/, "receipt.json"),
    );
    expect(parseGmailProvenance(await receipt!.json())).toMatchObject({
      schemaVersion: "gmail-takeout-v1",
      labelIds: [],
      takeout: { runId: "run-1", objectKey: "acct/2026-11-22/part-1.mbox", labels: "Inbox,Opened" },
    });

    // The reconciler accepts the receipts and rebuilds labels from them.
    await env.MAIL_CATALOG.prepare("DELETE FROM gmail_takeout_labels").run();
    await env.MAIL_CATALOG.prepare("DELETE FROM gmail_messages").run();
    await env.MAIL_CATALOG.prepare("DELETE FROM archive_sources").run();
    // Each sweep call reads one bounded page of the archive bucket.
    for (let page = 0; page < 100; page++)
      // oxlint-disable-next-line no-await-in-loop -- Each sweep reads the page after the previous one.
      if ((await reconcileArchive(env.MAIL_ARCHIVE, env.MAIL_CATALOG)).status === "complete") break;
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM archive_sources WHERE raw_state='present' AND receipt_state='valid'",
      ).first("n"),
    ).toBe(count);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM gmail_takeout_labels").first("n"),
    ).toBe(count);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM archive_issues").first("n"),
    ).toBe(0);
  }, 30_000);

  it("verifies messages that already exist and keeps their originals", async () => {
    const objects = await upload(mbox(5), ["a/part-1.mbox"]);
    expect(await drain(config("first", objects))).toMatchObject({ status: "complete" });
    const before = await env.MAIL_ARCHIVE.list();
    // As for a message another transport stored first, labels come from the item.
    await env.MAIL_CATALOG.prepare("DELETE FROM gmail_takeout_labels").run();
    expect(await drain(config("again", objects))).toMatchObject({ status: "complete" });
    expect(await outcomes("again")).toEqual({ verified: 5 });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM gmail_takeout_labels WHERE run_id='again' AND labels='Inbox,Opened'",
      ).first("n"),
    ).toBe(5);
    expect((await env.MAIL_ARCHIVE.list()).objects.map((o) => o.etag)).toEqual(
      before.objects.map((o) => o.etag),
    );
  });

  it("stores a message with mboxrd-escaped From lines unescaped", async () => {
    const escaped = entry(0, ">From the start\r\n>>From a quote");
    const objects = await upload(escaped + entry(1), ["a/escaped.mbox"]);
    expect(await drain(config("escaped", objects))).toMatchObject({ status: "complete" });
    const key = await env.MAIL_CATALOG.prepare(
      "SELECT raw_key FROM gmail_takeout_items WHERE run_id='escaped' AND entry_offset=0",
    ).first<string>("raw_key");
    const stored = await (await env.MAIL_ARCHIVE.get(key!))!.arrayBuffer();
    expect(decoder.decode(stored)).toBe(message(0, "From the start\r\n>From a quote"));
    const sha = await env.MAIL_CATALOG.prepare(
      "SELECT raw_sha256,raw_size FROM gmail_takeout_items WHERE run_id='escaped' AND entry_offset=0",
    ).first<{ raw_sha256: string; raw_size: number }>();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", stored));
    expect(sha).toEqual({
      raw_sha256: Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join(""),
      raw_size: stored.byteLength,
    });
  });

  it("stops at a changed copy of an existing message, then records it when told to", async () => {
    const first = await upload(mbox(3), ["a/first.mbox"]);
    await drain(config("first", first));
    const changed = entry(0) + entry(1, "Changed body.") + entry(2);
    const objects = await upload(changed, ["a/second.mbox"]);
    const conflictOffset = encoder.encode(entry(0)).length;
    expect(await drain(config("second", objects))).toEqual({
      status: "stopped",
      processed: 1,
      code: "takeout_raw_conflict",
      position: conflictOffset,
    });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT next_offset FROM gmail_takeout_runs WHERE run_id='second'",
      ).first("next_offset"),
    ).toBe(conflictOffset);
    // The same run resumes with the conflict recorded, not replaced.
    expect(await drain(config("second", objects, { onConflict: "record" }))).toMatchObject({
      status: "complete",
    });
    expect(await outcomes("second")).toEqual({ verified: 2, conflict: 1 });
    // The conflicting copy's labels are not attached to the stored original.
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM gmail_takeout_labels WHERE run_id='second'",
      ).first("n"),
    ).toBe(0);
    const key = await env.MAIL_CATALOG.prepare(
      "SELECT raw_key FROM gmail_takeout_items WHERE run_id='second' AND outcome='conflict'",
    ).first<string>("raw_key");
    expect(decoder.decode(await (await env.MAIL_ARCHIVE.get(key!))!.arrayBuffer())).toBe(
      message(1),
    );
    // Any other change to a run's source is refused.
    await expect(
      startRun(env.MAIL_CATALOG, TAKEOUT, config("second", first, { onConflict: "record" })),
    ).rejects.toThrow(ImportError);
  });

  it("stops with a fixed code when an object or the mbox is not what was configured", async () => {
    const objects = await upload(mbox(2), ["a/part.mbox"]);
    expect(
      await drain(config("short", [{ key: "a/part.mbox", size: objects[0]!.size + 1 }])),
    ).toMatchObject({ status: "stopped", code: "takeout_object_size_mismatch", position: 0 });

    const broken = mbox(2) + entry(2).slice(0, -2);
    const parts = await upload(broken, ["b/part.mbox"]);
    expect(await drain(config("cut", parts))).toEqual({
      status: "stopped",
      processed: 2,
      code: "takeout_missing_separator",
      position: encoder.encode(mbox(2)).length,
    });
    expect(await outcomes("cut")).toEqual({ imported: 2 });
  });

  it("processes the entries before a malformed entry in the same read", async () => {
    const malformed = entry(2).replace("X-Gmail-Labels: Inbox,Opened\r\n", "");
    const objects = await upload(mbox(2) + malformed + entry(3), ["a/malformed.mbox"]);
    const offset = encoder.encode(mbox(2)).length;
    expect(await drain(config("malformed", objects))).toEqual({
      status: "stopped",
      processed: 2,
      code: "takeout_invalid_gmail_headers",
      position: offset,
    });
    expect(await outcomes("malformed")).toEqual({ imported: 2 });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT next_offset FROM gmail_takeout_runs WHERE run_id='malformed'",
      ).first("next_offset"),
    ).toBe(offset);
  });

  it("stops at an entry whose message ID does not match its From_ date", async () => {
    // Body text that imitates an entry boundary, with an ID the sender chose.
    const forged = `${entry(0, `hello\r\n\r\nFrom 999999@xxx Tue Jul 08 09:44:00 +0000 2025\r\nX-GM-THRID: 999999\r\nX-Gmail-Labels: Inbox\r\nSubject: forged`)}${entry(1)}`;
    const objects = await upload(forged, ["a/forged.mbox"]);
    const fake = encoder.encode(forged).indexOf(encoder.encode("From 999999")[0]!, 1);
    const result = await drain(config("forged", objects));
    expect(result).toMatchObject({ status: "stopped", code: "takeout_id_date_mismatch" });
    expect(result.position).toBeGreaterThanOrEqual(fake);
    expect(await outcomes("forged")).toEqual({ imported: 1 });
  });

  it("stops before storing labels whose UTF-8 form would not fit a receipt", async () => {
    const objects = await upload(entry(0, undefined, "ラベル".repeat(1000)), ["a/labels.mbox"]);
    expect(await drain(config("labels", objects))).toMatchObject({
      status: "stopped",
      code: "takeout_labels_too_long",
      position: 0,
    });
    expect((await env.MAIL_ARCHIVE.list()).objects).toEqual([]);
    // After review, the operator skips that one entry and the run finishes.
    expect(await drain(config("labels", objects, { skip: [0] }))).toMatchObject({
      status: "complete",
    });
    expect(await outcomes("labels")).toEqual({ skipped: 1 });
    expect((await env.MAIL_ARCHIVE.list()).objects).toEqual([]);
  });

  it("streams an entry over the buffer limit into the archive with exact bytes", async () => {
    // Escaped as Takeout writes it; the original lines start "From " and ">From ".
    const escaped = `>From a\r\n${"x".repeat(TAKEOUT_BUFFER_BYTES)}\r\n>>From b`;
    const original = encoder.encode(message(1, escaped.replace(/^>(>*From )/gm, "$1")));
    const big = entry(0) + entry(1, escaped) + entry(2);
    // Two objects, so the large entry is read across the object boundary.
    const objects = await upload(big, ["a/big-1.mbox", "a/big-2.mbox"]);
    expect(await drain(config("big", objects))).toMatchObject({ status: "complete" });
    expect(await outcomes("big")).toEqual({ imported: 3 });
    const digest = hex(await crypto.subtle.digest("SHA-256", original));
    const row = await env.MAIL_CATALOG.prepare(
      "SELECT raw_key,raw_size,raw_sha256 FROM gmail_takeout_items WHERE run_id='big' AND message_id=?",
    )
      .bind(gmailId(1).toString(16))
      .first<{ raw_key: string; raw_size: number; raw_sha256: string }>();
    expect(row).toMatchObject({ raw_size: original.byteLength, raw_sha256: digest });
    const stored = await env.MAIL_ARCHIVE.get(row!.raw_key);
    expect(stored?.size).toBe(original.byteLength);
    expect(stored?.customMetadata?.["sha256"]).toBe(digest);
    expect(hex(await crypto.subtle.digest("SHA-256", await stored!.arrayBuffer()))).toBe(digest);
    const receipt = parseGmailProvenance(
      await (await env.MAIL_ARCHIVE.get(row!.raw_key.replace(/raw\.eml$/, "receipt.json")))!.json(),
    );
    expect(receipt).toMatchObject({ rawSize: original.byteLength, rawSha256: digest });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT raw_size,raw_sha256 FROM archive_sources WHERE raw_key=?",
      )
        .bind(row!.raw_key)
        .first(),
    ).toEqual({ raw_size: original.byteLength, raw_sha256: digest });

    // A second export of the same mailbox verifies the stored original, large one included.
    expect(await drain(config("big-again", objects))).toMatchObject({ status: "complete" });
    expect(await outcomes("big-again")).toEqual({ verified: 3 });
  }, 60_000);

  it("stores nothing and reports the read error when a large entry's object fails mid-stream", async () => {
    const big = entry(0, "x".repeat(TAKEOUT_BUFFER_BYTES + 1));
    const objects = await upload(big, ["a/fail-1.mbox", "a/fail-2.mbox"]);
    const run = config("fail", objects);
    await startRun(env.MAIL_CATALOG, TAKEOUT, run);
    // The splitter's read and the hash pass succeed; the put pass loses the second object.
    const get = env.TAKEOUT_ARCHIVE.get.bind(env.TAKEOUT_ARCHIVE);
    let reads = 0;
    vi.spyOn(env.TAKEOUT_ARCHIVE, "get").mockImplementation(((
      key: string,
      options?: R2GetOptions,
    ) =>
      key === "a/fail-2.mbox" && ++reads > 2
        ? Promise.resolve(null)
        : get(key, options)) as typeof get);
    await expect(runTakeoutChunk(env, run)).rejects.toThrow("takeout_object_missing");
    vi.restoreAllMocks();
    expect((await env.MAIL_ARCHIVE.list({ prefix: "ingest/" })).objects).toEqual([]);
    // The checkpoint did not move, so the next chunk stores the entry.
    expect(await drain(run)).toMatchObject({ status: "complete" });
    expect(await outcomes("fail")).toEqual({ imported: 1 });
  }, 60_000);

  it("records an entry stored just before a lost commit as imported, not verified", async () => {
    const objects = await upload(mbox(2), ["a/crash.mbox"]);
    const run = config("crash", objects);
    await startRun(env.MAIL_CATALOG, TAKEOUT, run);
    vi.spyOn(env.MAIL_CATALOG, "batch").mockRejectedValueOnce(new Error("D1 unavailable"));
    await expect(runTakeoutChunk(env, run)).rejects.toThrow("takeout_import_failed");
    vi.restoreAllMocks();
    expect(await drain(run)).toMatchObject({ status: "complete" });
    expect(await outcomes("crash")).toEqual({ imported: 2 });
  });

  it("leaves jobs whose start was not acknowledged to the processing repair", async () => {
    const objects = await upload(mbox(3), ["a/dispatch.mbox"]);
    const run = config("dispatch", objects);
    workflow.createBatch.mockImplementationOnce(
      async ({ instances }: { instances: { id: string }[] }) => ({
        created: [{ id: instances[0]!.id }],
        errors: [
          { index: 1, id: instances[1]!.id, code: 10405, message: "already exists" },
          { index: 2, id: instances[2]!.id, code: 500, message: "unavailable" },
        ],
      }),
    );
    // The retry of the refused instance without the location hint fails too.
    workflow.createBatch.mockImplementationOnce(
      async ({ instances }: { instances: { id: string }[] }) => ({
        created: [],
        errors: [{ index: 0, id: instances[0]!.id, code: 500, message: "unavailable" }],
      }),
    );
    expect(await drain(run)).toMatchObject({ status: "complete" });
    expect(await outcomes("dispatch")).toEqual({ imported: 3 });
    const jobs = await env.MAIL_CATALOG.prepare(
      `SELECT j.state,j.dispatched_at IS NOT NULL AS dispatched,j.failure_code,j.next_check_at>0 AS deferred
      FROM processing_jobs j JOIN gmail_takeout_items i ON i.raw_key=j.raw_key
      WHERE i.run_id='dispatch' ORDER BY i.entry_offset`,
    ).all();
    expect(jobs.results).toEqual([
      { state: "pending", dispatched: 1, failure_code: null, deferred: 1 },
      { state: "pending", dispatched: 1, failure_code: null, deferred: 1 },
      { state: "pending", dispatched: 0, failure_code: "dispatch_unavailable", deferred: 1 },
    ]);

    // A refused batch acknowledges nothing; the run itself is unaffected.
    const next = config("dispatch-2", await upload(mbox(2, 10), ["a/dispatch-2.mbox"]));
    workflow.createBatch
      .mockRejectedValueOnce(new Error("Workflows unavailable"))
      .mockRejectedValueOnce(new Error("Workflows unavailable"));
    expect(await drain(next)).toMatchObject({ status: "complete" });
    expect(
      await env.MAIL_CATALOG.prepare(
        `SELECT COUNT(*) AS n FROM processing_jobs j JOIN gmail_takeout_items i ON i.raw_key=j.raw_key
        WHERE i.run_id='dispatch-2' AND j.failure_code='dispatch_unavailable' AND j.dispatched_at IS NULL`,
      ).first("n"),
    ).toBe(2);

    // Once due, the next chunk of any run starts those leftovers before its own entries.
    await env.MAIL_CATALOG.prepare(
      "UPDATE processing_jobs SET next_check_at=0 WHERE dispatched_at IS NULL",
    ).run();
    workflow.createBatch.mockClear();
    expect(
      await drain(config("dispatch-3", await upload(mbox(1, 20), ["a/dispatch-3.mbox"]))),
    ).toMatchObject({ status: "complete" });
    expect(
      (workflow.createBatch.mock.calls[0]![0] as { instances: unknown[] }).instances,
    ).toHaveLength(3);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM processing_jobs WHERE dispatched_at IS NULL",
      ).first("n"),
    ).toBe(0);
  });

  it("starts the jobs of entries recorded before a chunk fails", async () => {
    const objects = await upload(mbox(3), ["a/fail-late.mbox"]);
    const run = config("fail-late", objects);
    await startRun(env.MAIL_CATALOG, TAKEOUT, run);
    // Only outcome batches use the database's own batch(); the third entry's fails.
    const batch = env.MAIL_CATALOG.batch.bind(env.MAIL_CATALOG);
    let calls = 0;
    vi.spyOn(env.MAIL_CATALOG, "batch").mockImplementation(async (statements) => {
      if (++calls === 3) throw new Error("D1 unavailable");
      return batch(statements);
    });
    await expect(runTakeoutChunk(env, run)).rejects.toThrow("takeout_import_failed");
    vi.restoreAllMocks();
    expect(await outcomes("fail-late")).toEqual({ imported: 2 });
    expect(
      (workflow.createBatch.mock.calls.at(-1)![0] as { instances: unknown[] }).instances,
    ).toHaveLength(2);
    expect(await drain(run)).toMatchObject({ status: "complete" });
    expect(
      await env.MAIL_CATALOG.prepare(
        `SELECT COUNT(*) AS n FROM processing_jobs j JOIN gmail_takeout_items i ON i.raw_key=j.raw_key
        WHERE i.run_id='fail-late' AND j.dispatched_at IS NOT NULL`,
      ).first("n"),
    ).toBe(3);
  });

  it("records a skipped entry as imported when a timed-out step stored it anyway", async () => {
    const objects = await upload(mbox(2), ["a/late.mbox"]);
    const run = config("late", objects);
    await startRun(env.MAIL_CATALOG, TAKEOUT, run);
    vi.spyOn(env.MAIL_CATALOG, "batch").mockRejectedValueOnce(new Error("D1 unavailable"));
    await expect(runTakeoutChunk(env, run)).rejects.toThrow("takeout_import_failed");
    vi.restoreAllMocks();
    await env.MAIL_CATALOG.prepare(
      "UPDATE gmail_takeout_runs SET status='stopped',stop_code='takeout_import_failed',stop_offset=0",
    ).run();
    expect(await drain(config("late", objects, { skip: [0] }))).toMatchObject({
      status: "complete",
    });
    expect(await outcomes("late")).toEqual({ imported: 2 });
  });

  it("stops at an existing source whose raw object is missing", async () => {
    const objects = await upload(mbox(1), ["a/missing.mbox"]);
    await drain(config("first", objects));
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_state='missing'").run();
    expect(await drain(config("second", objects))).toMatchObject({
      status: "stopped",
      code: "takeout_existing_source_invalid",
      position: 0,
    });
  });

  it("resumes a stopped run when its attempt is raised, and stops failed runs with fixed codes", async () => {
    const objects = await upload(mbox(1), ["a/part.mbox"]);
    const wrong = [{ key: "a/part.mbox", size: objects[0]!.size + 1 }];
    expect(await drain(config("retry", wrong))).toMatchObject({ status: "stopped" });
    expect(await startRun(env.MAIL_CATALOG, TAKEOUT, config("retry", wrong))).toMatchObject({
      status: "stopped",
    });
    expect(
      await startRun(env.MAIL_CATALOG, TAKEOUT, config("retry", wrong, { attempt: 1 })),
    ).toMatchObject({ status: "running" });

    // The run's own instance stops it even while a timed-out step still holds the lease.
    await startRun(env.MAIL_CATALOG, TAKEOUT, config("failed", objects));
    await env.MAIL_CATALOG.prepare(
      "UPDATE gmail_takeout_runs SET workflow_instance='w1',lease_token='stale',lease_until=? WHERE run_id='failed'",
    )
      .bind(Date.now() + 60_000)
      .run();
    await stopFailedRun(env.MAIL_CATALOG, TAKEOUT, "failed", "w1", "select * from secrets");
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT status,stop_code,stop_offset FROM gmail_takeout_runs WHERE run_id='failed'",
      ).first(),
    ).toEqual({ status: "stopped", stop_code: "takeout_import_failed", stop_offset: 0 });
    // An instance the cron has since replaced cannot stop the run.
    await startRun(env.MAIL_CATALOG, TAKEOUT, config("leased", objects));
    await env.MAIL_CATALOG.prepare(
      "UPDATE gmail_takeout_runs SET workflow_instance='new' WHERE run_id='leased'",
    ).run();
    await stopFailedRun(env.MAIL_CATALOG, TAKEOUT, "leased", "old", "gmail_receipt_conflict");
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT status FROM gmail_takeout_runs WHERE run_id='leased'",
      ).first("status"),
    ).toBe("running");
  });

  it("lets only fixed codes out of a Workflow step", () => {
    expect(importStepError(TAKEOUT, new ImportError("gmail_receipt_conflict")).message).toBe(
      "gmail_receipt_conflict",
    );
    expect(importStepError(TAKEOUT, new Error("D1_ERROR: near 'secret'")).message).toBe(
      "takeout_import_failed",
    );
    expect(importStepError(TAKEOUT, new ImportError("takeout_config_conflict"))).toBeInstanceOf(
      NonRetryableError,
    );
  });

  it("starts one Workflow instance per configured run from the cron", async () => {
    const objects = await upload(mbox(1), ["a/part.mbox"]);
    const instances = new Map<string, string>();
    const takeout = {
      create: vi.fn(async ({ id }: { id: string }) => {
        instances.set(id, "running");
        return { id } as WorkflowInstance;
      }),
      get: vi.fn(
        async (id: string) =>
          ({ status: async () => ({ status: instances.get(id) }) }) as WorkflowInstance,
      ),
    };
    const cron = { ...env, GMAIL_TAKEOUT: takeout };
    expect(await resumeImport(TAKEOUT, cron)).toEqual({ status: "none" });
    const GMAIL_TAKEOUT_CONFIG = JSON.stringify({
      runId: "cron",
      accountNamespace: namespace,
      objects,
    });
    expect(await resumeImport(TAKEOUT, { ...cron, GMAIL_TAKEOUT_CONFIG }, 1)).toEqual({
      status: "created",
    });
    expect(await resumeImport(TAKEOUT, { ...cron, GMAIL_TAKEOUT_CONFIG }, 2)).toEqual({
      status: "active",
    });
    instances.set("takeout-cron-1", "errored");
    expect(await resumeImport(TAKEOUT, { ...cron, GMAIL_TAKEOUT_CONFIG }, 3)).toEqual({
      status: "created",
    });
    expect(takeout.create.mock.calls.map(([options]) => options)).toEqual([
      { id: "takeout-cron-1", params: { runId: "cron" }, locationHint: "apac" },
      { id: "takeout-cron-3", params: { runId: "cron" }, locationHint: "apac" },
    ]);
  });

  it("creates the Workflow instance without the location hint when the hint is refused", async () => {
    const objects = await upload(mbox(1), ["a/hint.mbox"]);
    const takeout = {
      create: vi.fn(async (options?: WorkflowInstanceCreateOptions<{ runId: string }>) => {
        if (options?.locationHint) throw new Error("invalid locationHint");
        return { id: options?.id } as WorkflowInstance;
      }),
      get: vi.fn(async () => ({}) as WorkflowInstance),
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const GMAIL_TAKEOUT_CONFIG = JSON.stringify({
      runId: "hint",
      accountNamespace: namespace,
      objects,
    });
    expect(
      await resumeImport(TAKEOUT, { ...env, GMAIL_TAKEOUT: takeout, GMAIL_TAKEOUT_CONFIG }, 1),
    ).toEqual({ status: "created" });
    expect(takeout.create.mock.calls.map(([options]) => options)).toEqual([
      { id: "takeout-hint-1", params: { runId: "hint" }, locationHint: "apac" },
      { id: "takeout-hint-1", params: { runId: "hint" } },
    ]);
  });

  it("keeps a stored receipt that is not JSON, and fails with the fixed code", async () => {
    const objects = await upload(mbox(1), ["a/receipt.mbox"]);
    expect(await drain(config("first", objects))).toMatchObject({ status: "complete" });
    const key = (await env.MAIL_ARCHIVE.list()).objects
      .map((object) => object.key)
      .find((name) => name.endsWith("/receipt.json"))!;
    await env.MAIL_ARCHIVE.put(key, "{");
    await env.MAIL_CATALOG.prepare("DELETE FROM gmail_messages").run();
    await env.MAIL_CATALOG.prepare("DELETE FROM archive_sources").run();
    const again = config("again", objects);
    await startRun(env.MAIL_CATALOG, TAKEOUT, again);
    await expect(runTakeoutChunk(env, again)).rejects.toThrow("gmail_receipt_conflict");
    expect(await (await env.MAIL_ARCHIVE.get(key))!.text()).toBe("{");
  });

  it("drives a configured run from a Workflow instance, and stops one whose step keeps failing", async () => {
    const objects = await upload(mbox(TAKEOUT_CHUNK_ENTRIES + 1), ["a/driven.mbox"]);
    const driven = (runId: string) => ({
      ...env,
      GMAIL_TAKEOUT_CONFIG: JSON.stringify({ runId, accountNamespace: namespace, objects }),
    });
    const steps: string[] = [];
    const step = {
      do: async (name: string, _retry: unknown, run: () => Promise<unknown>) => {
        steps.push(name);
        return run();
      },
    } as unknown as WorkflowStep;
    const event = (runId: string) =>
      ({ payload: { runId }, instanceId: `takeout-${runId}-1` }) as WorkflowEvent<ImportParams>;

    const good = driven("driven");
    await startRun(env.MAIL_CATALOG, TAKEOUT, importConfig(TAKEOUT, good)!);
    expect(await driveImport(TAKEOUT, good, event("driven"), step)).toMatchObject({
      status: "complete",
    });
    expect(steps).toEqual(["chunk-0", "index-identity-0", "chunk-1", "index-identity-1"]);
    // The copies that the imported mail belongs to do not wait for a cron (ADR 0022).
    expect(
      await env.MAIL_CATALOG.prepare(
        `SELECT COUNT(*) AS n FROM archive_sources s LEFT JOIN mail_identity i ON i.raw_key=s.raw_key
          WHERE s.source_kind='gmail' AND i.raw_key IS NULL`,
      ).first("n"),
    ).toBe(0);
    expect(await outcomes("driven")).toEqual({ imported: TAKEOUT_CHUNK_ENTRIES + 1 });

    // A configuration that was removed leaves the run as it is.
    await expect(driveImport(TAKEOUT, env, event("driven"), step)).rejects.toThrow(
      new NonRetryableError("takeout_not_configured"),
    );

    const bad = driven("broken");
    await startRun(env.MAIL_CATALOG, TAKEOUT, importConfig(TAKEOUT, bad)!);
    await env.MAIL_CATALOG.prepare(
      "UPDATE gmail_takeout_runs SET workflow_instance='takeout-broken-1' WHERE run_id='broken'",
    ).run();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(env.TAKEOUT_ARCHIVE, "head").mockRejectedValue(new Error("secret detail"));
    steps.length = 0;
    await expect(driveImport(TAKEOUT, bad, event("broken"), step)).rejects.toThrow(
      "takeout_import_failed",
    );
    expect(steps).toEqual(["chunk-0", "stop-0"]);
    expect(error.mock.calls.join()).toContain('"event":"gmail_takeout_chunk","status":"failed"');
    expect(error.mock.calls.join()).toContain('"event":"gmail_takeout_workflow"');
    expect(error.mock.calls.join()).not.toContain("secret detail");
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT status,stop_code,stop_offset,lease_token FROM gmail_takeout_runs WHERE run_id='broken'",
      ).first(),
    ).toEqual({
      status: "stopped",
      stop_code: "takeout_import_failed",
      stop_offset: 0,
      lease_token: null,
    });
  }, 30_000);

  it("neither reads nor logs anything in the cron without a configuration", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const database = new Proxy({} as D1Database, {
      get: () => {
        throw new Error("The catalog was read");
      },
    });
    const { GMAIL_TAKEOUT_CONFIG: _takeout, PST_IMPORT_CONFIG: _pst, ...unset } = runtimeEnv;
    expect(await resumeImports({ ...unset, MAIL_CATALOG: database })).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it("costs the cron one read once the run has ended, and reports a bad configuration", async () => {
    const objects = await upload(mbox(1), ["a/ended.mbox"]);
    const GMAIL_TAKEOUT_CONFIG = JSON.stringify({
      runId: "ended",
      accountNamespace: namespace,
      objects,
    });
    expect(await drain(importConfig(TAKEOUT, { GMAIL_TAKEOUT_CONFIG })!)).toMatchObject({
      status: "complete",
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const prepare = vi.spyOn(env.MAIL_CATALOG, "prepare");
    expect(await resumeImports({ ...runtimeEnv, GMAIL_TAKEOUT_CONFIG })).toBe(true);
    expect(prepare.mock.calls).toEqual([["SELECT * FROM gmail_takeout_runs WHERE run_id=?"]]);
    expect(log.mock.calls).toEqual([['{"event":"gmail_takeout","status":"complete"}']]);

    // One import that cannot be checked does not keep the other from being checked.
    expect(
      await resumeImports({ ...runtimeEnv, GMAIL_TAKEOUT_CONFIG, PST_IMPORT_CONFIG: "{" }),
    ).toBe(false);
    expect(
      await resumeImports({ ...runtimeEnv, GMAIL_TAKEOUT_CONFIG: "{", PST_IMPORT_CONFIG: "{" }),
    ).toBe(false);
    expect(log).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(3);
  });

  it("keeps the stored text of a configuration, so a run resumes across releases", async () => {
    // Exactly what production rows hold: the fields in this order, defaults included.
    const json =
      '{"runId":"text","accountNamespace":"synthetic-takeout","objects":[{"key":"a/b.mbox","size":1}],"onConflict":"stop","checkIdDate":true,"attempt":0,"skip":[]}';
    const run = importConfig(TAKEOUT, {
      GMAIL_TAKEOUT_CONFIG: JSON.stringify({
        objects: [{ size: 1, key: "a/b.mbox" }],
        accountNamespace: namespace,
        runId: "text",
      }),
    })!;
    expect((await startRun(env.MAIL_CATALOG, TAKEOUT, run)).config_json).toBe(json);
  });

  it("refuses configurations with unsafe keys, duplicates or unknown fields", () => {
    const parse = (value: unknown) => () =>
      importConfig(TAKEOUT, { GMAIL_TAKEOUT_CONFIG: JSON.stringify(value) });
    const base = {
      runId: "r",
      accountNamespace: namespace,
      objects: [{ key: "a/b.mbox", size: 1 }],
    };
    expect(parse(base)()).toMatchObject({ onConflict: "stop" });
    for (const bad of [
      { ...base, objects: [{ key: "../b.mbox", size: 1 }] },
      { ...base, objects: [{ key: "a b.mbox", size: 1 }] },
      { ...base, objects: [base.objects[0], base.objects[0]] },
      { ...base, objects: [] },
      { ...base, bucket: "fumi-mail" },
      { ...base, onConflict: "replace" },
      { ...base, skip: [3, 3] },
      { ...base, skip: [-1] },
    ])
      expect(parse(bad), JSON.stringify(bad)).toThrow(ImportError);
  });
});
