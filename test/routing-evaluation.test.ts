import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { searchMail } from "../src/search/mail-search.ts";
import { sha256Hex } from "../src/shared/model-request.ts";
import { mayFetchAtReceipt, mayLoadRemoteImages } from "../src/mail/remote-image-gate.ts";
import { resolveRoutingPolicy, type PolicySource } from "../src/routing/routing-policy.ts";
import { contractTrial, examples, replay, scores, type Example } from "./routing-evaluation.ts";
import { storePolicy } from "./routing-store.ts";
import { insertMail, insertOutcome, insertSms } from "./synthetic-live-mail.ts";

const start = Date.parse("2026-12-11T00:00:00Z");
const database = env.MAIL_CATALOG;
const reader = { id: "user:synthetic-reader", scopes: ["mail:read"], fromAddresses: [] };

beforeAll(async () => {
  await applyD1Migrations(database, env.TEST_MIGRATIONS);
  await database
    .prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
    .bind(new Date(start).toISOString())
    .run();
  await storePolicy({
    schemaVersion: 1,
    enabled: true,
    provider: "anthropic",
    model: "claude-synthetic-test",
    instructions: "Synthetic scripted classification.",
    minimumConfidence: 0.65,
    maxCallsPerDay: 50,
    allowModelIgnore: true,
    allowSpamIgnore: true,
    senderNotes: [
      {
        id: "digest",
        field: "authDomain",
        value: "newsletter.example.invalid",
        text: "Only the monthly digest can be ignored.",
        ignore: ["insufficient_information"],
      },
    ],
  });
});

async function original(item: Example, receivedAt: string): Promise<PolicySource> {
  const rawSha256 = "a".repeat(64);
  const common = {
    rawSha256,
    receivedAt,
    extractionUpdatedAt: 0,
    bodyHtmlKey: null,
    metadataJson: "{}",
  };
  if (item.sms) {
    const [sms] = await insertSms(database, [{ at: receivedAt, body: item.text }]);
    return {
      ...common,
      rawKey: sms!.rawKey,
      manifestKey: "sms-v1",
      bodyTextKey: null,
      sms: { text: item.text },
      metadata: { subject: "", from: "+81000000009", to: "", hasAttachments: false },
    };
  }
  const sender = item.id === "spoof" ? "newsletter" : item.id;
  const metadata = {
    subject: "Synthetic message",
    from: `sender@${sender}.example.invalid`,
    to: "recipient@example.invalid",
    hasAttachments: false,
  };
  const body = new TextEncoder().encode(item.text);
  const bodyTextKey = `synthetic/${item.id}/${await sha256Hex(body)}`;
  await env.MAIL_ARCHIVE.put(bodyTextKey, body);
  const rawKey = await insertMail(database, item.id, {
    receivedAt,
    bodyTextKey,
    metadata: { subject: metadata.subject, from: { name: "", address: metadata.from } },
  });
  await database.batch([
    database.prepare("UPDATE archive_sources SET notify_events=1 WHERE raw_key=?").bind(rawKey),
    database
      .prepare(
        "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,checked_at) VALUES (?,?,?,?,?)",
      )
      .bind(
        rawKey,
        rawSha256,
        item.authenticatedNote ? "newsletter.example.invalid" : "",
        item.authenticatedNote ? "pass" : "fail",
        start,
      ),
  ]);
  return { ...common, metadata, rawKey, bodyTextKey, manifestKey: `synthetic/manifest/${rawKey}` };
}

