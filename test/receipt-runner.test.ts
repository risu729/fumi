import { env } from "cloudflare:workers";
import {
  applyD1Migrations,
  createExecutionContext,
  introspectWorkflowInstance,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import PostalMime from "postal-mime";
import worker from "../src/index.ts";
import type { PluginOfferRequest, RoutingOfferService } from "../src/routing/plugin-offer.ts";
import {
  processingInstanceId,
  readProcessingJob,
  startProcessingAtReceipt,
} from "../src/processing/processing-jobs.ts";
import {
  handOffReceipt,
  RECEIPT_RUNNER_LIMITS,
  runReceipt,
  type ReceiptRunner,
  type StoredMail,
} from "../src/ingress/receipt-runner.ts";
import { storeRuleSet } from "./routing-store.ts";

// The head start of a new live mail (ADR 0029). Synthetic mail, owner and subscription only.
const OWNER = "user:synthetic-owner";
const CODE_SUBJECT = "Your sign-in code";
const OWNER_SUBJECT = "Synthetic owner code";

const base64url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes as ArrayBuffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

let vapid: string;

/** An original and its receipt, as the email handler stores them, received just now. */
async function stored(subject = CODE_SUBJECT, raw?: string): Promise<StoredMail> {
  const bytes = new TextEncoder().encode(
    raw ??
      [
        "From: Sender <sender@example.invalid>",
        "To: owner@example.invalid",
        `Message-ID: <${crypto.randomUUID()}@example.invalid>`,
        `Subject: ${subject}`,
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Your verification code is 482913. It expires in 10 minutes.",
        "",
      ].join("\r\n"),
  );
  const ingestId = crypto.randomUUID();
  const receivedAt = new Date().toISOString();
  const prefix = `ingest/${receivedAt.slice(0, 10)}/${ingestId}`;
  const rawKey = `${prefix}/raw.eml`;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const rawSha256 = hex(digest);
  const envelope = { from: "sender@example.invalid", to: "owner@example.invalid" };
  await env.MAIL_ARCHIVE.put(rawKey, bytes, {
    sha256: digest,
    customMetadata: {
      schemaVersion: "1",
      eventNotifications: "1",
      ingestId,
      receivedAt,
      envelopeFrom: envelope.from,
      envelopeTo: envelope.to,
      sha256: rawSha256,
    },
  });
  await env.MAIL_ARCHIVE.put(
    `${prefix}/receipt.json`,
    JSON.stringify({
      schemaVersion: 5,
      ingestId,
      receivedAt,
      envelope,
      reportedRawSize: bytes.byteLength,
      archive: { status: "stored", key: rawKey, size: bytes.byteLength, sha256: rawSha256 },
      forward: { status: "skipped", reason: "not_awaited" },
    }),
  );
  return { rawKey, ingestId, receivedAt, rawSha256, bytes };
}

/** The Worker's bindings with a Workflow that is never started, unless given. */
function bindings(over: Partial<Env> = {}) {
  const createBatch = vi.fn().mockImplementation(async ({ instances }) => ({
    created: instances,
    errors: [],
  }));
  const status = vi.fn().mockResolvedValue({ status: "queued" });
  const whole = {
    ...env,
    MAIL_LIVE: { getByName: () => ({ changed: async () => 1 }) },
    MAIL_PROCESSING: { createBatch, get: vi.fn().mockResolvedValue({ status }) },
    MAIL_GRANTS: JSON.stringify({ [OWNER]: { scopes: ["mail:read"], fromAddresses: [] } }),
    WEB_PUSH_VAPID: vapid,
    ...over,
  } as unknown as Env;
  return { whole, createBatch };
}

/** An exclusive owner answering `result`. */
function owner(answer: () => Promise<"handled" | "not_applicable">) {
  const offers: PluginOfferRequest[] = [];
  const service: RoutingOfferService = {
    async offer(request) {
      offers.push(request);
      return {
        schemaVersion: 1,
        operationId: request.operationId,
        result: await answer(),
      };
    },
    async receipt(request) {
      return { ...request, result: "not_found" };
    },
  };
  return {
    offers,
    ROUTING_RPC_OWNERS: JSON.stringify([{ ref: "owner", identity: "synthetic" }]),
    ROUTING_OWNER_RPC_0: service,
  };
}

/** What the object does for a mail, with the test's bindings. */
const headStart = (whole: Env, mail: StoredMail) =>
  runReceipt(whole, mail, startProcessingAtReceipt(whole.MAIL_CATALOG, mail.rawKey));

const job = (rawKey: string) =>
  readProcessingJob(env.MAIL_CATALOG.withSession("first-primary"), rawKey);
const row = (table: string, rawKey: string) =>
  env.MAIL_CATALOG.prepare(`SELECT * FROM ${table} WHERE raw_key=?`)
    .bind(rawKey)
    .first<Record<string, unknown>>();

/** What the mail's push recorded; null when there was none. */
const pushed = async (rawKey: string) =>
  JSON.parse(
    (await env.MAIL_CATALOG.prepare(
      "SELECT result_json FROM plugin_deliveries WHERE raw_key=? AND plugin_id='web-push'",
    )
      .bind(rawKey)
      .first<string>("result_json")) ?? "null",
  ) as Record<string, unknown> | null;

/** The head start's own log line. */
function line(log: { mock: { calls: unknown[][] } }) {
  return log.mock.calls
    .map(([value]) => JSON.parse(String(value)) as Record<string, unknown>)
    .find((entry) => entry["event"] === "receipt_runner");
}

let fetched: ReturnType<typeof pushService>;
const pushService = () =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 201 }));

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ])) as CryptoKeyPair;
  vapid = JSON.stringify({
    publicKey: base64url((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
    privateKey: ((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d!,
  });
  const phone = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  await env.MAIL_CATALOG.prepare(
    "INSERT INTO web_push_subscriptions(endpoint,principal_id,p256dh,auth,created_at) VALUES(?,?,?,?,0)",
  )
    .bind(
      "https://fcm.googleapis.com/fcm/send/synthetic-phone",
      OWNER,
      base64url((await crypto.subtle.exportKey("raw", phone.publicKey)) as ArrayBuffer),
      base64url(crypto.getRandomValues(new Uint8Array(16))),
    )
    .run();
  const manifest = {
    schemaVersion: 1,
    pluginId: "synthetic-owner",
    version: "1.0.0",
    protocol: "fumi-offer-v1",
    mode: "exclusive",
    inputFields: ["subject"],
    offerInputFields: ["subject", "signIn"],
    capabilities: ["offer"],
    match: `subject == ${JSON.stringify(OWNER_SUBJECT)}`,
  };
  await storeRuleSet({
    revision: 1,
    generation: 1,
    enabled: true,
    routing: {
      configJson: JSON.stringify({
        schemaVersion: 1,
        adoptions: [{ pluginId: "synthetic-owner", ref: "owner", priority: 1, enabled: true }],
        rules: [
          { id: "synthetic-code", priority: 1, match: "hasCode", push: true },
          // Read by the live rules too: the sender's verdict.
          {
            id: "synthetic-domain",
            priority: 2,
            match: 'authDomain == "other.invalid"',
            outcome: "ignore",
          },
        ],
        fallback: "unresolved",
      }),
      manifests: [{ json: JSON.stringify(manifest) }],
    },
  });
});
beforeEach(() => {
  fetched = pushService();
});
afterEach(() => vi.restoreAllMocks());

/** The preview of a mail cannot be written. */
function failPreview(message: string) {
  const prepare = env.MAIL_CATALOG.prepare.bind(env.MAIL_CATALOG);
  return vi.spyOn(env.MAIL_CATALOG, "prepare").mockImplementation((sql) => {
    if (sql.includes("INSERT INTO mail_previews")) throw new Error(message);
    return prepare(sql);
  });
}

describe("head start at receipt (ADR 0029)", () => {
  it("reads and pushes a code before the Workflow runs, and leaves the job to the Workflow", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const mail = await stored();
    const { whole, createBatch } = bindings();
    await headStart(whole, mail);
    expect(await row("mail_previews", mail.rawKey)).toMatchObject({ code_value: "482913" });
    expect(fetched).toHaveBeenCalledOnce();
    expect(await pushed(mail.rawKey)).toEqual({ reason: "code", devices: 1, accepted: 1 });
    // The Workflow was created under the same ID, and only it completes the job.
    expect(createBatch).toHaveBeenCalledOnce();
    expect(createBatch.mock.calls[0]![0].instances[0].id).toBe(processingInstanceId(mail.rawKey));
    expect(await job(mail.rawKey)).toMatchObject({ state: "running", completed_at: null });
    expect(await row("routing_dispatch_jobs", mail.rawKey)).toBeNull();
    // Fixed states and milliseconds only.
    const entry = line(log)!;
    expect(entry).toMatchObject({ status: "pushed", ingestId: mail.ingestId });
    for (const name of ["acceptedMs", "cataloguedMs", "extractedMs", "readMs", "pushedMs"])
      expect(entry[name]).toEqual(expect.any(Number));
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/482913|example\.invalid|sign-in/);
  });

  it("is continued by the Workflow, which keeps the extraction and does not push again", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const mail = await stored();
    // Created once the head start is over, so nothing of it is left to race.
    await headStart(bindings().whole, mail);
    const before = await row("mail_extractions", mail.rawKey);
    await using instance = await introspectWorkflowInstance(
      env.MAIL_PROCESSING,
      processingInstanceId(mail.rawKey),
    );
    await env.MAIL_PROCESSING.create({
      id: processingInstanceId(mail.rawKey),
      params: { rawKey: mail.rawKey, pipelineVersion: "mime-v1", attempt: 0 },
    });
    expect(await instance.waitForStepResult({ name: "extract-mime-v1" })).toMatchObject({
      status: "complete",
      attachmentCount: 0,
    });
    expect(await instance.waitForStepResult({ name: "push-mail-v1-0" })).toEqual({
      status: "already_pushed",
    });
    await instance.waitForStatus("complete");
    // The same row, not one written again, and routing decided on it.
    expect(await row("mail_extractions", mail.rawKey)).toEqual(before);
    expect(await job(mail.rawKey)).toMatchObject({ state: "complete" });
    expect(await row("routing_dispatch_jobs", mail.rawKey)).toMatchObject({
      extraction_updated_at: before!["updated_at"],
    });
    expect(fetched).toHaveBeenCalledOnce();
  });

  it("parses the message once for the owner's offer and the extraction (#773)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const parse = vi.spyOn(PostalMime.prototype, "parse");
    const declining = owner(async () => "not_applicable");
    const mail = await stored(OWNER_SUBJECT);
    await headStart(bindings(declining).whole, mail);
    expect(declining.offers).toHaveLength(1);
    expect(await row("mail_extractions", mail.rawKey)).toMatchObject({ status: "complete" });
    expect(parse).toHaveBeenCalledOnce();
  });

  it("is not repeated by the Workflow: no second reading, no notice of a stage it did (#773)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const mail = await stored(OWNER_SUBJECT);
    // An offer writes the identity too, so every stage but routing is done.
    await headStart(bindings(owner(async () => "not_applicable")).whole, mail);
    const parse = vi.spyOn(PostalMime.prototype, "parse");
    const get = vi.spyOn(env.MAIL_ARCHIVE, "get");
    const notices = vi.spyOn(env.MAIL_LIVE, "getByName");
    // What follows the processing is not what this counts.
    const started = { created: [{ id: "synthetic" }], errors: [] } as unknown;
    vi.spyOn(env.MAIL_ENRICHMENT, "createBatch").mockResolvedValue(started as WorkflowInstance[]);
    await using instance = await introspectWorkflowInstance(
      env.MAIL_PROCESSING,
      processingInstanceId(mail.rawKey),
    );
    await env.MAIL_PROCESSING.create({
      id: processingInstanceId(mail.rawKey),
      params: { rawKey: mail.rawKey, pipelineVersion: "mime-v1", attempt: 0 },
    });
    for (const name of [
      "index-mime-v1",
      "extract-mime-v1",
      "extract-preview-v1",
      "sign-in-link-v1",
      "index-identity-v2",
    ])
      // oxlint-disable-next-line no-await-in-loop -- Steps of one Workflow.
      expect(await instance.waitForStepResult({ name }), name).toMatchObject({ changed: false });
    await instance.waitForStatus("complete");
    expect(parse).not.toHaveBeenCalled();
    expect(get.mock.calls.filter(([key]) => key.endsWith("/receipt.json"))).toEqual([]);
    // Routing alone.
    expect(notices).toHaveBeenCalledOnce();
  });

  it("tells the lists of a code when reading the sign-in link failed (#773)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const mail = await stored();
    const prepare = env.MAIL_CATALOG.prepare.bind(env.MAIL_CATALOG);
    vi.spyOn(env.MAIL_CATALOG, "prepare").mockImplementation((query) => {
      if (query.includes("mail_sign_in_links l")) throw new Error("Synthetic outage");
      return prepare(query);
    });
    // What an open list finds when it is told.
    const found: unknown[] = [];
    const changed = async () => {
      found.push((await row("mail_previews", mail.rawKey))?.["code_value"]);
      return 1;
    };
    const lists = { getByName: () => ({ changed }) } as unknown as Env["MAIL_LIVE"];
    await headStart(bindings({ MAIL_LIVE: lists }).whole, mail);
    expect(fetched).not.toHaveBeenCalled();
    expect(found.at(-1)).toBe("482913");
  });

  it("is finished by the Workflow when it stopped after the extraction (#773)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const mail = await stored();
    const failing = failPreview("Synthetic outage");
    await headStart(bindings().whole, mail);
    failing.mockRestore();
    expect(await row("mail_extractions", mail.rawKey)).toMatchObject({ status: "complete" });
    expect(await row("mail_previews", mail.rawKey)).toBeNull();
    await using instance = await introspectWorkflowInstance(
      env.MAIL_PROCESSING,
      processingInstanceId(mail.rawKey),
    );
    await env.MAIL_PROCESSING.create({
      id: processingInstanceId(mail.rawKey),
      params: { rawKey: mail.rawKey, pipelineVersion: "mime-v1", attempt: 0 },
    });
    expect(await instance.waitForStepResult({ name: "extract-mime-v1" })).toMatchObject({
      status: "complete",
      changed: false,
    });
    expect(await instance.waitForStepResult({ name: "extract-preview-v1" })).toEqual({
      status: "built",
      changed: true,
    });
    expect(await instance.waitForStepResult({ name: "push-mail-v1-0" })).toMatchObject({
      status: "pushed",
    });
    await instance.waitForStatus("complete");
    expect(await row("mail_previews", mail.rawKey)).toMatchObject({ code_value: "482913" });
  });

  it("does not push a mail its owner handled, or one whose owner has not answered", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const handled = owner(async () => "handled");
    const first = await stored(OWNER_SUBJECT);
    const send = vi.fn().mockResolvedValue({});
    const MAIL_TASKS = { send } as unknown as Env["MAIL_TASKS"];
    await headStart(bindings({ ...handled, MAIL_TASKS }).whole, first);
    expect(send).not.toHaveBeenCalled();
    expect(handled.offers).toHaveLength(1);
    expect(line(log)).toMatchObject({ status: "owner_handled" });
    log.mockClear();
    const failing = owner(async () => {
      throw new Error("private owner diagnostic");
    });
    const second = await stored(OWNER_SUBJECT);
    await headStart(bindings({ ...failing, MAIL_TASKS }).whole, second);
    // The code it was offered leaves D1 after 15 minutes, also when no Workflow ends.
    expect(send.mock.calls).toEqual([
      [
        { task: "look_at_message", rawKey: second.rawKey, since: expect.any(Number) },
        { delaySeconds: expect.closeTo(900, -2) },
      ],
    ]);
    expect(failing.offers).toHaveLength(1);
    // Left to the Workflow's rounds, which wait for the owner.
    expect(line(log)).toMatchObject({ status: "owner_pending" });
    expect(fetched).not.toHaveBeenCalled();
    expect(await pushed(second.rawKey)).toBeNull();
    // A copy of the message routed meanwhile finds these offers through the identity.
    for (const mail of [first, second])
      // oxlint-disable-next-line no-await-in-loop -- Two rows.
      expect(await row("mail_identity", mail.rawKey)).toMatchObject({ status: "complete" });
  });

  it("waits for an owner that is still answering, and pushes once it declined", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let answer = () => {};
    const declining = owner(
      () => new Promise((resolve) => (answer = () => resolve("not_applicable"))),
    );
    const mail = await stored(OWNER_SUBJECT);
    const running = headStart(bindings(declining).whole, mail);
    await vi.waitFor(async () =>
      expect(await row("mail_previews", mail.rawKey)).toMatchObject({ code_value: "482913" }),
    );
    await vi.waitFor(() => expect(declining.offers).toHaveLength(1));
    expect(fetched).not.toHaveBeenCalled();
    answer();
    await running;
    expect(fetched).toHaveBeenCalledOnce();
  });

  it("does not spend the push when a reading failed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const mail = await stored();
    failPreview("private object diagnostic");
    const { whole, createBatch } = bindings();
    await headStart(whole, mail);
    expect(line(error)).toMatchObject({ status: "deferred" });
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/private object/);
    expect(fetched).not.toHaveBeenCalled();
    expect(await pushed(mail.rawKey)).toBeNull();
    expect(createBatch).toHaveBeenCalledOnce();
    // The sender's verdict was read beside the mail, not first when the push needs it.
    // So was what routing may know of the code, which the preview could not store.
    expect(await row("routing_auth_domains", mail.rawKey)).toMatchObject({
      has_code: 1,
      has_sign_in_link: 0,
      sign_in_link_host: "",
    });
  });

  it("does not record a blocked extraction, and still requests the Workflow", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const mail = await stored("", "\r\nNot a header line\r\n\r\nBody\r\n");
    const { whole, createBatch } = bindings();
    await headStart(whole, mail);
    expect(line(log)).toMatchObject({ status: "not_extracted" });
    expect(await row("mail_extractions", mail.rawKey)).toBeNull();
    expect(await job(mail.rawKey)).toMatchObject({ state: "running" });
    expect(createBatch).toHaveBeenCalledOnce();
  });

  it("requests the Workflow only after its own catalog commit has ended", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const mail = await stored();
    const { whole, createBatch } = bindings();
    let catalogued: unknown;
    createBatch.mockImplementationOnce(async ({ instances }) => {
      catalogued = await row("archive_sources", mail.rawKey);
      return { created: instances, errors: [] };
    });
    await headStart(whole, mail);
    expect(catalogued).toMatchObject({ raw_state: "present", notify_events: 1 });
  });

  it("neither pushes nor offers a mail it could not catalogue, and requests the Workflow", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answering = owner(async () => "handled");
    const mail = await stored(OWNER_SUBJECT);
    // Every try of the catalog commit fails; the extraction reads the original otherwise.
    const head = vi.spyOn(env.MAIL_ARCHIVE, "head");
    for (let tries = 0; tries < 3; tries++)
      head.mockRejectedValueOnce(new Error("private object diagnostic"));
    const { whole, createBatch } = bindings(answering);
    await headStart(whole, mail);
    expect(line(error)).toMatchObject({ status: "not_catalogued" });
    expect(await row("archive_sources", mail.rawKey)).toBeNull();
    expect(answering.offers).toHaveLength(0);
    expect(fetched).not.toHaveBeenCalled();
    expect(createBatch).toHaveBeenCalledOnce();
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/private object/);
  });

  it("leaves a mail alone when another pass has ended its job", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answering = owner(async () => "handled");
    const mail = await stored(OWNER_SUBJECT);
    const { whole, createBatch } = bindings(answering);
    const now = Date.now();
    await env.MAIL_CATALOG.prepare(`INSERT INTO processing_jobs (raw_key,pipeline_version,
        instance_id,state,created_at,updated_at,next_check_at,completed_at)
        VALUES(?,'mime-v1',?,'complete',?,?,0,?)`)
      .bind(mail.rawKey, processingInstanceId(mail.rawKey), now, now, now)
      .run();
    await headStart(whole, mail);
    expect(line(error)).toMatchObject({ status: "not_started" });
    expect(await row("mail_extractions", mail.rawKey)).toBeNull();
    expect(answering.offers).toHaveLength(0);
    expect(createBatch).not.toHaveBeenCalled();
    expect(await job(mail.rawKey)).toMatchObject({ state: "complete" });
  });

  it("rejects a mail whose job it cannot record, and still requests its Workflow", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const mail = await stored();
    await using instance = await introspectWorkflowInstance(
      env.MAIL_PROCESSING,
      processingInstanceId(mail.rawKey),
    );
    const runners = env.RECEIPT_RUNNER as DurableObjectNamespace<ReceiptRunner>;
    await runInDurableObject(runners.getByName("receipt-1"), async (runner) => {
      const own = (runner as unknown as { env: Env }).env;
      // The job row is the first thing written.
      vi.spyOn(own.MAIL_CATALOG, "withSession").mockImplementationOnce(() => {
        throw new Error("private database diagnostic");
      });
      await expect(runner.accept(mail)).rejects.toThrow("Receipt not recorded");
    });
    await instance.waitForStatus("complete");
    expect(line(error)).toMatchObject({ status: "not_started" });
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/private database/);
  });

  it("answers once the job is recorded, before its work is done", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const mail = await stored();
    await using instance = await introspectWorkflowInstance(
      env.MAIL_PROCESSING,
      processingInstanceId(mail.rawKey),
    );
    const runners = env.RECEIPT_RUNNER as DurableObjectNamespace<ReceiptRunner>;
    const runner = runners.getByName("receipt-0");
    await runner.prepare(mail.ingestId, mail.bytes);
    await runner.accept(mail);
    expect(await job(mail.rawKey)).not.toBeNull();
    // No push could have been sent within the answer.
    expect(await pushed(mail.rawKey)).toBeNull();
    await vi.waitFor(async () =>
      expect(await row("mail_previews", mail.rawKey)).toMatchObject({ code_value: "482913" }),
    );
    await instance.waitForStatus("complete");
  });
});

