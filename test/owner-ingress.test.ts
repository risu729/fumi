import { env } from "cloudflare:workers";
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { INGRESS_OWNER_LIMITS } from "../src/owner-ingress.ts";
import { DISPATCH_CONFIG_KEY } from "../src/routing-dispatch-config.ts";
import { canonicalOfferJson, dispatchDigest } from "../src/plugin-offer.ts";
import type { PluginOfferRequest, RoutingOfferService } from "../src/plugin-offer.ts";
import { routingOperationId } from "../src/routing-dispatch.ts";

const SUBJECT = "合成の確認コードのお知らせ";
type Request = PluginOfferRequest & {
  requestSha256: string;
  attempt: { generation: number; expiresAt: number };
};

function mime(subject = SUBJECT, body = "確認コード: 482913\r\n有効期限は1分です。") {
  return new TextEncoder().encode(
    [
      "From: Sender <sender@example.invalid>",
      "To: otp@example.invalid",
      "Message-ID: <synthetic-otp@example.invalid>",
      `Subject: =?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(subject)))}?=`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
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

async function configure() {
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
  };
  const json = JSON.stringify(manifest);
  await env.MAIL_ARCHIVE.put(
    DISPATCH_CONFIG_KEY,
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      generation: 1,
      enabled: true,
      routing: {
        configJson: JSON.stringify({
          schemaVersion: 1,
          adoptions: [
            {
              pluginId: "synthetic-owner",
              origin: "https://owner.example.com",
              version: "1.0.0",
              manifestSha256: await dispatchDigest(json),
              enabled: true,
              priority: 1,
              inputFields: ["subject"],
              offerInputFields: ["subject", "envelope", "text"],
              capabilities: ["offer"],
              handlerRef: "synthetic-owner",
              timeoutMs: 5000,
              onFailure: "hold",
            },
          ],
          rules: [],
          fallback: "unresolved",
        }),
        manifests: [{ json, authenticatedOrigin: "https://owner.example.com" }],
      },
      destination: null,
      owners: [
        {
          handlerRef: "synthetic-owner",
          adapter: { kind: "rpc", serviceRef: "default", timeoutMs: 5000 },
          offerFields: ["subject", "envelope", "text"],
        },
      ],
    }),
  );
}

function owner(answer: () => Promise<"handled" | "not_applicable">) {
  const requests: Request[] = [];
  const service: RoutingOfferService = {
    async offer(request) {
      requests.push(request);
      expect(
        await dispatchDigest(
          canonicalOfferJson(
            (({ requestSha256: _hash, attempt: _attempt, ...body }) => body)(request),
          ),
        ),
      ).toBe(request.requestSha256);
      return {
        schemaVersion: 1,
        operationId: request.operationId,
        requestSha256: request.requestSha256,
        result: await answer(),
      };
    },
    async receipt(request) {
      return { ...request, result: "not_found" };
    },
  };
  return { service, requests };
}

/** Runs the email event with an owner binding and a Workflow that is never started, so
 * only the offer at ingress can reach the owner. */
async function run(bytes: Uint8Array, service: RoutingOfferService) {
  const createBatch = vi.fn().mockResolvedValue({ created: [], errors: [] });
  const bindings = {
    ...env,
    ROUTING_DISPATCH_RPC: service as unknown as NonNullable<Env["ROUTING_DISPATCH_RPC"]>,
    MAIL_PROCESSING: { createBatch, get: vi.fn() } as unknown as Env["MAIL_PROCESSING"],
  };
  const incoming = message(bytes);
  const ctx = createExecutionContext();
  try {
    await worker.email(incoming, bindings, ctx);
  } finally {
    await waitOnExecutionContext(ctx);
  }
  return { incoming, createBatch };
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
    env.MAIL_CATALOG.prepare("DELETE FROM archive_sources"),
  ]);
  await configure();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("exclusive owner offer from the email handler (ADR 0012)", () => {
  it("catalogues a matching message, then requests the Workflow and offers it from the original bytes", async () => {
    const log = vi.spyOn(console, "log");
    const target = owner(async () => "handled");
    const { incoming, createBatch } = await run(mime(), target.service);
    expect(incoming.forward).toHaveBeenCalledOnce();
    expect(incoming.setReject).not.toHaveBeenCalled();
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
    expect(await storedSource()).toBeNull();
  });

  it("leaves unmatched and oversized mail to the Workflow without cataloguing it", async () => {
    const target = owner(async () => "handled");
    const unmatched = await run(mime("unrelated subject"), target.service);
    const padding = "x".repeat(INGRESS_OWNER_LIMITS.rawBytes);
    const oversized = await run(mime(SUBJECT, padding), target.service);
    expect(target.requests).toHaveLength(0);
    expect(unmatched.createBatch).toHaveBeenCalledOnce();
    expect(oversized.createBatch).toHaveBeenCalledOnce();
    expect(await storedSource()).toBeNull();
  });
});
