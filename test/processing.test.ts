import { env } from "cloudflare:workers";
import {
  applyD1Migrations,
  introspectWorkflowInstance,
  createScheduledController,
} from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PIPELINE_VERSION,
  PROCESSING_CHECK_INTERVAL_MS,
  DISPATCH_WINDOW_MS,
  processingInstanceId,
  readProcessingJob,
  repairProcessing,
  requestProcessing,
  startProcessingAtReceipt,
  retryFailedProcessing,
  reextractProcessing,
  completeProcessing,
  failProcessing,
  parseProcessingParams,
  dispatchProcessingJobs,
  PROCESSING_LOCATION_HINT,
} from "../src/processing-jobs.ts";
import { reconcileArchive, indexArchiveSource } from "../src/reconcile.ts";
import { commitPage, readCheckpoint } from "../src/catalog.ts";
import worker from "../src/index.ts";
import { repairContentSearch, searchMailContent } from "../src/content-search.ts";
import { readMail } from "../src/mail-read.ts";
import { extractArchiveMail } from "../src/mime-extraction.ts";

const receivedAt = "2026-11-10T00:00:00.000Z";
const bytes = new TextEncoder().encode("Subject: Synthetic workflow\r\n\r\nBody\r\n");

async function putSource(notifyEvents = false) {
  const id = crypto.randomUUID();
  const prefix = `ingest/2026-11-10/${id}`;
  const key = `${prefix}/raw.eml`;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  await env.MAIL_ARCHIVE.put(key, bytes, {
    sha256: digest,
    customMetadata: {
      schemaVersion: "1",
      ingestId: id,
      receivedAt,
      sha256,
      envelopeFrom: "sender@example.invalid",
      envelopeTo: "recipient@example.invalid",
      eventNotifications: notifyEvents ? "1" : "0",
    },
  });
  await env.MAIL_ARCHIVE.put(
    `${prefix}/receipt.json`,
    JSON.stringify({
      schemaVersion: 1,
      ingestId: id,
      receivedAt,
      envelope: { from: "sender@example.invalid", to: "recipient@example.invalid" },
      reportedRawSize: bytes.byteLength,
      archive: { status: "stored", key, size: bytes.byteLength, sha256 },
      forward: { status: "forwarded" },
    }),
  );
  return { id, key, sha256, instanceId: processingInstanceId(key) };
}

async function job(key: string) {
  return readProcessingJob(env.MAIL_CATALOG.withSession("first-primary"), key);
}

async function ledgerRow(key: string, attempt: number, state: "running" | "failed") {
  const now = Date.now();
  await env.MAIL_CATALOG.prepare(`INSERT INTO processing_jobs (
    raw_key, pipeline_version, attempt, instance_id, state, created_at, updated_at,
    next_check_at, dispatched_at, failure_code
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      key,
      PIPELINE_VERSION,
      attempt,
      processingInstanceId(key, attempt),
      state,
      now,
      now,
      now + PROCESSING_CHECK_INTERVAL_MS,
      now,
      state === "failed" ? "workflow_failed" : null,
    )
    .run();
  return job(key);
}

function startAttempt(key: string, attempt = 0) {
  return env.MAIL_PROCESSING.create({
    id: processingInstanceId(key, attempt),
    params: { rawKey: key, pipelineVersion: PIPELINE_VERSION, attempt },
  });
}

// Workflow steps share this binding object, so the wrapper sees every processing
// ledger read: one per stale check or fenced completion attempt, and one when the
// failure step looks up the job. The first `failures` reads fail like a D1 outage.
function countLedgerReads(failures = 0) {
  const ledgerRead = "SELECT * FROM processing_jobs WHERE raw_key = ? AND pipeline_version = ?";
  const open = env.MAIL_CATALOG.withSession.bind(env.MAIL_CATALOG);
  let reads = 0;
  vi.spyOn(env.MAIL_CATALOG, "withSession").mockImplementation((constraint) => {
    const session = open(constraint);
    const prepare = session.prepare.bind(session);
    session.prepare = (query) => {
      if (query === ledgerRead && ++reads <= failures)
        throw new Error("D1_ERROR: synthetic outage");
      return prepare(query);
    };
    return session;
  });
  return () => reads;
}

async function failedEvents(instanceId: string) {
  return env.MAIL_CATALOG.prepare("SELECT COUNT(*) n FROM mail_events WHERE event_id=?")
    .bind(`failed:${instanceId}`)
    .first("n");
}

// A catalog row that admits lifecycle events for the source. Its sizes, digest and
// receipt state differ from what observing the stored objects writes, so a catalog
// write by the attempt changes the row.
async function notifyingSource(source: { id: string; key: string }) {
  await env.MAIL_CATALOG.prepare(`INSERT INTO archive_sources (
    source_kind, source_namespace, external_id, raw_key, receipt_key, received_at,
    raw_state, receipt_state, observed_pass, observed_revision, notify_events
  ) VALUES ('email_routing', 'ingress-v1', ?, ?, ?, ?, 'present', 'missing', 0, 0, 1)`)
    .bind(source.id, source.key, source.key.replace(/raw\.eml$/, "receipt.json"), receivedAt)
    .run();
  return () =>
    env.MAIL_CATALOG.prepare("SELECT * FROM archive_sources WHERE raw_key=?")
      .bind(source.key)
      .first();
}

// A completed extraction, so only the processing ledger decides whether a ready event is written.
async function completedExtraction(source: { key: string; sha256: string; instanceId: string }) {
  await env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions (
    raw_key, extractor_version, raw_sha256, raw_size, instance_id, status, metadata_json,
    attachments_json, attachment_count, body_json_key, manifest_key, updated_at
  ) VALUES (?, 'mime-v1', ?, ?, ?, 'complete', '{}', '[]', 0, ?, ?, 0)`)
    .bind(
      source.key,
      source.sha256,
      bytes.byteLength,
      source.instanceId,
      `synthetic/body-json/${source.sha256}`,
      `synthetic/manifest/${source.sha256}`,
    )
    .run();
}

