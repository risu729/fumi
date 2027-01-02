import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { archiveAuditRoutes, archiveRepairRoutes } from "../src/http/archive-repair-http.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { mounted } from "./mounted-routes.ts";

const repair = vi.hoisted(() => ({
  processing: vi.fn(),
  attachments: vi.fn(),
  content: vi.fn(),
  passwords: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("../src/processing/archive-recovery.ts", () => ({ startArchiveAudit: repair.audit }));
vi.mock("../src/processing/processing-jobs.ts", () => ({ repairProcessing: repair.processing }));
vi.mock("../src/extraction/attachment-conversion.ts", () => ({
  repairAttachmentConversions: repair.attachments,
}));
vi.mock("../src/extraction/attachment-passwords.ts", () => ({
  resolveAttachmentPasswords: repair.passwords,
}));
vi.mock("../src/search/content-search.ts", () => ({ repairContentSearch: repair.content }));

const handleArchiveRepair = mounted("/api/admin/archive/repair", archiveRepairRoutes);
const url = "https://mail.example.invalid/api/admin/archive/repair";
const operator: MailPrincipal = {
  id: "synthetic-operator",
  scopes: ["mail:import"],
  fromAddresses: [],
};
const post = () => new Request(url, { method: "POST" });
const stages = () => [repair.processing, repair.attachments, repair.content];
beforeEach(() => {
  vi.resetAllMocks();
  repair.processing.mockResolvedValue({ discovered: 2, checked: 1, deferred: 1 });
  repair.attachments.mockResolvedValue({ enabled: true, processed: 2 });
  repair.content.mockResolvedValue({ indexed: 3, deferred: 0 });
  repair.passwords.mockResolvedValue(["synthetic-password-candidate"]);
});
describe("bounded authenticated archive repair", () => {
  it("requires the separate import grant and accepts only the exact POST route without input", async () => {
    expect(
      (await handleArchiveRepair(post(), env, { ...operator, scopes: ["mail:read"] })).status,
    ).toBe(403);
    expect((await handleArchiveRepair(new Request(url), env, operator)).status).toBe(405);
    expect(
      (await handleArchiveRepair(new Request(`${url}/extra`, { method: "POST" }), env, operator))
        .status,
    ).toBe(404);
    expect(
      (
        await handleArchiveRepair(
          new Request(`${url}?limit=1000`, { method: "POST" }),
          env,
          operator,
        )
      ).status,
    ).toBe(400);
    expect(
      (await handleArchiveRepair(new Request(url, { method: "POST", body: "{}" }), env, operator))
        .status,
    ).toBe(400);
    for (const run of stages()) expect(run).not.toHaveBeenCalled();
  });
  it("accepts a network-style empty stream and reports only bounded stage counts", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const response = await handleArchiveRepair(
      new Request(url, { method: "POST", body: stream }),
      env,
      operator,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      status: "complete",
      stages: {
        processing: { status: "complete", counts: { discovered: 2, checked: 1, deferred: 1 } },
        attachments: { status: "complete", counts: { processed: 2 } },
        content_search: { status: "complete", counts: { indexed: 3, deferred: 0 } },
      },
    });
    for (const run of stages()) expect(run).toHaveBeenCalledTimes(1);
    expect(repair.processing).toHaveBeenCalledWith(
      env.MAIL_CATALOG,
      env.MAIL_PROCESSING,
      expect.any(Number),
      false,
      expect.any(Function),
    );
  });
  it("awaits each stage in order and supplies only the canonical authorized password resolver", async () => {
    const order: string[] = [];
    let finishProcessing:
      | ((value: { discovered: number; checked: number; deferred: number }) => void)
      | undefined;
    repair.processing.mockImplementation(
      () =>
        new Promise((resolve) => {
          order.push("processing");
          finishProcessing = resolve;
        }),
    );
    const hint = { rawKey: "synthetic/raw", attachmentSha256: "a".repeat(64), limit: 8 as const };
    repair.attachments.mockImplementation(async (context) => {
      order.push("attachments");
      expect(await context.resolveAttachmentPasswords(hint)).toEqual([
        "synthetic-password-candidate",
      ]);
      return { enabled: true, processed: 1, secret: "must-not-escape" };
    });
    repair.content.mockImplementation(async () => {
      order.push("content");
      return { indexed: 1, deferred: 0 };
    });
    const response = handleArchiveRepair(post(), env, operator);
    await vi.waitFor(() => expect(repair.processing).toHaveBeenCalledTimes(1));
    expect(repair.attachments).not.toHaveBeenCalled();
    finishProcessing!({ discovered: 1, checked: 1, deferred: 0 });
    const result = await response;
    expect(order).toEqual(["processing", "attachments", "content"]);
    expect(repair.passwords).toHaveBeenCalledWith(env, hint);
    expect(await result.text()).not.toMatch(/must-not-escape|synthetic-password-candidate/);
  });
  it("continues independent stages after failures and discards private exception text", async () => {
    repair.processing.mockRejectedValue(new Error("private-processing-key"));
    repair.content.mockRejectedValue(new Error("private-provider-detail"));
    const response = await handleArchiveRepair(post(), env, operator);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toMatch(/private-processing-key|private-provider-detail/);
    expect(JSON.parse(text)).toEqual({
      status: "partial",
      stages: {
        processing: {
          status: "failed",
          counts: {},
          error: { code: "archive_processing_repair_failed" },
        },
        attachments: { status: "complete", counts: { processed: 2 } },
        content_search: {
          status: "failed",
          counts: {},
          error: { code: "archive_content_search_repair_failed" },
        },
      },
    });
    for (const run of stages()) expect(run).toHaveBeenCalledTimes(1);
  });
  it("reports disabled optional backends while processing and local indexing still run", async () => {
    repair.attachments.mockResolvedValue({ enabled: false, processed: 0 });
    const result = (await (await handleArchiveRepair(post(), env, operator)).json()) as {
      status: string;
      stages: Record<string, { status: string; counts: unknown }>;
    };
    expect(result.status).toBe("complete");
    expect(result.stages["attachments"]).toEqual({ status: "disabled", counts: { processed: 0 } });
    expect(repair.processing).toHaveBeenCalledTimes(1);
    expect(repair.content).toHaveBeenCalledTimes(1);
  });
  it("rejects excessive empty chunks before starting any repair", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let chunk = 0; chunk < 9; chunk++) controller.enqueue(new Uint8Array());
        controller.close();
      },
    });
    expect(
      (await handleArchiveRepair(new Request(url, { method: "POST", body: stream }), env, operator))
        .status,
    ).toBe(400);
    for (const run of stages()) expect(run).not.toHaveBeenCalled();
  });
  it("rejects consumed or errored input without starting any repair", async () => {
    const consumed = new Request(url, { method: "POST", body: "" });
    await consumed.text();
    expect((await handleArchiveRepair(consumed, env, operator)).status).toBe(400);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("private-input-detail"));
      },
    });
    const response = await handleArchiveRepair(
      new Request(url, { method: "POST", body: stream }),
      env,
      operator,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("private-input-detail");
    for (const run of stages()) expect(run).not.toHaveBeenCalled();
  });
  it("bounds stalled empty input and never waits for a stalled cancellation", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      const stream = new ReadableStream<Uint8Array>({ cancel });
      const response = handleArchiveRepair(
        new Request(url, { method: "POST", body: stream }),
        env,
        operator,
      );
      await vi.advanceTimersByTimeAsync(1001);
      expect((await response).status).toBe(400);
      expect(cancel).toHaveBeenCalledTimes(1);
      for (const run of stages()) expect(run).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the full archive audit", () => {
  const audit = mounted("/api/admin/archive/audit", archiveAuditRoutes);
  const at = url.replace(/repair$/, "audit");
  const start = (query = "", init: RequestInit = {}) =>
    new Request(`${at}${query}`, { method: "POST", ...init });

  it("only queues its task, for an operator and without input", async () => {
    repair.audit.mockResolvedValue(true);
    expect((await audit(start(), env, { ...operator, scopes: ["mail:read"] })).status).toBe(403);
    expect((await audit(start("?prefix=sms/"), env, operator)).status).toBe(400);
    expect((await audit(start("", { body: "{}" }), env, operator)).status).toBe(400);
    expect(repair.audit).not.toHaveBeenCalled();
    const response = await audit(start(), env, operator);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "queued" });
    expect(repair.audit).toHaveBeenCalledOnce();
  });

  it("says so when the task was not queued", async () => {
    repair.audit.mockResolvedValueOnce(false);
    expect((await audit(start(), env, operator)).status).toBe(503);
    repair.audit.mockRejectedValueOnce(new Error("private-database-detail"));
    const response = await audit(start(), env, operator);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private-database-detail");
  });
});
