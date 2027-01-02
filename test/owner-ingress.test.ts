import { env } from "cloudflare:workers";
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { INGRESS_OWNER_LIMITS } from "../src/routing/owner-ingress.ts";
import type { PluginOfferRequest, RoutingOfferService } from "../src/routing/plugin-offer.ts";
import { routingOperationId } from "../src/routing/routing-dispatch-outbox.ts";
import { htmlToText } from "../src/extraction/html-text.ts";
import { withReceiptRunner } from "./receipt-runner-binding.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";

const SUBJECT = "合成の確認コードのお知らせ";

function mime(
  subject = SUBJECT,
  body = "確認コード: 482913\r\n有効期限は1分です。",
  contentType = "text/plain",
  charset = "utf-8",
) {
  return new TextEncoder().encode(
    [
      "From: Sender <sender@example.invalid>",
      "To: otp@example.invalid",
      "Message-ID: <synthetic-otp@example.invalid>",
      `Subject: =?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(subject)))}?=`,
      "MIME-Version: 1.0",
      `Content-Type: ${contentType}; charset=${charset}`,
      "Content-Transfer-Encoding: 8bit",
      "",
      body,
      "",
    ].join("\r\n"),
  );
}

function message(bytes: Uint8Array) {
  return {
    from: "smtp-sender@example.invalid",
    to: "otp@example.invalid",
    raw: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    rawSize: bytes.byteLength,
    headers: new Headers(),
    canBeForwarded: true,
    forward: vi
      .fn<ForwardableEmailMessage["forward"]>()
      .mockResolvedValue({ messageId: "synthetic-forward-id" }),
    setReject: vi.fn(),
    async reply(): Promise<EmailSendResult> {
      throw new Error("Reply must never be used by ingress");
    },
  } satisfies ForwardableEmailMessage;
}

/** Adopts the owner, and with `second` another one of the same priority. */
async function configure(fields: Record<string, unknown> = {}, second?: Record<string, unknown>) {
  const manifest = {
    schemaVersion: 1,
    pluginId: "synthetic-owner",
    version: "1.0.0",
    protocol: "fumi-offer-v1",
    mode: "exclusive",
    inputFields: ["subject"],
    offerInputFields: ["subject", "envelope", "text"],
    capabilities: ["offer"],
    match: `subject == ${JSON.stringify(SUBJECT)}`,
    ...fields,
  };
  const manifests = [
    manifest,
    ...(second ? [{ ...manifest, pluginId: "zz-owner", ...second }] : []),
  ];
  await storeRuleSet({
    revision: 1,
    generation: 1,
    enabled: true,
    routing: {
      configJson: JSON.stringify({
        schemaVersion: 1,
        adoptions: manifests.map(({ pluginId }, index) => ({
          pluginId,
          ref: ["owner", "second"][index],
          priority: 1,
          enabled: true,
        })),
        rules: [],
        fallback: "unresolved",
      }),
      manifests: manifests.map((one) => ({ json: JSON.stringify(one) })),
    },
  });
}