// Lifecycle events for the source from any of its processing attempts.
async function processingEvents(source: { id: string }) {
  return env.MAIL_CATALOG.prepare(
    "SELECT COUNT(*) n FROM mail_events WHERE name IN ('email.ready','email.processing_failed') AND json_extract(data_json,'$.ingestId')=?",
  )
    .bind(source.id)
    .first("n");
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  const objects = (await env.MAIL_ARCHIVE.list()).objects;
  if (objects.length) await env.MAIL_ARCHIVE.delete(objects.map((object) => object.key));
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare("DELETE FROM mail_previews"),
    env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions"),
    env.MAIL_CATALOG.prepare("DELETE FROM processing_jobs"),
    env.MAIL_CATALOG.prepare("DELETE FROM archive_sources"),
    env.MAIL_CATALOG.prepare("DELETE FROM archive_issues"),
    env.MAIL_CATALOG.prepare(
      "UPDATE archive_scan SET cursor = NULL, revision = 0, pass = 0 WHERE id = 1",
    ),
  ]);
});
afterEach(() => vi.restoreAllMocks());

describe("mail processing Workflows in workerd", () => {
  it("bounds repair and moves unavailable jobs behind other due work", async () => {
    const now = Date.now();
    const keys = Array.from(
      { length: 11 },
      () => `ingest/2026-11-10/${crypto.randomUUID()}/raw.eml`,
    );
    await env.MAIL_CATALOG.batch(
      keys.map((key) =>
        env.MAIL_CATALOG.prepare(
          `INSERT INTO processing_jobs (raw_key, pipeline_version, instance_id, state, created_at, updated_at, next_check_at)
       VALUES (?, ?, ?, 'pending', ?, ?, 0)`,
        ).bind(key, PIPELINE_VERSION, processingInstanceId(key), now, now),
      ),
    );
    const binding = { createBatch: vi.fn().mockRejectedValue(new Error("offline")), get: vi.fn() };
    expect(await repairProcessing(env.MAIL_CATALOG, binding, now)).toMatchObject({ deferred: 10 });
    expect(await repairProcessing(env.MAIL_CATALOG, binding, now)).toMatchObject({ deferred: 1 });
    // Each source: one call with the location hint, one without after the first threw.
    expect(binding.createBatch).toHaveBeenCalledTimes(22);
    expect(
      new Set(binding.createBatch.mock.calls.map(([options]) => options.instances[0].id)).size,
    ).toBe(11);
  });

  it("asks each processing instance to run in APAC", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    const create = vi.spyOn(env.MAIL_PROCESSING, "createBatch");
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toEqual({
      instances: [
        {
          id: source.instanceId,
          params: { rawKey: source.key, pipelineVersion: PIPELINE_VERSION, attempt: 0 },
          locationHint: PROCESSING_LOCATION_HINT,
        },
      ],
    });
    await instance.waitForStatus("complete");
    expect(await job(source.key)).toMatchObject({ state: "complete", failure_code: null });
  });

  it("creates an instance refused with the hint again without it", async () => {
    const keys = Array.from(
      { length: 3 },
      () => `ingest/2026-11-10/${crypto.randomUUID()}/raw.eml`,
    );
    const now = Date.now();
    await env.MAIL_CATALOG.batch(
      keys.map((key) =>
        env.MAIL_CATALOG.prepare(
          `INSERT INTO processing_jobs (raw_key, pipeline_version, instance_id, state, created_at, updated_at, next_check_at)
       VALUES (?, ?, ?, 'pending', ?, ?, 0)`,
        ).bind(key, PIPELINE_VERSION, processingInstanceId(key), now, now),
      ),
    );
    const ids = keys.map((key) => processingInstanceId(key));
    const binding = {
      createBatch: vi
        .fn()
        // The hinted call: the first is created, the second already exists, the third is
        // refused for another reason.
        .mockImplementationOnce(async ({ instances }) => ({
          created: [{ id: instances[0].id }],
          errors: [
            { index: 1, id: instances[1].id, code: 10405, message: "exists" },
            { index: 2, id: instances[2].id, code: 10001, message: "refused" },
          ],
        }))
        // The retry finds it created after all; its index 0 is the caller's index 2.
        .mockImplementationOnce(async () => ({
          created: [],
          errors: [{ index: 0, code: 10405, message: "exists" }],
        })),
      get: vi.fn(),
    };
    expect(await dispatchProcessingJobs(env.MAIL_CATALOG, binding, keys, now)).toEqual({
      claimed: 3,
      acknowledged: 3,
    });
    expect(binding.createBatch).toHaveBeenCalledTimes(2);
    const [hinted, plain] = binding.createBatch.mock.calls.map(([options]) => options.instances);
    expect(new Set(hinted.map((instance: { id: string }) => instance.id))).toEqual(new Set(ids));
    expect(
      hinted.every(
        (instance: { locationHint?: string }) => instance.locationHint === PROCESSING_LOCATION_HINT,
      ),
    ).toBe(true);
    // Only the refused instance, without the hint.
    expect(plain).toEqual([{ id: hinted[2].id, params: hinted[2].params }]);
    for (const row of await Promise.all(keys.map(job)))
      expect(row).toMatchObject({ failure_code: null, dispatched_at: now });
  });

  it("accepts a duplicate response without its optional id", async () => {
    const source = await putSource();
    const binding = {
      createBatch: vi
        .fn()
        .mockResolvedValue({ created: [], errors: [{ index: 0, code: 10405, message: "exists" }] }),
      get: vi.fn().mockResolvedValue({ status: async () => ({ status: "queued" }) }),
    };
    await requestProcessing(env.MAIL_CATALOG, binding, source.key);
    expect(await job(source.key)).toMatchObject({
      state: "pending",
      failure_code: null,
      dispatched_at: expect.any(Number),
    });
  });

  it("fences a superseded attempt inside the catalog transaction after R2 reads", async () => {
    const source = await putSource();
    const binding = { createBatch: vi.fn().mockRejectedValue(new Error("offline")), get: vi.fn() };
    await requestProcessing(env.MAIL_CATALOG, binding, source.key);
    await env.MAIL_CATALOG.prepare("UPDATE processing_jobs SET state = 'running' WHERE raw_key = ?")
      .bind(source.key)
      .run();
    const head = env.MAIL_ARCHIVE.head.bind(env.MAIL_ARCHIVE);
    vi.spyOn(env.MAIL_ARCHIVE, "head").mockImplementationOnce(async (key) => {
      await env.MAIL_CATALOG.prepare(
        "UPDATE processing_jobs SET attempt = 1, instance_id = ?, state = 'pending' WHERE raw_key = ?",
      )
        .bind(processingInstanceId(source.key, 1), source.key)
        .run();
      return head(key);
    });
    await expect(
      indexArchiveSource(env.MAIL_ARCHIVE, env.MAIL_CATALOG, source.key, source.instanceId),
    ).rejects.toThrow();
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS count FROM archive_sources").first(),
    ).toEqual({ count: 0 });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS count FROM archive_issues").first(),
    ).toEqual({ count: 0 });
    expect(await readCheckpoint(env.MAIL_CATALOG.withSession("first-primary"))).toEqual({
      cursor: null,
      revision: 0,
      pass: 0,
    });
  });

  it("prevents an older scan from overwriting an immediate observation", async () => {
    const source = await putSource();
    const session = env.MAIL_CATALOG.withSession("first-primary");
    const stale = await readCheckpoint(session);
    await indexArchiveSource(env.MAIL_ARCHIVE, env.MAIL_CATALOG, source.key);
    expect(
      await commitPage(
        session,
        stale,
        [],
        [{ key: source.key, code: "missing_raw" }],
        "stale-cursor",
      ),
    ).toEqual({ committed: false, indexed: 0, issues: 0 });
    expect(await readCheckpoint(session)).toEqual({ cursor: null, revision: 1, pass: 0 });
  });

  it("repairs pending jobs even when the archive scan fails", async () => {
    const source = await putSource();
    const now = Date.now();
    const binding = {
      createBatch: vi.fn().mockResolvedValue({ created: [{ id: source.instanceId }], errors: [] }),
      get: vi.fn().mockResolvedValue({ status: async () => ({ status: "queued" }) }),
    };
    await requestProcessing(
      env.MAIL_CATALOG,
      binding,
      source.key,
      now - PROCESSING_CHECK_INTERVAL_MS,
    );
    binding.get.mockClear();
    vi.spyOn(env.MAIL_ARCHIVE, "list").mockRejectedValueOnce(new Error("Synthetic list failure"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(
      worker.scheduled(createScheduledController(), {
        ...env,
        MAIL_PROCESSING: binding,
      } as unknown as Env),
    ).rejects.toThrow("Archive reconciliation did not complete");
    expect(binding.get).toHaveBeenCalledOnce();
  });

  it("does not expire work acknowledged after the dispatcher read", async () => {
    const source = await putSource();
    const now = Date.now();
    const binding = { createBatch: vi.fn().mockRejectedValue(new Error("offline")), get: vi.fn() };
    await requestProcessing(env.MAIL_CATALOG, binding, source.key, now);
    await env.MAIL_CATALOG.prepare(`CREATE TRIGGER acknowledge_dispatch AFTER UPDATE OF next_check_at ON processing_jobs
      BEGIN UPDATE processing_jobs SET state = 'running', dispatched_at = 1 WHERE raw_key = NEW.raw_key; END`).run();
    try {
      await repairProcessing(env.MAIL_CATALOG, binding, now + DISPATCH_WINDOW_MS);
      expect(await job(source.key)).toMatchObject({ state: "running", dispatched_at: 1 });
    } finally {
      await env.MAIL_CATALOG.exec("DROP TRIGGER acknowledge_dispatch");
    }
  });
  it("indexes immediately and keeps completed jobs terminal without touching the sweep cursor", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("complete");
    // The preview step keeps only its status in Workflow state; the text goes to D1.
    expect(await instance.waitForStepResult({ name: "extract-preview-v1" })).toEqual({
      status: "built",
    });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT preview,code_value FROM mail_previews WHERE raw_key=?")
        .bind(source.key)
        .first(),
    ).toEqual({ preview: "Body", code_value: null });
    // Remote images are not fetched at receipt while the spam boolean does not exist
    // (ADR 0019), and this synthetic receipt is too old anyway.
    expect(await instance.waitForStepResult({ name: "plan-remote-images-v1" })).toMatchObject({
      keys: [],
    });
    // Links are selected only moments after receipt (ADR 0023): nothing to download.
    expect(await instance.waitForStepResult({ name: "select-links-v1" })).toMatchObject({
      indexes: [],
    });
    // Attachment conversion and the managed corpus run at receipt (ADR 0022) and do
    // nothing without their private opt-ins.
    expect(await instance.waitForStepResult({ name: "convert-attachments-v1" })).toMatchObject({
      processed: 0,
    });
    expect(await instance.waitForStepResult({ name: "index-managed-corpus-v1" })).toEqual({
      enabled: false,
      processed: 0,
    });
    // The push step (ADR 0017 item 15) runs after the preview: this mail has no code, and
    // its status is all Workflow state keeps.
    expect(await instance.waitForStepResult({ name: "push-mail-v1-0" })).toEqual({
      status: "none",
    });
    // The reply-link step records the extraction it parsed, also for mail naming no ID.
    expect(await instance.waitForStepResult({ name: "link-replies-v1" })).toEqual({
      status: "linked",
      links: 0,
    });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM mail_reply_link_sources WHERE raw_key=?",
      )
        .bind(source.key)
        .first(),
    ).toEqual({ n: 1 });
    // So does the step that reads its From and To addresses for the filters' suggestions.
    expect(await instance.waitForStepResult({ name: "list-correspondents-v1" })).toEqual({
      status: "read",
    });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM mail_correspondent_sources WHERE raw_key=?",
      )
        .bind(source.key)
        .first(),
    ).toEqual({ n: 1 });
    // The header identity and copy group are written at receipt too (ADR 0022).
    expect(await instance.waitForStepResult({ name: "index-identity-v2" })).toBe("indexed");
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT status,identity_version FROM mail_identity WHERE raw_key=?",
      )
        .bind(source.key)
        .first(),
    ).toEqual({ status: "complete", identity_version: "identity-v2" });
    expect(await instance.getOutput()).toEqual({
      status: "extracted",
      attachmentCount: 0,
      indexed: 1,
      issues: 0,
      rawState: "present",
      receiptState: "valid",
    });
    expect(await job(source.key)).toMatchObject({
      state: "complete",
      pipeline_version: PIPELINE_VERSION,
    });
    expect(
      (
        await searchMailContent(
          env,
          { id: "synthetic-reader", scopes: ["mail:read"], fromAddresses: [] },
          { query: "Body" },
          "https://mail.example.invalid",
        )
      ).matches,
    ).toHaveLength(1);
    // The catalog and the extraction record the same original digest, so reads serve the body.
    expect(
      await readMail(
        env,
        { id: "synthetic-reader", scopes: ["mail:read"], fromAddresses: [] },
        `mail_${source.id}`,
      ),
    ).toMatchObject({
      extraction: { status: "complete" },
      content: { text: "Body\n" },
    });
    expect(await env.MAIL_CATALOG.prepare("SELECT * FROM archive_scan").first()).toEqual({
      id: 1,
      revision: 1,
      pass: 0,
      cursor: null,
    });
    const create = vi.spyOn(env.MAIL_PROCESSING, "createBatch");
    const get = vi.spyOn(env.MAIL_PROCESSING, "get");
    // Even beyond Workflow retention, D1 terminal state prevents another call.
    expect(
      await requestProcessing(
        env.MAIL_CATALOG,
        env.MAIL_PROCESSING,
        source.key,
        Date.now() + 30 * 24 * 60 * 60 * 1000,
      ),
    ).toBe("terminal");
    await repairProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING);
    expect(create).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("builds the preview while routing waits for a retry", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    // One routing failure: its retry waits the real 10 s delay.
    await instance.modify(async (modifier) => {
      await modifier.mockStepError({ name: "dispatch-routing-v1" }, new Error("Synthetic"), 1);
    });
    const started = Date.now();
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    expect(await instance.waitForStepResult({ name: "extract-preview-v1" })).toEqual({
      status: "built",
    });
    // Run after routing, the preview could not be built before that delay ended.
    expect(Date.now() - started).toBeLessThan(8000);
    await instance.waitForStatus("complete");
    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
  }, 60_000);

  it("completes a mail while the copies for observers fail (ADR 0031)", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      await modifier.mockStepError({ name: "copy-observers-v1-0" }, new Error("Synthetic outage"));
    });
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("complete");
    expect(await job(source.key)).toMatchObject({ state: "complete", failure_code: null });
  });

  it("asks again about a copy while an exclusive owner may take the mail", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify(async (modifier) => {
      await modifier.disableSleeps();
      await modifier.mockStepResult({ name: "copy-observers-v1-0" }, { status: "owner_pending" });
      await modifier.mockStepResult({ name: "copy-observers-v1-1" }, { status: "owner_pending" });
    });
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    expect(await instance.waitForStepResult({ name: "copy-observers-v1-2" })).toEqual({
      status: "none",
    });
    await instance.waitForStatus("complete");
  });

  it("keeps the preview built when the routing step exhausts its retries", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      await modifier.mockStepError({ name: "dispatch-routing-v1" }, new Error("Synthetic outage"));
    });
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("complete");
    expect(await instance.waitForStepResult({ name: "extract-preview-v1" })).toEqual({
      status: "built",
    });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT preview FROM mail_previews WHERE raw_key=?")
        .bind(source.key)
        .first("preview"),
    ).toBe("Body");
    expect(await job(source.key)).toMatchObject({ state: "complete", failure_code: null });
  });

  it("keeps routing when the preview step exhausts its retries", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      await modifier.mockStepError({ name: "extract-preview-v1" }, new Error("Synthetic outage"));
    });
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("complete");
    expect(await instance.waitForStepResult({ name: "dispatch-routing-v1" })).toMatchObject({
      status: expect.any(String),
    });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) FROM mail_previews WHERE raw_key=?")
        .bind(source.key)
        .first("COUNT(*)"),
    ).toBe(0);
    // Lexical indexing still follows both.
    expect(await instance.waitForStepResult({ name: "index-content-search-v1" })).toMatchObject({
      status: "ready",
    });
  });

  it("keeps MIME completion and its single ready event after exhausted lexical indexing retries", async () => {
    const source = await putSource(true);
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      await modifier.mockStepError(
        { name: "index-content-search-v1" },
        new Error("Synthetic lexical outage"),
      );
    });
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "extracted" });
    expect(await job(source.key)).toMatchObject({ state: "complete", failure_code: null });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT status FROM mail_extractions WHERE raw_key=?")
        .bind(source.key)
        .first("status"),
    ).toBe("complete");
    expect(
      await env.MAIL_CATALOG.prepare("SELECT status FROM mail_search_documents WHERE raw_key=?")
        .bind(source.key)
        .first(),
    ).toBeNull();
    expect(await repairContentSearch(env)).toEqual({ indexed: 1, deferred: 0 });
    expect(await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key)).toBe(
      "terminal",
    );
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) n FROM mail_events WHERE event_id=?")
        .bind(`ready:${source.instanceId}`)
        .first("n"),
    ).toBe(1);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) n FROM mail_events WHERE event_id=?")
        .bind(`failed:${source.instanceId}`)
        .first("n"),
    ).toBe(0);
  });

  it("retries a transient step", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      await modifier.mockStepError({ name: "index-mime-v1" }, new Error("Synthetic failure"), 2);
    });
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("complete");
    expect(await job(source.key)).toMatchObject({ state: "complete", failure_code: null });
  });

  it("records exhausted failures, retries with a new identity, and fences the old attempt", async () => {
    const source = await putSource();
    await using first = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await first.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      await modifier.mockStepError({ name: "index-mime-v1" }, new Error("Synthetic failure"));
    });
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await first.waitForStatus("errored");
    expect(await job(source.key)).toMatchObject({
      state: "failed",
      failure_code: "workflow_failed",
    });
    await using second = await introspectWorkflowInstance(
      env.MAIL_PROCESSING,
      processingInstanceId(source.key, 1),
    );
    expect(await retryFailedProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key, 0)).toBe(
      true,
    );
    expect(await retryFailedProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key, 0)).toBe(
      false,
    );
    const old = { rawKey: source.key, pipelineVersion: PIPELINE_VERSION, attempt: 0 } as const;
    await failProcessing(env.MAIL_CATALOG.withSession("first-primary"), old);
    await expect(
      completeProcessing(env.MAIL_CATALOG.withSession("first-primary"), old),
    ).rejects.toThrow("fenced");
    await second.waitForStatus("complete");
    expect(await job(source.key)).toMatchObject({ state: "complete", attempt: 1 });
  });

  it("extracts a complete mail again and keeps its routing (operator re-extraction)", async () => {
    const source = await putSource(true);
    await notifyingSource(source);
    await using first = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await first.waitForStatus("complete");
    const extraction = () =>
      env.MAIL_CATALOG.prepare(
        "SELECT instance_id,manifest_key,updated_at FROM mail_extractions WHERE raw_key=?",
      )
        .bind(source.key)
        .first<{ instance_id: string; manifest_key: string; updated_at: number }>();
    const before = (await extraction())!;
    // Routing decided this mail for that extraction.
    await env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs (raw_key,source_sha256,extraction_updated_at,revision,state,failure_code,updated_at)
      VALUES (?,?,?,1,'ignored','received_before_cutoff',7)`)
      .bind(source.key, source.sha256, before.updated_at)
      .run();
    const routing = () =>
      env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code,extraction_updated_at,updated_at FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(source.key)
        .first();
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_previews").run();
    await using second = await introspectWorkflowInstance(
      env.MAIL_PROCESSING,
      processingInstanceId(source.key, 1),
    );
    // Not before it is complete, and once for its attempt.
    expect(await reextractProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key, 1)).toBe(
      false,
    );
    expect(await reextractProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key, 0)).toBe(
      true,
    );
    expect(await reextractProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key, 0)).toBe(
      false,
    );
    await second.waitForStatus("complete");
    expect(await second.getOutput()).toMatchObject({ status: "reextracted", attachmentCount: 0 });
    expect(await job(source.key)).toMatchObject({ state: "complete", attempt: 1, keep_routing: 1 });
    const after = (await extraction())!;
    expect(after.instance_id).toBe(processingInstanceId(source.key, 1));
    expect(after.updated_at).toBeGreaterThan(before.updated_at);
    // The routing job moved onto the new extraction with its decision as it was, so no
    // dispatch finds it stale.
    expect(await routing()).toEqual({
      state: "ignored",
      failure_code: "received_before_cutoff",
      extraction_updated_at: after.updated_at,
      updated_at: 7,
    });
    // What is read from the extraction was built again.
    expect(await second.waitForStepResult({ name: "extract-preview-v1" })).toEqual({
      status: "built",
    });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT preview FROM mail_previews WHERE raw_key=?")
        .bind(source.key)
        .first("preview"),
    ).toBe("Body");
    // Its headers did not change, so its reply links are still current.
    expect(await second.waitForStepResult({ name: "link-replies-v1" })).toMatchObject({
      status: "current",
    });
    // The mail is not new: only the first attempt wrote its ready event.
    expect(await processingEvents(source)).toBe(1);
  });

  it("moves the routing job once when two runs of a re-extraction overlap", async () => {
    const source = await putSource();
    await using first = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await first.waitForStatus("complete");
    const extractedAt = () =>
      env.MAIL_CATALOG.prepare("SELECT updated_at FROM mail_extractions WHERE raw_key=?")
        .bind(source.key)
        .first<number>("updated_at");
    await env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs (raw_key,source_sha256,extraction_updated_at,revision,state,updated_at)
      VALUES (?,?,?,1,'ignored',7)`)
      .bind(source.key, source.sha256, await extractedAt())
      .run();
    const instanceId = processingInstanceId(source.key, 1);
    await env.MAIL_CATALOG.prepare(
      "UPDATE processing_jobs SET attempt=1,instance_id=?,state='running',completed_at=NULL,keep_routing=1 WHERE raw_key=?",
    )
      .bind(instanceId, source.key)
      .run();
    const extract = () =>
      extractArchiveMail(env.MAIL_ARCHIVE, env.MAIL_CATALOG, source.key, instanceId);
    const head = env.MAIL_ARCHIVE.head.bind(env.MAIL_ARCHIVE);
    // A step's retry finishes while its first try, past the timeout, still runs.
    vi.spyOn(env.MAIL_ARCHIVE, "head").mockImplementationOnce(async (key) => {
      expect(await extract()).toMatchObject({ status: "complete" });
      // A later write would have a later time.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return head(key);
    });
    expect(await extract()).toMatchObject({ status: "complete" });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT extraction_updated_at FROM routing_dispatch_jobs WHERE raw_key=?",
      )
        .bind(source.key)
        .first("extraction_updated_at"),
    ).toBe(await extractedAt());
  });

  it("routes nothing when a re-extraction fails before its mark is read", async () => {
    const source = await putSource(true);
    await notifyingSource(source);
    await using first = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await first.waitForStatus("complete");
    await using second = await introspectWorkflowInstance(
      env.MAIL_PROCESSING,
      processingInstanceId(source.key, 1),
    );
    await second.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      await modifier.mockStepError({ name: "index-mime-v1" }, new Error("Synthetic failure"));
    });
    expect(await reextractProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key, 0)).toBe(
      true,
    );
    await second.waitForStatus("errored");
    // The failure hook finds the mark itself and leaves routing alone.
    expect(await second.waitForStepResult({ name: "dispatch-routing-failure-v1" })).toEqual({
      status: "kept",
    });
    expect(await job(source.key)).toMatchObject({ state: "failed", attempt: 1, keep_routing: 1 });
    // The mail stays readable from its complete extraction, and no event was written.
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT status,instance_id FROM mail_extractions WHERE raw_key=?",
      )
        .bind(source.key)
        .first(),
    ).toEqual({ status: "complete", instance_id: source.instanceId });
    expect(await processingEvents(source)).toBe(1);
  });

  it("leaves the complete extraction when a re-extraction is blocked", async () => {
    const source = await putSource(true);
    await notifyingSource(source);
    await using first = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await first.waitForStatus("complete");
    const before = await env.MAIL_CATALOG.prepare("SELECT * FROM mail_extractions WHERE raw_key=?")
      .bind(source.key)
      .first();
    // A running re-extraction finds other bytes than the extraction was made from.
    const instanceId = processingInstanceId(source.key, 1);
    await env.MAIL_CATALOG.prepare(
      "UPDATE processing_jobs SET attempt=1,instance_id=?,state='running',completed_at=NULL,keep_routing=1 WHERE raw_key=?",
    )
      .bind(instanceId, source.key)
      .run();
    const other = new TextEncoder().encode("Subject: Other\r\n\r\nOther\r\n");
    const digest = await crypto.subtle.digest("SHA-256", other);
    const head = (await env.MAIL_ARCHIVE.head(source.key))!;
    await env.MAIL_ARCHIVE.put(source.key, other, {
      sha256: digest,
      customMetadata: {
        ...head.customMetadata,
        sha256: Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
      },
    });
    expect(
      await extractArchiveMail(env.MAIL_ARCHIVE, env.MAIL_CATALOG, source.key, instanceId),
    ).toMatchObject({ status: "blocked" });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT * FROM mail_extractions WHERE raw_key=?")
        .bind(source.key)
        .first(),
    ).toEqual(before);
    // A normal attempt records the block, as before.
    await env.MAIL_CATALOG.prepare("UPDATE processing_jobs SET keep_routing=0 WHERE raw_key=?")
      .bind(source.key)
      .run();
    expect(
      await extractArchiveMail(env.MAIL_ARCHIVE, env.MAIL_CATALOG, source.key, instanceId),
    ).toMatchObject({ status: "blocked", code: "source_changed" });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT status FROM mail_extractions WHERE raw_key=?")
        .bind(source.key)
        .first("status"),
    ).toBe("blocked");
  });

  it("recovers a lost creation response without a second instance or regressing completion", async () => {
    const source = await putSource();
    const now = Date.now();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    const create = env.MAIL_PROCESSING.createBatch.bind(env.MAIL_PROCESSING);
    const spy = vi
      .spyOn(env.MAIL_PROCESSING, "createBatch")
      .mockImplementationOnce(async (options) => {
        await create(options);
        throw new Error("Synthetic lost response");
      })
      // The retry without the location hint is lost too, so the job stays unacknowledged.
      .mockRejectedValueOnce(new Error("Synthetic lost response"));
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key, now);
    await instance.waitForStatus("complete");
    await repairProcessing(
      env.MAIL_CATALOG,
      env.MAIL_PROCESSING,
      now + PROCESSING_CHECK_INTERVAL_MS,
    );
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await job(source.key)).toMatchObject({ state: "complete", failure_code: null });
  });

  it("acknowledges a created instance whose hinted response was lost on the retry", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    const create = env.MAIL_PROCESSING.createBatch.bind(env.MAIL_PROCESSING);
    const spy = vi
      .spyOn(env.MAIL_PROCESSING, "createBatch")
      .mockImplementationOnce(async (options) => {
        await create(options);
        throw new Error("Synthetic lost response");
      });
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    // The retry without the hint answers 10405 for the instance the first call created.
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]?.[0]).toEqual({
      instances: [{ id: source.instanceId, params: expect.any(Object) }],
    });
    await instance.waitForStatus("complete");
    expect(await job(source.key)).toMatchObject({
      state: "complete",
      failure_code: null,
      dispatched_at: expect.any(Number),
    });
  });

  it("defers creation failures, then repairs the same pending identity", async () => {
    const source = await putSource();
    const now = Date.now();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    // Offline for the hinted call and for its retry without the hint.
    vi.spyOn(env.MAIL_PROCESSING, "createBatch")
      .mockRejectedValueOnce(new Error("Synthetic offline"))
      .mockRejectedValueOnce(new Error("Synthetic offline"));
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key, now);
    expect(await job(source.key)).toMatchObject({
      state: "pending",
      dispatched_at: null,
      failure_code: "dispatch_unavailable",
    });
    await repairProcessing(
      env.MAIL_CATALOG,
      env.MAIL_PROCESSING,
      now + PROCESSING_CHECK_INTERVAL_MS,
    );
    await instance.waitForStatus("complete");
    expect(await job(source.key)).toMatchObject({ state: "complete", attempt: 0 });
  });

  it("never recreates an acknowledged instance when status is unavailable", async () => {
    const source = await putSource();
    const now = Date.now();
    const binding = {
      createBatch: vi.fn().mockResolvedValue({ created: [{ id: source.instanceId }], errors: [] }),
      get: vi.fn().mockRejectedValue(new Error("Synthetic unavailable status")),
    };
    await requestProcessing(env.MAIL_CATALOG, binding, source.key, now);
    await repairProcessing(env.MAIL_CATALOG, binding, now + DISPATCH_WINDOW_MS * 10);
    expect(binding.createBatch).toHaveBeenCalledTimes(1);
    expect(await job(source.key)).toMatchObject({
      state: "pending",
      failure_code: "status_unavailable",
    });
  });

  it("expires a head start's running job whose Workflow was never created", async () => {
    const source = await putSource();
    const now = Date.now();
    const binding = {
      createBatch: vi.fn().mockRejectedValue(new Error("Synthetic offline")),
      get: vi.fn(),
    };
    expect(await startProcessingAtReceipt(env.MAIL_CATALOG, source.key, now)).toBe(
      source.instanceId,
    );
    await requestProcessing(env.MAIL_CATALOG, binding, source.key, now);
    expect(await job(source.key)).toMatchObject({
      state: "running",
      dispatched_at: null,
      failure_code: "dispatch_unavailable",
    });
    await repairProcessing(env.MAIL_CATALOG, binding, now + DISPATCH_WINDOW_MS);
    expect(await job(source.key)).toMatchObject({
      state: "failed",
      failure_code: "dispatch_expired",
    });
  });

  it("starts at receipt only a first attempt that no pass has begun or ended", async () => {
    const source = await putSource();
    const start = () => startProcessingAtReceipt(env.MAIL_CATALOG, source.key);
    const set = (state: string, attempt = 0) =>
      env.MAIL_CATALOG.prepare(
        "UPDATE processing_jobs SET state=?,completed_at=?,attempt=?,instance_id=? WHERE raw_key=?",
      )
        .bind(
          state,
          state === "complete" ? 1 : null,
          attempt,
          processingInstanceId(source.key, attempt),
          source.key,
        )
        .run();
    expect(await start()).toBe(source.instanceId);
    expect(await start()).toBeNull();
    await set("pending");
    expect(await start()).toBe(source.instanceId);
    for (const state of ["complete", "failed"]) {
      // oxlint-disable-next-line no-await-in-loop -- One row, one state after another.
      await set(state);
      // oxlint-disable-next-line no-await-in-loop -- See above.
      expect(await start()).toBeNull();
    }
    await set("pending", 1);
    expect(await start()).toBeNull();
  });

  it("commits the catalog again at once when another commit of the source came between", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    const head = env.MAIL_ARCHIVE.head.bind(env.MAIL_ARCHIVE);
    // The Workflow's observation reads the original after it read the revision.
    const spy = vi.spyOn(env.MAIL_ARCHIVE, "head").mockImplementationOnce(async (key) => {
      await indexArchiveSource(env.MAIL_ARCHIVE, env.MAIL_CATALOG, source.key);
      return head(key);
    });
    // Retry delays are not disabled: a step retry would outlast the test.
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("complete");
    expect(spy).toHaveBeenCalled();
    expect(await job(source.key)).toMatchObject({ state: "complete" });
  });

  it("expires uncertain dispatch before retained Workflow history can disappear", async () => {
    const source = await putSource();
    const now = Date.now();
    const binding = {
      createBatch: vi.fn().mockRejectedValue(new Error("Synthetic offline")),
      get: vi.fn(),
    };
    await requestProcessing(env.MAIL_CATALOG, binding, source.key, now);
    await repairProcessing(env.MAIL_CATALOG, binding, now + DISPATCH_WINDOW_MS);
    // Only the dispatch at ingress: with and without the location hint.
    expect(binding.createBatch).toHaveBeenCalledTimes(2);
    expect(binding.get).not.toHaveBeenCalled();
    expect(await job(source.key)).toMatchObject({
      state: "failed",
      failure_code: "dispatch_expired",
    });
  });

  it("retries completion persistence after cataloging without duplicating the source", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      await modifier.mockStepError({ name: "complete-mime-v1" }, new Error("Synthetic failure"), 2);
    });
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("complete");
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS count FROM archive_sources").first(),
    ).toEqual({ count: 1 });
    expect(await job(source.key)).toMatchObject({ state: "complete" });
  });

  it("discovers R2-only mail after dispatch failed before a ledger write", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    const database = vi.spyOn(env.MAIL_CATALOG, "withSession").mockImplementationOnce(() => {
      throw new Error("Synthetic unavailable database");
    });
    await expect(
      requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key),
    ).rejects.toThrow();
    database.mockRestore();
    expect(await job(source.key)).toBeNull();
    await reconcileArchive(env.MAIL_ARCHIVE, env.MAIL_CATALOG);
    expect(await repairProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING)).toMatchObject({
      discovered: 1,
    });
    await instance.waitForStatus("complete");
    expect(await job(source.key)).toMatchObject({ state: "complete" });
  });

  it("preserves catalog-only jobs and discovers a separate MIME job on upgrade", async () => {
    const source = await putSource();
    const legacyId = processingInstanceId(source.key, 0, "catalog-v1");
    await using legacy = await introspectWorkflowInstance(env.MAIL_PROCESSING, legacyId);
    await requestProcessing(
      env.MAIL_CATALOG,
      env.MAIL_PROCESSING,
      source.key,
      Date.now(),
      "catalog-v1",
    );
    await legacy.waitForStatus("complete");
    expect(await legacy.getOutput()).toMatchObject({ status: "cataloged" });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS count FROM mail_extractions").first(),
    ).toEqual({ count: 0 });
    const session = env.MAIL_CATALOG.withSession("first-primary");
    const before = await readProcessingJob(session, source.key, "catalog-v1");
    await using current = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    expect(await repairProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING)).toMatchObject({
      discovered: 1,
    });
    await current.waitForStatus("complete");
    expect(await current.getOutput()).toMatchObject({ status: "extracted", attachmentCount: 0 });
    expect(await readProcessingJob(session, source.key, "catalog-v1")).toEqual(before);
    expect(await job(source.key)).toMatchObject({ state: "complete", pipeline_version: "mime-v1" });
  });

  it("repairs pending legacy dispatches using the original pipeline identity", async () => {
    const source = await putSource();
    const now = Date.now();
    const binding = { createBatch: vi.fn().mockRejectedValue(new Error("offline")), get: vi.fn() };
    await requestProcessing(env.MAIL_CATALOG, binding, source.key, now, "catalog-v1");
    binding.createBatch.mockClear();
    await repairProcessing(env.MAIL_CATALOG, binding, now + PROCESSING_CHECK_INTERVAL_MS);
    expect(binding.createBatch).toHaveBeenCalledWith({
      instances: [
        {
          id: processingInstanceId(source.key, 0, "catalog-v1"),
          params: { rawKey: source.key, pipelineVersion: "catalog-v1", attempt: 0 },
        },
      ],
    });
    expect(
      parseProcessingParams({ rawKey: source.key, pipelineVersion: "unknown", attempt: 0 }),
    ).toBeNull();
  });

  it("leaves missing originals blocked instead of claiming extraction completion", async () => {
    const source = await putSource();
    await env.MAIL_ARCHIVE.delete(source.key);
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("errored");
    expect(await job(source.key)).toMatchObject({ state: "failed", completed_at: null });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT status, failure_code FROM mail_extractions WHERE raw_key = ?",
      )
        .bind(source.key)
        .first(),
    ).toEqual({ status: "blocked", failure_code: "source_missing" });
  });

  it("dispatches routing for a failed extraction of live mail (ADR 0007)", async () => {
    const source = await putSource(true);
    await notifyingSource(source);
    await env.MAIL_ARCHIVE.delete(source.key);
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    // Without a routing configuration the dispatch itself is disabled, but it runs.
    expect(await instance.waitForStepResult({ name: "dispatch-routing-failure-v1" })).toEqual({
      status: "disabled",
      processed: 0,
    });
    // The failure was recorded first.
    expect(await job(source.key)).toMatchObject({ state: "failed" });
  });

  it("retries the extraction step without creating another processing job", async () => {
    const source = await putSource();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      await modifier.mockStepError({ name: "extract-mime-v1" }, new Error("Synthetic outage"), 2);
    });
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("complete");
    expect(await job(source.key)).toMatchObject({ state: "complete", attempt: 0 });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS count FROM mail_extractions").first(),
    ).toEqual({ count: 1 });
  });

  it("ends a superseded attempt at its stale check without retries or ledger writes", async () => {
    const source = await putSource(true);
    const catalog = await notifyingSource(source);
    const seeded = await catalog();
    const newer = await ledgerRow(source.key, 1, "running");
    const reads = countLedgerReads();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      // The old attempt began before the newer attempt took the ledger over.
      await modifier.mockStepResult({ name: "begin-mime-v1" }, true);
    });
    await startAttempt(source.key);
    await instance.waitForStatus("errored");
    // One stale check and one failure lookup; five retries would add five stale checks.
    expect(reads()).toBe(2);
    expect(await job(source.key)).toEqual(newer);
    // Neither the stale attempt nor the newer attempt's row gets a failure event.
    expect(await processingEvents(source)).toBe(0);
    expect(await catalog()).toEqual(seeded);
  });

  it("ends a fenced completion without retries and keeps the terminal ledger", async () => {
    const source = await putSource(true);
    await notifyingSource(source);
    await completedExtraction(source);
    // A repair check or operator already ended this attempt after its extraction.
    const failed = await ledgerRow(source.key, 0, "failed");
    const reads = countLedgerReads();
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify(async (modifier) => {
      await modifier.disableRetryDelays();
      await modifier.mockStepResult({ name: "begin-mime-v1" }, true);
      await modifier.mockStepResult(
        { name: "index-mime-v1" },
        { indexed: 1, issues: 0, rawState: "present", receiptState: "present" },
      );
      await modifier.mockStepResult(
        { name: "extract-mime-v1" },
        { status: "complete", attachmentCount: 0 },
      );
    });
    await startAttempt(source.key);
    await instance.waitForStatus("errored");
    // One fenced completion and one failure lookup; five retries would add five reads.
    expect(reads()).toBe(2);
    expect(await job(source.key)).toEqual(failed);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) n FROM mail_events WHERE event_id=?")
        .bind(`ready:${source.instanceId}`)
        .first("n"),
    ).toBe(0);
  });

  it("still retries a D1 failure in the stale check", async () => {
    const source = await putSource(true);
    await ledgerRow(source.key, 0, "running");
    const reads = countLedgerReads(1);
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify((modifier) => modifier.disableRetryDelays());
    await startAttempt(source.key);
    await instance.waitForStatus("complete");
    expect(reads()).toBe(2);
    expect(await job(source.key)).toMatchObject({ state: "complete", failure_code: null });
    expect(await failedEvents(source.instanceId)).toBe(0);
  });

  it("defers an invalid search source to repair without retrying lexical indexing", async () => {
    const source = await putSource();
    const get = env.MAIL_ARCHIVE.get.bind(env.MAIL_ARCHIVE);
    const derived: string[] = [];
    // R2 answers that the extracted body text is gone: a stored outcome, not an outage.
    vi.spyOn(env.MAIL_ARCHIVE, "get").mockImplementation(async (key: string) => {
      if (!key.startsWith(`derived/mime-v1/${source.sha256}/`)) return get(key);
      derived.push(key);
      return null;
    });
    await using instance = await introspectWorkflowInstance(env.MAIL_PROCESSING, source.instanceId);
    await instance.modify((modifier) => modifier.disableRetryDelays());
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, source.key);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "extracted" });
    // The body text is the only derivative read, once by the preview step and once by
    // lexical indexing; retries would read it again.
    expect(derived).toHaveLength(2);
    expect(await job(source.key)).toMatchObject({ state: "complete", failure_code: null });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT status FROM mail_search_documents WHERE raw_key=?")
        .bind(source.key)
        .first("status"),
    ).toBe("retry");
  });
});
