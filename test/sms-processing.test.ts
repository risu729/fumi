import { env } from "cloudflare:workers";
import type { WorkflowStep } from "cloudflare:workers";
import { applyD1Migrations, introspectWorkflowInstance } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as postRouting from "../src/plugins/post-routing.ts";
import * as messageLook from "../src/processing/message-look.ts";
import { processingInstanceId } from "../src/processing/processing-jobs.ts";
import {
  parseSmsParams,
  processSms,
  smsInstanceId,
  startSmsProcessing,
} from "../src/processing/sms-processing.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";
import { clearMail, insertSms } from "./synthetic-live-mail.ts";

// The processing Workflow of an SMS (#788). Synthetic SMS only.
const jobOf = (rawKey: string) =>
  env.MAIL_CATALOG.prepare("SELECT state,rule_id FROM routing_dispatch_jobs WHERE raw_key=?")
    .bind(rawKey)
    .first();

/** Runs the Workflow of an SMS to its end. */
async function processed(rawKey: string) {
  await using instance = await introspectWorkflowInstance(
    env.MAIL_PROCESSING,
    smsInstanceId(rawKey),
  );
  await instance.modify((modifier) => modifier.disableRetryDelays());
  await startSmsProcessing(env, rawKey);
  await instance.waitForStatus("complete");
  return instance.getOutput();
}

beforeAll(() => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await clearMail(env.MAIL_CATALOG);
  await clearRoutingConfiguration();
  await storeRuleSet({
    revision: 1,
    generation: 1,
    enabled: true,
    routing: {
      configJson: JSON.stringify({
        schemaVersion: 1,
        adoptions: [],
        rules: [
          {
            id: "synthetic-sms",
            priority: 1,
            match: 'channel == "sms"',
            outcome: "ignore",
          },
        ],
        fallback: "unresolved",
      }),
      manifests: [],
    },
    notifyReceivedAfter: "2026-11-01T00:00:00.000Z",
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("SMS in the processing Workflow", () => {
  it("has the SMS looked at again with what its routing came to (#775)", async () => {
    const look = vi.spyOn(messageLook, "lookStep").mockResolvedValue();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rawKey = `sms/2027-01-02/${crypto.randomUUID()}/raw.json`;
    const step = (answer: () => Promise<unknown>) => ({ do: answer }) as unknown as WorkflowStep;
    await processSms(
      env,
      step(async () => ({ status: "paused" })),
      rawKey,
    );
    expect(look).toHaveBeenLastCalledWith(env, expect.anything(), rawKey, "paused");
    await processSms(
      env,
      step(async () => {
        throw new Error("synthetic");
      }),
      rawKey,
    );
    expect(look).toHaveBeenLastCalledWith(env, expect.anything(), rawKey, null);
  });

  it("routes the SMS at once, without a job in the processing ledger", async () => {
    const [sms, other] = await insertSms(env.MAIL_CATALOG, [
      { at: new Date().toISOString() },
      { at: new Date().toISOString() },
    ]);
    expect(await processed(sms!.rawKey)).toEqual({ status: "routed" });
    expect(await jobOf(sms!.rawKey)).toEqual({ state: "ignored", rule_id: "synthetic-sms" });
    expect(await jobOf(other!.rawKey)).toBeNull();
    const ledger = await env.MAIL_CATALOG.prepare(
      "SELECT COUNT(*) AS n FROM processing_jobs",
    ).first();
    expect(ledger).toEqual({ n: 0 });
  });

  it("gives the SMS to an observer of SMS once it is routed (#809)", async () => {
    const give = vi.spyOn(postRouting, "givePostRouting");
    const [sms] = await insertSms(env.MAIL_CATALOG, [{ at: new Date().toISOString() }]);
    expect(await processed(sms!.rawKey)).toEqual({ status: "routed" });
    expect(give).toHaveBeenCalledWith(env, sms!.rawKey);
  });

  it("ends without an error when routing cannot run, and leaves the SMS to the scheduled pass", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    const [sms] = await insertSms(env.MAIL_CATALOG, [
      { at: new Date().toISOString(), body: "Synthetic secret" },
    ]);
    await env.MAIL_CATALOG.prepare(
      "CREATE TRIGGER synthetic_outage BEFORE INSERT ON routing_dispatch_jobs BEGIN SELECT RAISE(ABORT,'synthetic'); END",
    ).run();
    try {
      expect(await processed(sms!.rawKey)).toEqual({ status: "deferred" });
    } finally {
      await env.MAIL_CATALOG.exec("DROP TRIGGER synthetic_outage");
    }
    expect(lines.join("\n")).toContain('"event":"routing_dispatch","status":"deferred"');
    expect(lines.join("\n")).not.toContain("Synthetic secret");
  });

  it("counts an instance that exists as started, and never rejects when none was created", async () => {
    const rawKey = `sms/2027-01-02/${crypto.randomUUID()}/raw.json`;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const starting = (code: number) =>
      startSmsProcessing(
        {
          MAIL_PROCESSING: {
            createBatch: (async () => ({
              created: [],
              errors: [{ index: 0, code, message: "synthetic" }],
            })) as unknown as Env["MAIL_PROCESSING"]["createBatch"],
          },
        },
        rawKey,
      );
    await starting(10405);
    expect(errors).not.toHaveBeenCalled();
    await starting(10001);
    const logged = errors.mock.calls.flat().join("\n");
    expect(logged).toContain("sms_processing_dispatch");
    expect(logged).toContain('"errorCode":"10001"');
  });

  it("takes only the key of an SMS original", () => {
    const uuid = crypto.randomUUID();
    const params = (rawKey: string, pipelineVersion = "sms-v1") =>
      parseSmsParams({ rawKey, pipelineVersion });
    expect(params(`sms/2027-01-02/${uuid}/raw.json`)).not.toBeNull();
    for (const rawKey of [
      `sms/2027-01-02/${uuid}/receipt.json`,
      `ingest/2027-01-02/${uuid}/raw.eml`,
      `sms/${uuid}/raw.json`,
    ])
      expect(params(rawKey)).toBeNull();
    expect(params(`sms/2027-01-02/${uuid}/raw.json`, "mime-v1")).toBeNull();
    // An SMS and a mail never share an instance.
    expect(smsInstanceId(`sms/2027-01-02/${uuid}/raw.json`)).not.toBe(
      processingInstanceId(`ingest/2027-01-02/${uuid}/raw.eml`),
    );
  });
});