function owner(answer: () => Promise<"handled" | "not_applicable">) {
  const requests: PluginOfferRequest[] = [];
  const service: RoutingOfferService = {
    async offer(request) {
      requests.push(request);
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
  return { service, requests };
}

/** Runs the email event and the head start (ADR 0029) with an owner binding and a Workflow
 * that is never started, so only the offer at ingress can reach the owner. */
async function run(bytes: Uint8Array, service: RoutingOfferService, second = service) {
  const createBatch = vi.fn().mockResolvedValue({ created: [], errors: [] });
  // What open lists can show when each notice is sent (ADR 0026).
  const notices: { catalogued: boolean; answer: string | null }[] = [];
  const changed = async () => {
    const row = await env.MAIL_CATALOG.prepare(
      `SELECT (SELECT COUNT(*) FROM archive_sources) AS sources,
        (SELECT state FROM routing_dispatch_outbox) AS answer`,
    ).first<{ sources: number; answer: string | null }>();
    notices.push({ catalogued: row!.sources === 1, answer: row!.answer });
    return 1;
  };
  const bindings = {
    ...env,
    MAIL_LIVE: { getByName: () => ({ changed }) } as unknown as Env["MAIL_LIVE"],
    ROUTING_RPC_OWNERS: JSON.stringify([
      { ref: "owner", identity: "synthetic" },
      { ref: "second", identity: "synthetic" },
    ]),
    ROUTING_OWNER_RPC_0: service,
    ROUTING_OWNER_RPC_1: second,
    MAIL_PROCESSING: { createBatch, get: vi.fn() } as unknown as Env["MAIL_PROCESSING"],
  };
  const incoming = message(bytes);
  const ctx = createExecutionContext();
  try {
    await worker.email(incoming, withReceiptRunner(bindings, ctx), ctx);
  } finally {
    await waitOnExecutionContext(ctx);
  }
  return { incoming, createBatch, notices };
}

async function storedSource() {
  return env.MAIL_CATALOG.prepare(
    "SELECT raw_key,raw_sha256,received_at,notify_events FROM archive_sources",
  ).first<{ raw_key: string; raw_sha256: string; received_at: string; notify_events: number }>();
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await Promise.all(
    (await env.MAIL_ARCHIVE.list()).objects.map(({ key }) => env.MAIL_ARCHIVE.delete(key)),
  );
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_outbox"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_jobs"),
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_control"),
    env.MAIL_CATALOG.prepare("DELETE FROM processing_jobs"),
    env.MAIL_CATALOG.prepare("DELETE FROM mail_previews"),
    env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions"),
    env.MAIL_CATALOG.prepare("DELETE FROM archive_sources"),
  ]);
  await configure();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("exclusive owner offer at receipt (ADR 0012)", () => {
  it("catalogues a matching message, then requests the Workflow and offers it from the original bytes", async () => {
    const log = vi.spyOn(console, "log");
    const target = owner(async () => "handled");
    const { incoming, createBatch, notices } = await run(mime(), target.service);
    expect(incoming.forward).toHaveBeenCalledOnce();
    expect(incoming.setReject).not.toHaveBeenCalled();
    // Open lists hear of the mail once it is catalogued, extracted and read, and of the
    // owner's answer.
    expect(notices).toHaveLength(4);
    expect(notices.every(({ catalogued }) => catalogued)).toBe(true);
    expect(notices.at(-1)).toEqual({ catalogued: true, answer: "handled" });
    const stored = await storedSource();
    expect(stored).toMatchObject({ notify_events: 1 });
    expect(target.requests).toHaveLength(1);
    const request = target.requests[0]!;
    expect(request.operationId).toBe(
      await routingOperationId(stored!.raw_key, "owner:synthetic-owner"),
    );
    expect(request.source).toMatchObject({
      rawSha256: stored!.raw_sha256,
      receivedAt: stored!.received_at,
    });
    expect(request.input).toEqual({
      subject: SUBJECT,
      envelope: {
        from: "smtp-sender@example.invalid",
        to: "otp@example.invalid",
        receivedAt: stored!.received_at,
      },
      text: "確認コード: 482913\n有効期限は1分です。\n",
    });
    // The MIME Workflow is still requested for the same source.
    expect(createBatch).toHaveBeenCalledOnce();
    const entry = log.mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .find((line) => line["event"] === "owner_ingress");
    expect(entry).toMatchObject({ status: "offered", result: "handled", sends: 1 });
    expect(entry?.["firstOfferMs"]).toEqual(expect.any(Number));
    expect(entry?.["elapsedMs"]).toEqual(expect.any(Number));
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/482913|example\.invalid|確認/);
  });

  it("offers the text a reader of the HTML part sees when the mail has no text part", async () => {
    const target = owner(async () => "handled");
    const html =
      "<html><body><p>確認コード: <b>482913</b></p><p>有効期限は1分です。</p></body></html>";
    await run(mime(SUBJECT, html, "text/html"), target.service);
    expect(target.requests).toHaveLength(1);
    // The same text the Workflow builds from the stored HTML part.
    expect(target.requests[0]!.input["text"]).toBe(htmlToText(html));
    expect(target.requests[0]!.input["text"]).toBe("確認コード: 482913\n\n有効期限は1分です。");
  });

  it("offers ISO-2022-JP text with an escape that another escape follows as the extraction reads it", async () => {
    const target = owner(async () => "handled");
    // 確認 in JIS X 0208, with a switch to ASCII and straight back between the two kanji.
    const body = "\x1b$B3N\x1b(B\x1b$BG'\x1b(B: 482913";
    await run(mime(SUBJECT, body, "text/plain", "iso-2022-jp"), target.service);
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0]!.input["text"]).toBe("確認: 482913\n");
  });

  it("matches and offers what the bytes and the receipt say of the mail", async () => {
    await clearRoutingConfiguration();
    await configure({
      inputFields: ["hasCode", "recipient", "dmarc"],
      offerInputFields: ["hasCode", "recipient", "authDomain", "signIn"],
      match: 'hasCode && recipient == "otp@example.invalid" && dmarc != "fail"',
    });
    const target = owner(async () => "handled");
    await run(mime("unrelated subject", "お知らせです。"), target.service);
    expect(target.requests).toHaveLength(0);
    await run(mime(), target.service);
    expect(target.requests.map(({ input }) => input)).toEqual([
      {
        hasCode: true,
        recipient: "otp@example.invalid",
        authDomain: "",
        signIn: { codes: [{ value: "482913", display: "482913" }], links: [] },
      },
    ]);
  });

  it("leaves an answer to the Workflow when a match asks whether it answers sent mail (#815)", async () => {
    await clearRoutingConfiguration();
    await configure({
      inputFields: ["hasCode", "answersSentMail"],
      offerInputFields: ["answersSentMail"],
      match: "hasCode && !answersSentMail",
    });
    const target = owner(async () => "handled");
    const original = [
      "Received: from mail.example.com (192.0.2.1) by cloudflare-email.net (cloudflare) id x for <me@example.net>; Sat, 02 Jan 2027 00:00:00 +0000",
      "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com; dmarc=pass header.from=example.com; spf=pass smtp.mailfrom=b@example.com",
      "X-CF-SpamH-Score: 1",
      "From: a@example.com",
      "To: me@example.net",
      "Subject: Synthetic",
    ].join("\r\n");
    const body = "\r\n\r\nYour verification code is 482913.\r\n";
    const replied = `${original}\r\nIn-Reply-To: <sent@owner.invalid>${body}`;
    await run(new TextEncoder().encode(replied), target.service);
    expect(target.requests).toHaveLength(0);
    await run(new TextEncoder().encode(original + body), target.service);
    expect(target.requests.map(({ input }) => input)).toEqual([{ answersSentMail: false }]);
  });

  it("leaves HTML-only mail whose text is over the bound to the Workflow", async () => {
    const target = owner(async () => "handled");
    const html = `<p>${"あ".repeat(6000)}</p>`;
    const { createBatch } = await run(mime(SUBJECT, html, "text/html"), target.service);
    expect(target.requests).toHaveLength(0);
    expect(createBatch).toHaveBeenCalledOnce();
  });

  it("offers it at once to an owner that needs no text when another of its priority does (#809)", async () => {
    await configure({}, { offerInputFields: ["subject"] });
    const target = owner(async () => "handled"),
      second = owner(async () => "handled");
    await run(mime(SUBJECT, "a".repeat(17 * 1024)), target.service, second.service);
    expect(target.requests).toHaveLength(0);
    expect(second.requests.map(({ input }) => input)).toEqual([{ subject: SUBJECT }]);
  });

  it("never changes the email result when the owner fails", async () => {
    const target = owner(async () => {
      throw new Error("private owner diagnostic");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { incoming, createBatch } = await run(mime(), target.service);
    expect(incoming.forward).toHaveBeenCalledOnce();
    expect(incoming.setReject).not.toHaveBeenCalled();
    expect(target.requests).toHaveLength(1);
    expect(createBatch).toHaveBeenCalledOnce();
    expect(
      (await env.MAIL_CATALOG.prepare("SELECT state FROM routing_dispatch_outbox").first())?.[
        "state"
      ],
    ).toBe("uncertain");
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/private owner/);
  });

  it("does not decode input without a header line", async () => {
    const target = owner(async () => "handled");
    const body = new TextEncoder().encode(`\r\n${new TextDecoder().decode(mime())}`);
    const { createBatch } = await run(body, target.service);
    expect(target.requests).toHaveLength(0);
    expect(createBatch).toHaveBeenCalledOnce();
  });

  it("leaves unmatched and oversized mail to the Workflow", async () => {
    const target = owner(async () => "handled");
    const unmatched = await run(mime("unrelated subject"), target.service);
    // The head start catalogues every mail it takes…
    expect(await storedSource()).not.toBeNull();
    await env.MAIL_CATALOG.prepare("DELETE FROM archive_sources").run();
    const padding = "x".repeat(INGRESS_OWNER_LIMITS.rawBytes);
    const oversized = await run(mime(SUBJECT, padding), target.service);
    expect(target.requests).toHaveLength(0);
    expect(unmatched.createBatch).toHaveBeenCalledOnce();
    expect(oversized.createBatch).toHaveBeenCalledOnce();
    // …and it takes no original over the bound.
    expect(await storedSource()).toBeNull();
  });
});