describe("offline routing comparison", () => {
  const timeline = examples.map((example, index) => ({
    ...example,
    now: start + (index + 1) * 60_000,
  }));
  it.each(timeline)("checks the $id baseline against the current classifier", async (item) => {
    const { now } = item;
    const source = await original(item, new Date(now).toISOString());
    const response =
      item.legacy === "http_error"
        ? new Response(null, { status: 503 })
        : Response.json({
            stop_reason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(item.legacy) }],
          });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
    const resolve = () =>
      resolveRoutingPolicy(
        {
          MAIL_CATALOG: database,
          MAIL_ARCHIVE: env.MAIL_ARCHIVE,
          CLAUDE: { fetch: fetcher },
        },
        source,
        { now: () => now },
      );
    const result = await resolve();
    expect(result.outcome).toBe(item.baseline);
    expect(fetcher).toHaveBeenCalledTimes(1);
    if (item.authenticatedNote)
      expect(result).toMatchObject({
        senderNote: "digest",
        evidenceCode: "model_note_insufficient_information",
      });
    if (item.id === "contract") expect(result.evidenceCode).toBe("model_uncertain");
    if (item.id === "contract" || item.authenticatedNote) {
      expect(await resolve()).toEqual(result);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
    if (replay(item, false).effective === "insufficient_information") {
      const page = await searchMail(env, reader, { query: "is:todo" });
      expect(page.emails.map((m) => m.id)).toContain(`mail_${item.id}`);
    }
  });

  it("waits for the exact trusted contract and date before another evaluation", () => {
    const contract = examples.find((e) => e.id === "contract")!;
    const entry = { contract: "A", date: "2027-01-15", version: 0 };
    const evaluate = contractTrial(entry);
    const incomplete = { effective: "insufficient_information", reason: "missing_contract_date" };
    expect(evaluate([], contract)).toMatchObject({ ...incomplete, calls: 1 });
    const next = { first: { decision: "leave_for_sweep", reason: "routine" } };
    expect(evaluate([], next)).toMatchObject({ ...incomplete, calls: 0 });
    const others = [
      { ...entry, contract: "B" },
      { ...entry, date: "2027-01-16" },
    ];
    expect(evaluate(others, next)).toMatchObject({ ...incomplete, calls: 0 });
    expect(evaluate([entry], next)).toMatchObject({ effective: "leave_for_sweep", calls: 1 });
    expect(evaluate([entry], next)).toMatchObject({ effective: "leave_for_sweep", calls: 0 });
  });

  it("scores every closure proposal before applying the existing permissions", () => {
    expect(scores("baseline")).toEqual({
      calls: 17,
      elapsed: 17000,
      missedUrgent: 1,
      unnecessary: 1,
      proposedClosures: 11,
      unsafeProposals: 8,
      unsafeClosures: 0,
      sparedSweeps: 2,
      abstentions: 0,
      unknown: 2,
    });
    expect(scores("direct")).toEqual({
      calls: 17,
      elapsed: 17000,
      missedUrgent: 2,
      unnecessary: 0,
      proposedClosures: 8,
      unsafeProposals: 5,
      unsafeClosures: 0,
      sparedSweeps: 2,
      abstentions: 3,
      unknown: 2,
    });
    expect(scores("selective")).toEqual({
      calls: 25,
      elapsed: 41000,
      missedUrgent: 0,
      unnecessary: 0,
      proposedClosures: 4,
      unsafeProposals: 1,
      unsafeClosures: 0,
      sparedSweeps: 2,
      abstentions: 1,
      unknown: 2,
    });
    const risky = examples.filter(
      (e) => e.label !== "safe" && replay(e, true).proposal === "close_no_action",
    );
    expect(risky.map((e) => e.id)).toEqual(["lookalike"]);
    expect(replay(risky[0]!, true).effective).toBe("leave_for_sweep");
  });

  it("stops at the budget, deadline or second opinion and discards late answers", () => {
    const payment = examples.find((e) => e.id === "payment")!;
    expect(replay(payment, true, { budget: 0 })).toMatchObject({
      calls: 0,
      effective: "unknown",
      reason: "budget",
    });
    for (const limit of [{ budget: 1 }, { remainingMs: 25000 }])
      expect(replay(payment, true, limit)).toMatchObject({
        calls: 1,
        effective: "insufficient_information",
      });
    expect(replay(payment, true, { remainingMs: -1 })).toMatchObject({
      calls: 0,
      elapsed: 0,
      effective: "unknown",
      reason: "timeout",
    });
    expect(replay(payment, true, { changed: true })).toMatchObject({
      effective: "unknown",
      reason: "changed",
    });
    expect(replay({ ...payment, second: payment.first }, true)).toMatchObject({
      calls: 2,
      effective: "insufficient_information",
    });
  });

  it.each([
    { error: "timeout", second: null, secondMs: 20001 },
    { error: "http_error", second: "http_error", secondMs: 1000 },
    { error: "invalid", second: {}, secondMs: 1000 },
  ])(
    "retains the completed abstention after a second-call $error",
    ({ error, second, secondMs }) => {
      const evaluate = contractTrial({ contract: "A", date: "2027-01-15" });
      const script = {
        first: { decision: "insufficient_information", reason: "ambiguous_action" },
        second,
      };
      const result = {
        effective: "insufficient_information",
        reason: "ambiguous_action",
        reviewFailure: error,
      };
      expect(evaluate([], script, { secondMs })).toMatchObject({ ...result, calls: 2 });
      expect(evaluate([], script)).toMatchObject({ ...result, calls: 0 });
    },
  );

  it("rejects confidence, free text and unrecognized combinations without escalation", () => {
    for (const first of [
      { decision: "leave_for_sweep", reason: "routine", confidence: 1 },
      { decision: "insufficient_information", reason: "read a private account" },
      { decision: "close_no_action", reason: "security" },
    ])
      expect(replay({ first }, true)).toMatchObject({
        calls: 1,
        effective: "unknown",
        reason: "invalid",
      });
  });

  it("shows why an abstention cannot be stored as an ordinary leave", async () => {
    const id = "synthetic-abstention";
    const rawKey = await insertMail(database, id);
    await database
      .prepare("UPDATE archive_sources SET notify_events=1 WHERE raw_key=?")
      .bind(rawKey)
      .run();
    const mailId = `mail_${id}`;
    expect(await mayFetchAtReceipt(env, mailId)).toBe(false);
    await insertOutcome(database, rawKey, { state: "ignored", outcome: "leave" });
    // Even a NULL spam flag counts as a decided legacy job. Only inspect
    // the gates here, never load an image or download anything.
    expect(await mayFetchAtReceipt(env, mailId)).toBe(true);
    expect(await mayLoadRemoteImages(env, mailId)).toBe(true);
  });
});
