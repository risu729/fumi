import { env } from "cloudflare:workers";
import { applyD1Migrations, introspectWorkflowInstance } from "cloudflare:test";
import type { WorkflowStep } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { enrichmentInstanceId, startEnrichment } from "../src/processing/enrichment-start.ts";
import type { EnrichmentParams } from "../src/processing/enrichment-start.ts";
import * as bimi from "../src/security/bimi.ts";
import * as messageLook from "../src/processing/message-look.ts";
import { MailEnrichment } from "../src/processing/enrichment-workflow.ts";
import { MailProcessing } from "../src/processing/mail-processing.ts";
import { MAIL_PUSH_LIMITS } from "../src/plugins/web-push.ts";
import { IDENTITY_VERSION } from "../src/catalog/mail-identity.ts";
import { repairMailSmime } from "../src/security/smime-check.ts";
import { CONTENT_INDEX_LIMITS } from "../src/search/content-search.ts";
import { fillStage, retryStage, STAGE_RETRY_LIMITS } from "../src/processing/mail-stages.ts";
import { handleMailTasks } from "../src/processing/mail-tasks.ts";
import { parseMailTask, type MailStage } from "../src/shared/mail-tasks.ts";
import {
  processingInstanceId,
  readProcessingJob,
  requestProcessing,
} from "../src/processing/processing-jobs.ts";

// What follows the processing of a mail (#773). Synthetic mail only.
const receivedAt = "2026-11-10T00:00:00.000Z";
const SIGNED = [
  "Subject: Synthetic signature",
  'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; boundary="s"',
  "",
  "--s",
  "Content-Type: text/plain",
  "",
  "Body",
  "--s",
  "Content-Type: application/pkcs7-signature; name=smime.p7s",
  "Content-Transfer-Encoding: base64",
  "",
  "AAEC",
  "--s--",
  "",
].join("\r\n");

async function putMail(raw = "Subject: Synthetic enrichment\r\n\r\nBody\r\n") {
  const bytes = new TextEncoder().encode(raw);
  const ingestId = crypto.randomUUID();
  const prefix = `ingest/2026-11-10/${ingestId}`;
  const key = `${prefix}/raw.eml`;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const envelope = { from: "sender@example.invalid", to: "recipient@example.invalid" };
  await env.MAIL_ARCHIVE.put(key, bytes, {
    sha256: digest,
    customMetadata: {
      schemaVersion: "1",
      ingestId,
      receivedAt,
      sha256,
      envelopeFrom: envelope.from,
      envelopeTo: envelope.to,
      eventNotifications: "1",
    },
  });
  await env.MAIL_ARCHIVE.put(
    `${prefix}/receipt.json`,
    JSON.stringify({
      schemaVersion: 1,
      ingestId,
      receivedAt,
      envelope,
      reportedRawSize: bytes.byteLength,
      archive: { status: "stored", key, size: bytes.byteLength, sha256 },
      forward: { status: "forwarded" },
    }),
  );
  return key;
}

const stored = (table: string, key: string) =>
  env.MAIL_CATALOG.prepare(`SELECT * FROM ${table} WHERE raw_key=?`)
    .bind(key)
    .first<Record<string, unknown>>();

type Started = { instances: { id?: string; params?: unknown; locationHint?: string }[] };
const accepted = async ({ instances }: Started) => ({
  created: instances.map(({ id }) => ({ id })),
  errors: [] as { index: number; code: number; message: string }[],
});

/** The Workflow binding with its only used call replaced. */
const starting = (createBatch: (batch: Started) => Promise<unknown>) =>
  ({ createBatch }) as unknown as typeof env.MAIL_ENRICHMENT;

/** Processes a mail to the end, with `createBatch` in place of the enrichment's start. */
async function processed(key: string, createBatch?: (batch: Started) => Promise<unknown>) {
  if (createBatch)
    vi.spyOn(env.MAIL_ENRICHMENT, "createBatch").mockImplementation(
      starting(createBatch).createBatch,
    );
  await using instance = await introspectWorkflowInstance(
    env.MAIL_PROCESSING,
    processingInstanceId(key),
  );
  await instance.modify((modifier) => modifier.disableRetryDelays());
  await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, key);
  await instance.waitForStatus("complete");
}

