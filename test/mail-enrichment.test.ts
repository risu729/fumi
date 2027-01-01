import { env } from "cloudflare:workers";
import { applyD1Migrations, introspectWorkflowInstance } from "cloudflare:test";
import type { WorkflowStep } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { enrichmentInstanceId, startEnrichment } from "../src/processing/enrichment-start.ts";
import type { EnrichmentParams } from "../src/processing/enrichment-start.ts";
import { MailEnrichment } from "../src/processing/mail-enrichment.ts";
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

/** Runs the enrichment here. `answers` replaces a step's work: a value, or an error. */
async function enrich(params: EnrichmentParams, answers: Record<string, unknown> = {}) {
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
  // Only the runtime can construct a Workflow entrypoint; its run needs nothing but `env`.
  const enrichment: MailEnrichment = Object.create(MailEnrichment.prototype, {
    env: { value: env },
  });
  const outcome = await enrichment.run(
    {
      payload: params,
      instanceId: enrichmentInstanceId(params.rawKey, params.attempt),
      timestamp: new Date(),
      workflowName: "synthetic",
    },
    step,
  );
  return { names, outcome };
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
    expect(await instance.waitForStepResult({ name: "check-bimi-v1" })).toEqual({ changed: true });
    // Does nothing without its private opt-in (ADR 0022).
    expect(await instance.waitForStepResult({ name: "convert-attachments-v1" })).toMatchObject({
      processed: 0,
    });
    expect(await instance.getOutput()).toEqual({ status: "enriched" });
  });

  it("starts once routing has decided and the mail can be found, near the catalog", async () => {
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
    const { names } = await enrich(imported(signed));
    expect(names).toEqual(["check-smime-v1"]);
    expect(await stored("mail_smime", signed)).not.toBeNull();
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
    expect(names).toEqual(stages);
    expect(outcome).toEqual({ status: "enriched" });
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)).event)).toEqual([
      "mail_remote_images",
      "mail_link_selection",
      "mail_bimi",
      "mail_smime",
      "attachment_conversion",
    ]);
  });

  it("collects OCR for at most ten minutes, and indexes what it brought", async () => {
    const key = await putMail();
    const waiting = { processed: 0, submitted: 1 };
    const collected = Array.from({ length: 10 }, (_, round) => round + 1);
    const { names } = await enrich(live(key), {
      "convert-attachments-v1": waiting,
      ...Object.fromEntries(collected.map((n) => [`collect-attachments-v1-${n}`, waiting])),
      "collect-attachments-v1-2": { processed: 1, submitted: 1 },
    });
    expect(names.slice(names.indexOf("convert-attachments-v1") + 1)).toEqual(
      collected.flatMap((n) => [
        `wait-attachment-ocr-v1-${n}`,
        `collect-attachments-v1-${n}`,
        ...(n === 2 ? ["index-content-search-v1-converted-2"] : []),
      ]),
    );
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
    ]);
  });

  it("refuses parameters that do not name its own mail and attempt", async () => {
    const key = await putMail();
    const run = (payload: unknown, instanceId: string) =>
      (Object.create(MailEnrichment.prototype, { env: { value: env } }) as MailEnrichment).run(
        {
          payload: payload as EnrichmentParams,
          instanceId,
          timestamp: new Date(),
          workflowName: "synthetic",
        },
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