describe("preparing for a mail that is still being stored (ADR 0029)", () => {
  /** Runs `work` with an object whose bindings count the reads of the rules. */
  const inObject = (
    name: string,
    work: (runner: ReceiptRunner, reads: () => number) => unknown,
    over: Partial<Env> = {},
  ) =>
    runInDurableObject(
      (env.RECEIPT_RUNNER as DurableObjectNamespace<ReceiptRunner>).getByName(name),
      async (runner) => {
        const holder = runner as unknown as { env: Env };
        const own = holder.env;
        let reads = 0;
        const { whole } = bindings(over);
        holder.env = {
          ...whole,
          MAIL_CATALOG: new Proxy(env.MAIL_CATALOG, {
            get(target, property) {
              const value = Reflect.get(target, property, target) as unknown;
              if (typeof value !== "function") return value;
              return (...args: unknown[]) => {
                if (new Error().stack?.includes("loadDispatchConfiguration")) reads++;
                return Reflect.apply(value, target, args) as unknown;
              };
            },
          }),
        };
        try {
          await work(runner, () => reads);
        } finally {
          holder.env = own;
        }
      },
    );

  it("only reads, and the accepted mail goes on from there", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const declining = owner(async () => "not_applicable");
    const mail = await stored(OWNER_SUBJECT);
    await inObject(
      "receipt-2",
      async (runner, reads) => {
        runner.prepare(mail.ingestId, mail.bytes);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const once = reads();
        expect(once).toBeGreaterThan(0);
        expect(await job(mail.rawKey)).toBeNull();
        expect(await row("archive_sources", mail.rawKey)).toBeNull();
        expect(declining.offers).toHaveLength(0);
        expect(fetched).not.toHaveBeenCalled();
        await runner.accept(mail);
        await vi.waitFor(async () =>
          expect(await pushed(mail.rawKey)).toMatchObject({ accepted: 1 }),
        );
        expect(declining.offers).toHaveLength(1);
        expect(reads()).toBe(once);
      },
      declining,
    );
  });

  it("reads the rules again when they could not be read ahead", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const answering = owner(async () => "handled");
    const mail = await stored(OWNER_SUBJECT);
    await inObject(
      "receipt-1",
      async (runner) => {
        const holder = runner as unknown as { env: Env };
        const working = holder.env;
        holder.env = { ...working, MAIL_CATALOG: {} as D1Database };
        runner.prepare(mail.ingestId, mail.bytes);
        await new Promise((resolve) => setTimeout(resolve, 20));
        holder.env = working;
        await runner.accept(mail);
        await vi.waitFor(() => expect(line(log)).toMatchObject({ status: "owner_handled" }));
        expect(answering.offers).toHaveLength(1);
      },
      answering,
    );
  });

  it("forgets a mail that is not handed over", async () => {
    const mail = await stored();
    await inObject("receipt-3", async (runner) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        runner.prepare(mail.ingestId, mail.bytes);
        const kept = (runner as unknown as { early: Map<string, unknown> }).early;
        expect(kept.size).toBe(1);
        await vi.advanceTimersByTimeAsync(RECEIPT_RUNNER_LIMITS.keepMs);
        expect(kept.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("hand-off from the email handler (ADR 0029)", () => {
  const incoming = (mail: StoredMail) =>
    ({
      from: "sender@example.invalid",
      to: "owner@example.invalid",
      raw: new Response(mail.bytes).body!,
      rawSize: mail.bytes.byteLength,
      headers: new Headers(),
      canBeForwarded: true,
      forward: vi.fn().mockResolvedValue({ messageId: "synthetic" }),
      setReject: vi.fn(),
      reply: vi.fn(),
    }) as unknown as ForwardableEmailMessage;
  const receive = async (whole: Env, mail: StoredMail) => {
    const ctx = createExecutionContext();
    await worker.email(incoming(mail), whole, ctx);
    await waitOnExecutionContext(ctx);
  };

  it("gives the object the stored original, and does nothing more itself", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const accept = vi.fn().mockResolvedValue(undefined);
    let held = 0;
    // The bytes go to the same object as soon as they are read, and nothing waits for it.
    const storedThen: boolean[] = [];
    const prepare = vi.fn().mockImplementation(async () => {
      storedThen.push((await env.MAIL_ARCHIVE.list({ prefix: "ingest/" })).objects.length > held);
      throw new Error("private object diagnostic");
    });
    const getByName = vi.fn().mockReturnValue({ prepare, accept });
    const { whole, createBatch } = bindings({
      RECEIPT_RUNNER: { getByName } as unknown as Env["RECEIPT_RUNNER"],
    });
    const { bytes, rawSha256 } = await stored();
    held = (await env.MAIL_ARCHIVE.list({ prefix: "ingest/" })).objects.length;
    await receive(whole, { bytes } as StoredMail);
    expect(getByName.mock.calls[0]).toEqual([
      expect.stringMatching(/^receipt-[0-3]$/),
      { locationHint: "apac-ne" },
    ]);
    expect(getByName.mock.calls[1]).toEqual(getByName.mock.calls[0]);
    expect(storedThen).toEqual([false]);
    const given = accept.mock.calls[0]![0] as StoredMail;
    expect(given).toMatchObject({ rawSha256, bytes });
    expect(prepare).toHaveBeenCalledExactlyOnceWith(given.ingestId, bytes);
    expect(await env.MAIL_ARCHIVE.head(given.rawKey)).not.toBeNull();
    expect(createBatch).not.toHaveBeenCalled();
  });

  it("stops waiting for an object that does not answer", async () => {
    const mail = await stored();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const silent = handOffReceipt(
        {
          RECEIPT_RUNNER: { getByName: () => ({ accept: () => new Promise(() => {}) }) },
        } as unknown as Env,
        mail,
      );
      const outcome = expect(silent).rejects.toThrow("Receipt deadline");
      await vi.advanceTimersByTimeAsync(RECEIPT_RUNNER_LIMITS.acceptMs);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });

  it("requests only the Workflow when the object is not known to have taken the mail", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answering = owner(async () => "handled");
    const { whole, createBatch } = bindings({
      ...answering,
      RECEIPT_RUNNER: {
        getByName: () => ({
          accept: async () => {
            throw new Error("private object diagnostic");
          },
        }),
      } as unknown as Env["RECEIPT_RUNNER"],
    });
    await receive(whole, await stored(OWNER_SUBJECT));
    expect(createBatch).toHaveBeenCalledOnce();
    expect(answering.offers).toHaveLength(0);
    expect(line(error)).toMatchObject({ status: "not_accepted" });
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/private object/);
  });
});