/** Steps that do their work here. `answers` replaces a step's work: a value, a promise, or
 * an error. */
function stepping(answers: Record<string, unknown> = {}) {
  const names: string[] = [];
  const step = {
    do: async (name: string, config: unknown, run?: () => Promise<unknown>) => {
      names.push(name);
      const answer = answers[name];
      if (answer instanceof Error) throw answer;
      return answer ?? (run ?? (config as () => Promise<unknown>))();
    },
    sleep: async (name: string) => {
      names.push(name);
    },
  } as unknown as WorkflowStep;
  return { names, step };
}
const event = <Params>(payload: Params, instanceId: string) => ({
  payload,
  instanceId,
  timestamp: new Date(),
  workflowName: "synthetic",
});
// Only the runtime can construct a Workflow entrypoint; its run needs nothing but `env`.
const entrypoint = <Entry extends object>(Class: { prototype: Entry }): Entry =>
  Object.create(Class.prototype, { env: { value: env } });

/** Runs the enrichment here. */
async function enrich(params: EnrichmentParams, answers?: Record<string, unknown>) {
  const { names, step } = stepping(answers);
  const instanceId = enrichmentInstanceId(params.rawKey, params.attempt);
  const outcome = await entrypoint(MailEnrichment).run(event(params, instanceId), step);
  return { names, outcome };
}

/** Runs the processing of a live mail here, with every step answered. */
function process(rawKey: string, answers: Record<string, unknown>) {
  const done = { status: "current", changed: false };
  const { names, step } = stepping({
    "begin-mime-v1": true,
    "index-mime-v1": done,
    "read-attempt-v2": { keepRouting: false, imported: false },
    "extract-mime-v1": { status: "complete", attachmentCount: 0, changed: false },
    "complete-mime-v1": true,
    ...Object.fromEntries(
      [
        "extract-preview-v1",
        "sign-in-link-v1",
        "push-mail-v1-0",
        "copy-observers-v1-0",
        `index-${IDENTITY_VERSION}`,
        "link-replies-v1",
        "list-correspondents-v1",
        "index-content-search-v1",
        "dispatch-routing-v1",
        "start-enrichment-v1",
        "queue-look-v1",
      ].map((name) => [name, done]),
    ),
    ...answers,
  });
  const params = { rawKey, attempt: 0, pipelineVersion: "mime-v1" as const };
  const ended = entrypoint(MailProcessing).run(event(params, processingInstanceId(rawKey)), step);
  return { names, ended };
}
const live = (rawKey: string): EnrichmentParams => ({ rawKey, attempt: 0, imported: false });

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
afterEach(() => vi.restoreAllMocks());

describe("enrichment after processing (#773)", () => {
  it("is started by the processing Workflow and runs to its end", async () => {
    const key = await putMail();
    await using instance = await introspectWorkflowInstance(
      env.MAIL_ENRICHMENT,
      enrichmentInstanceId(key, 0),
    );
    await processed(key);
    await instance.waitForStatus("complete");
    // This synthetic receipt is too old to fetch images or links for (ADR 0019, ADR 0023).
    expect(await instance.waitForStepResult({ name: "plan-remote-images-v1" })).toMatchObject({
      keys: [],
    });
    expect(await instance.waitForStepResult({ name: "select-links-v1" })).toMatchObject({
      indexes: [],
    });
    // It has no logo, so no open list is told (#777).
    expect(await instance.waitForStepResult({ name: "check-bimi-v1" })).toEqual({ changed: false });
    // Does nothing without its private opt-in (ADR 0022).
    expect(await instance.waitForStepResult({ name: "convert-attachments-v1" })).toMatchObject({
      processed: 0,
    });
    expect(await instance.getOutput()).toEqual({ status: "enriched" });
  });

  it("starts once the mail is processed and can be found, near the catalog", async () => {
    const key = await putMail();
    const found: unknown[] = [];
    const createBatch = vi.fn(async (batch: Started) => {
      found.push(
        (await readProcessingJob(env.MAIL_CATALOG.withSession("first-primary"), key))?.state,
        (await stored("mail_search_documents", key))?.["status"],
        (await stored("mail_bimi", key)) === null,
      );
      return accepted(batch);
    });
    await processed(key, createBatch);
    expect(found).toEqual(["complete", "ready", true]);
    expect(createBatch.mock.calls).toEqual([
      [
        {
          instances: [
            { id: enrichmentInstanceId(key, 0), params: live(key), locationHint: "apac" },
          ],
        },
      ],
    ]);
  });

  it("waits for routing, whose decision the images and links need", async () => {
    const routing = Promise.withResolvers<unknown>();
    const { names, ended } = process(await putMail(), { "dispatch-routing-v1": routing.promise });
    await vi.waitFor(() => expect(names).toContain("push-mail-v1-0"));
    await scheduler.wait(20);
    expect(names).not.toContain("start-enrichment-v1");
    routing.resolve({ status: "complete", changed: false });
    await ended;
    expect(names.slice(-2)).toEqual(["start-enrichment-v1", "queue-look-v1"]);
  });

  it("has a mail looked at again with what its routing and its copies came to (#775)", async () => {
    const look = vi.spyOn(messageLook, "lookStep").mockResolvedValue();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routed = await putMail();
    await process(routed, { "dispatch-routing-v1": { status: "paused" } }).ended;
    expect(look).toHaveBeenLastCalledWith(env, expect.anything(), routed, "paused");
    for (const step of ["dispatch-routing-v1", "copy-observers-v1-0"]) {
      // oxlint-disable-next-line no-await-in-loop -- One mail after the other.
      const key = await putMail();
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await process(key, { [step]: new Error("synthetic") }).ended;
      expect(look).toHaveBeenLastCalledWith(env, expect.anything(), key, null);
    }
    // An owner that may still take the mail after the last round of copies.
    const open = await putMail();
    const rounds = Array.from({ length: MAIL_PUSH_LIMITS.ownerWaitsMs.length + 1 }, (_, round) => [
      `copy-observers-v1-${round}`,
      { status: "owner_pending" },
    ]);
    await process(open, Object.fromEntries(rounds)).ended;
    expect(look).toHaveBeenLastCalledWith(env, expect.anything(), open, null);
    expect(error).toHaveBeenCalledTimes(2);
    for (const answer of [{ status: "stale" }, new Error("synthetic")]) {
      // oxlint-disable-next-line no-await-in-loop -- As above.
      const key = await putMail();
      const { ended } = process(key, {
        "extract-mime-v1": new Error("synthetic"),
        "record-mime-failure-v1": true,
        "dispatch-routing-failure-v1": answer,
      });
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await expect(ended).rejects.toThrow("Mail processing failed");
      const answered = answer instanceof Error ? null : "stale";
      expect(look).toHaveBeenLastCalledWith(env, expect.anything(), key, answered);
    }
  });

  it("is not started for a re-extraction", async () => {
    const { names, ended } = process(await putMail(), {
      "read-attempt-v2": { keepRouting: true, imported: false },
    });
    expect(await ended).toMatchObject({ status: "reextracted" });
    expect(names).toContain("index-content-search-v1");
    expect(names).not.toContain("start-enrichment-v1");
  });

  it("leaves a processed mail as it is when it cannot be started", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await putMail();
    await processed(key, async () => {
      throw new Error("private platform diagnostic");
    });
    expect(
      await readProcessingJob(env.MAIL_CATALOG.withSession("first-primary"), key),
    ).toMatchObject({ state: "complete", failure_code: null });
    const logs = error.mock.calls.map(([line]) => String(line));
    expect(logs.filter((line) => line.includes('"mail_enrichment"'))).toHaveLength(1);
    expect(logs.join("\n")).not.toMatch(/private platform/);
  });

  it("takes an instance that an earlier try created for its own", async () => {
    const key = await putMail();
    const answering = (code: number) => ({
      ...env,
      MAIL_ENRICHMENT: starting(async () => ({
        created: [],
        errors: [{ index: 0, code, message: "" }],
      })),
    });
    expect(await startEnrichment(answering(10405), live(key))).toEqual({ status: "started" });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(startEnrichment(answering(10001), live(key))).rejects.toThrow("not acknowledged");
  });

  it("starts for an imported mail only to check its signature", async () => {
    const createBatch = vi.fn(accepted);
    const settings = { ...env, MAIL_ENRICHMENT: starting(createBatch) };
    const plain = await putMail();
    const signed = await putMail(SIGNED);
    for (const key of [plain, signed])
      // oxlint-disable-next-line no-await-in-loop -- One mail at a time.
      await processed(key, accepted);
    const imported = (rawKey: string) => ({ rawKey, attempt: 0, imported: true });
    expect(await startEnrichment(settings, imported(plain))).toEqual({
      status: "nothing_to_enrich",
    });
    expect(createBatch).not.toHaveBeenCalled();
    expect(await startEnrichment(settings, imported(signed))).toEqual({ status: "started" });
    expect(createBatch).toHaveBeenCalledOnce();
    expect(await stored("mail_smime", plain)).toBeNull();
    // Should the instance never run, the scheduled pass finds the mail by this record.
    expect(await stored("mail_smime", signed)).toMatchObject({
      result: "check_failed",
      attempts: 0,
    });
    const { names } = await enrich(imported(signed));
    expect(names).toEqual(["check-smime-v1", "queue-stages-v1"]);
    expect(await stored("mail_smime", signed)).toMatchObject({ attempts: 1 });
  });

  it("leaves the signature of an imported mail to the scheduled pass when it cannot start", async () => {
    const key = await putMail(SIGNED);
    await processed(key, accepted);
    await env.MAIL_CATALOG.prepare(
      "UPDATE archive_sources SET source_kind='gmail',notify_events=0,forward_status=NULL,receipt_snapshot=NULL WHERE raw_key=?",
    )
      .bind(key)
      .run();
    const settings = {
      ...env,
      MAIL_ENRICHMENT: starting(async () => {
        throw new Error("Synthetic outage");
      }),
    };
    await expect(
      startEnrichment(settings, { rawKey: key, attempt: 0, imported: true }),
    ).rejects.toThrow();
    const later = { now: () => Date.now() + 11 * 60_000, fetch: vi.fn<typeof fetch>() };
    // Nothing else makes the pass look at it.
    await env.MAIL_CATALOG.prepare("UPDATE smime_settings SET backfilled_at='2026-01-01'").run();
    await repairMailSmime(env, later);
    const row = await stored("mail_smime", key);
    expect(row).toMatchObject({ attempts: 1 });
    expect(row?.["result"]).not.toBe("check_failed");
  });

  it("goes on to the next stage when one fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await putMail();
    const outage = new Error("Synthetic outage");
    const stages = [
      "plan-remote-images-v1",
      "select-links-v1",
      "check-bimi-v1",
      "check-smime-v1",
      "convert-attachments-v1",
    ];
    const { names, outcome } = await enrich(
      live(key),
      Object.fromEntries(stages.map((name) => [name, outage])),
    );
    expect(names).toEqual([...stages, "queue-stages-v1"]);
    expect(outcome).toEqual({ status: "enriched" });
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)).event)).toEqual([
      "mail_remote_images",
      "mail_link_selection",
      "mail_bimi",
      "mail_smime",
      "attachment_conversion",
    ]);
  });

  it("tells open lists of a BIMI check only when it found a logo (#777)", async () => {
    const key = await putMail();
    const notices = vi.spyOn(env.MAIL_LIVE, "getByName");
    const check = vi.spyOn(bimi, "checkMailBimi");
    for (const [result, told] of [
      ["vmc", 1],
      ["cmc", 1],
      ["self_asserted", 1],
      ["no_record", 0],
      ["check_failed", 0],
      [null, 0],
    ] as const) {
      check.mockResolvedValue(result);
      notices.mockClear();
      // oxlint-disable-next-line no-await-in-loop -- One check at a time.
      await enrich(live(key));
      expect(notices, String(result)).toHaveBeenCalledTimes(told);
      notices.mockClear();
      // oxlint-disable-next-line no-await-in-loop -- The same check, tried again by its task.
      await retryStage(env, { task: "retry_stage", stage: "mail_bimi", rawKey: key, since: 0 });
      expect(notices, `${result} again`).toHaveBeenCalledTimes(told);
    }
  });

  it("indexes again after a downloaded file", async () => {
    const key = await putMail();
    const { names } = await enrich(live(key), {
      "select-links-v1": { status: "selected", indexes: [0, 3] },
      "download-link-v1-0": new Error("Synthetic outage"),
      "download-link-v1-3": { state: "fetched" },
      "convert-attachments-v1": { processed: 0, submitted: 0 },
    });
    expect(names).toEqual([
      "plan-remote-images-v1",
      "select-links-v1",
      "download-link-v1-0",
      "abandon-link-v1-0",
      "download-link-v1-3",
      "check-bimi-v1",
      "check-smime-v1",
      "convert-attachments-v1",
      "index-content-search-v1-converted-0",
      "queue-stages-v1",
    ]);
  });

  it("refuses parameters that do not name its own mail and attempt", async () => {
    const key = await putMail();
    const run = (payload: unknown, instanceId: string) =>
      entrypoint(MailEnrichment).run(
        event(payload as EnrichmentParams, instanceId),
        {} as WorkflowStep,
      );
    for (const payload of [
      null,
      { rawKey: key, attempt: 0 },
      { ...live(key), attempt: 1 },
      { ...live(key), rawKey: "ingest/other" },
    ])
      // oxlint-disable-next-line no-await-in-loop -- Nothing runs.
      await expect(run(payload, enrichmentInstanceId(key, 0))).rejects.toThrow("Invalid mail");
  });
});

describe("a stage that failed (#776)", () => {
  const MINUTE = 60_000;
  const sending = () =>
    vi.spyOn(env.MAIL_TASKS, "send").mockImplementation(async () => ({}) as never);
  /** The tries that were queued: their stage and their delay in minutes. */
  const tries = (send: ReturnType<typeof sending>) =>
    send.mock.calls.map(([task, options]) => {
      expect(parseMailTask(task)).toEqual(task);
      const { stage } = task as { stage: MailStage };
      return [stage, Math.round(Number(options?.delaySeconds) / 60)];
    });
  const retry = (stage: MailStage, rawKey: string, since = Date.now()) =>
    retryStage(env, { task: "retry_stage", stage, rawKey, since });
  const quiet = () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    return vi.spyOn(console, "error").mockImplementation(() => undefined);
  };

  it("is queued by the Workflow of the mail, for a minute later", async () => {
    quiet();
    const send = sending();
    const outage = new Error("Synthetic outage");
    const { names, ended } = process(await putMail(), {
      "extract-preview-v1": outage,
      [`index-${IDENTITY_VERSION}`]: outage,
      "link-replies-v1": outage,
      "list-correspondents-v1": outage,
      "index-content-search-v1": outage,
      "start-enrichment-v1": outage,
    });
    await ended;
    expect(names).toContain("queue-stages-v1");
    expect(tries(send).toSorted()).toEqual([
      ["attachment_conversion", 1],
      ["content_search", 1],
      ["mail_bimi", 1],
      ["mail_correspondents", 1],
      ["mail_identity", 1],
      ["mail_preview", 1],
      ["mail_reply_links", 1],
      ["mail_smime", 1],
    ]);
  });

  it("is queued for a re-extraction and for an imported mail too", async () => {
    quiet();
    const send = sending();
    const outage = new Error("Synthetic outage");
    for (const [attempt, answer] of [
      [{ keepRouting: true, imported: false }, { "extract-preview-v1": outage }],
      [{ keepRouting: false, imported: true }, { "start-enrichment-v1": outage }],
    ] as const)
      // oxlint-disable-next-line no-await-in-loop -- One mail at a time.
      await process(await putMail(), { "read-attempt-v2": attempt, ...answer }).ended;
    expect(tries(send)).toEqual([
      // A new extraction drops the conversions.
      ["attachment_conversion", 1],
      ["mail_preview", 1],
      ["mail_smime", 1],
    ]);
  });

  it("is queued for when its row says, and not when nothing is to be tried again", async () => {
    quiet();
    const key = await putMail(SIGNED);
    await processed(key, accepted);
    const send = sending();
    await enrich(live(key));
    expect(tries(send)).toEqual([]);
    const set = (attempts: number) =>
      env.MAIL_CATALOG.prepare(
        "UPDATE mail_bimi SET result='check_failed',attempts=?,checked_at=? WHERE raw_key=?",
      )
        .bind(attempts, Date.now(), key)
        .run();
    await set(1);
    await enrich(live(key), { "check-bimi-v1": {} });
    expect(tries(send)).toEqual([["mail_bimi", 10]]);
    // The row has the limit on the tries.
    await set(5);
    await enrich(live(key), { "check-bimi-v1": {} });
    expect(send).toHaveBeenCalledOnce();
  });

  it("is done by the task, which a second message does not do again", async () => {
    quiet();
    const key = await putMail();
    await processed(key, accepted);
    const tables = {
      mail_identity: "mail_identity",
      mail_preview: "mail_previews",
      mail_reply_links: "mail_reply_link_sources",
      mail_correspondents: "mail_correspondent_sources",
      content_search: "mail_search_documents",
    } as const;
    for (const [stage, table] of Object.entries(tables)) {
      // oxlint-disable-next-line no-await-in-loop -- One stage at a time.
      const before = await stored(table, key);
      expect(before, stage).not.toBeNull();
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await env.MAIL_CATALOG.prepare(`DELETE FROM ${table} WHERE raw_key=?`).bind(key).run();
      for (let message = 0; message < 2; message++)
        // oxlint-disable-next-line no-await-in-loop -- As above.
        expect(await retry(stage as MailStage, key), stage).toBeNull();
      // oxlint-disable-next-line no-await-in-loop -- As above.
      expect(await stored(table, key), stage).not.toBeNull();
    }
  });

  it("is tried again when its row is due, further and further apart, for a day", async () => {
    quiet();
    const key = await putMail();
    await processed(key, accepted);
    const fails = async (checkedAt: number) =>
      env.MAIL_CATALOG.prepare(
        `INSERT INTO mail_bimi(raw_key,result,checked_at,attempts) VALUES(?,'check_failed',?,1)
          ON CONFLICT(raw_key) DO UPDATE SET checked_at=excluded.checked_at`,
      )
        .bind(key, checkedAt)
        .run();
    const after = async (age: number) =>
      Math.round(((await retry("mail_bimi", key, Date.now() - age)) ?? Number.NaN) / MINUTE);
    await fails(Date.now());
    expect(await after(0)).toBe(10);
    expect(await after(5 * 60 * MINUTE)).toBe(30);
    expect(await after(STAGE_RETRY_LIMITS.endMs)).toBeNaN();
    // None of these messages used up one of the row's tries.
    expect(await stored("mail_bimi", key)).toMatchObject({ attempts: 1 });
    await fails(Date.now() - 11 * MINUTE);
    expect(await after(0)).toBeNaN();
    expect(await stored("mail_bimi", key)).toMatchObject({
      attempts: 2,
      result: "no_authentication",
    });
  });

  it("queues the index of a mail that cannot be indexed after a conversion", async () => {
    quiet();
    const send = sending();
    const key = await putMail();
    await processed(key, accepted);
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_search_documents WHERE raw_key=?")
      .bind(key)
      .run();
    vi.spyOn(env.MAIL_ARCHIVE, "get").mockRejectedValue(new Error("Synthetic outage"));
    expect(await retry("attachment_conversion", key)).toBeNull();
    expect(tries(send)).toEqual([["content_search", 1]]);
  });

  it("leaves the message to Queues when it fails without a record", async () => {
    const error = quiet();
    sending();
    const key = await putMail();
    await processed(key, accepted);
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_previews WHERE raw_key=?").bind(key).run();
    vi.spyOn(env.MAIL_ARCHIVE, "get").mockRejectedValue(new Error("private storage diagnostic"));
    const body = { task: "retry_stage", stage: "mail_preview", rawKey: key, since: Date.now() };
    const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await handleMailTasks({ messages: [message] } as unknown as MessageBatch, env);
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(JSON.stringify(error.mock.calls)).not.toContain("private storage");
  });

  it("does not fail the Workflow when its try cannot be queued", async () => {
    const error = quiet();
    vi.spyOn(env.MAIL_TASKS, "send").mockRejectedValue(new Error("Synthetic outage"));
    const { ended } = process(await putMail(), { "link-replies-v1": new Error("Synthetic") });
    expect(await ended).toMatchObject({ status: "extracted" });
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)).event)).toContain(
      "mail_stages",
    );
  });

  it("is found by the hourly sweep, which goes on in tasks until the next one", async () => {
    quiet();
    const send = sending();
    const key = await putMail();
    await processed(key, accepted);
    // More than one run reads: copies of its rows, since processing each would take seconds.
    const copies = JSON.stringify(
      Array.from({ length: CONTENT_INDEX_LIMITS.repair }, (_, copy) => copy),
    );
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(
        `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
         SELECT source_kind,source_namespace,'copy-'||n.value,'synthetic/copy/'||n.value,'synthetic/receipt/'||n.value,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision
         FROM archive_sources s,json_each(?) n WHERE s.raw_key=?`,
      ).bind(copies, key),
      env.MAIL_CATALOG.prepare(
        `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,body_text_key,body_html_key,manifest_key,updated_at)
         SELECT 'synthetic/copy/'||n.value,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,body_text_key,body_html_key,manifest_key,updated_at
         FROM mail_extractions e,json_each(?) n WHERE e.raw_key=?`,
      ).bind(copies, key),
    ]);
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare("DELETE FROM mail_search_documents"),
      env.MAIL_CATALOG.prepare("DELETE FROM catalog_scans"),
    ]);
    const until = Date.now() + 30 * MINUTE;
    await fillStage(env, "content_search", until);
    expect(send.mock.calls).toEqual([
      [{ task: "fill_stage", stage: "content_search", until }, { delaySeconds: 15 }],
    ]);
    send.mockClear();
    const message = {
      body: { task: "fill_stage", stage: "content_search", until },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    };
    for (let run = 0; run < 20; run++)
      // oxlint-disable-next-line no-await-in-loop -- One run after the other.
      await handleMailTasks({ messages: [message] } as unknown as MessageBatch, env);
    expect(message.ack).toHaveBeenCalledTimes(20);
    // The last runs found nothing more and queued nothing.
    expect(send.mock.calls.length).toBeLessThan(20);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM mail_search_documents WHERE status='ready' AND (raw_key=? OR raw_key LIKE 'synthetic/copy/%')",
      )
        .bind(key)
        .first("n"),
    ).toBe(CONTENT_INDEX_LIMITS.repair + 1);
    send.mockClear();
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_search_documents").run();
    await env.MAIL_CATALOG.prepare("DELETE FROM catalog_scans").run();
    await fillStage(env, "content_search", Date.now());
    expect(send).not.toHaveBeenCalled();
  });
});
