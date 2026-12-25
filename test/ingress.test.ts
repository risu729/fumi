import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { CAPTURE_TIMEOUT_MS, MAX_RAW_BYTES, ARCHIVE_WRITE_TIMEOUT_MS } from "../src/limits.ts";
import { parseReceipt } from "../src/receipt-schema.ts";
import type { Receipt } from "../src/index.ts";
import { withReceiptRunner } from "./receipt-runner-binding.ts";

const mime = new TextEncoder().encode(
  [
    "From: Sender <sender@example.invalid>",
    "To: public@example.invalid",
    "Message-ID: <duplicate@example.invalid>",
    "Subject: Synthetic attachment",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="synthetic"',
    "",
    "--synthetic",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Synthetic body \u65e5\u672c\u8a9e",
    "--synthetic",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="fixture.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    "AAECA//+/Q==",
    "--synthetic--",
    "",
  ].join("\r\n"),
);

function message(bytes = mime, rawSize = bytes.byteLength, chunkSize = 37) {
  let offset = 0;
  const forward = vi
    .fn<ForwardableEmailMessage["forward"]>()
    .mockResolvedValue({ messageId: "synthetic-forward-id" });
  const raw = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset = Math.min(offset + chunkSize, bytes.byteLength);
    },
  });
  return {
    from: "envelope-sender@example.invalid",
    to: "private-bcc@example.invalid",
    raw,
    rawSize,
    headers: new Headers({ "X-Fumi-Ingest-ID": "untrusted-marker" }),
    canBeForwarded: true,
    forward,
    setReject: vi.fn(),
    async reply(_message: EmailMessage | EmailReplyMessageBuilder): Promise<EmailSendResult> {
      throw new Error("Reply must never be used by ingress");
    },
  } satisfies ForwardableEmailMessage;
}

async function run(incoming: ForwardableEmailMessage, bindings = env) {
  const ctx = createExecutionContext();
  try {
    await worker.email(incoming, withReceiptRunner(bindings, ctx), ctx);
  } finally {
    await waitOnExecutionContext(ctx);
  }
}

/** The `ingest` log line; background lines (an owner offer, processing) may come first. */
function ingestLine(log: { mock: { calls: unknown[][] } }): Record<string, string> {
  const line = log.mock.calls
    .map((call) => JSON.parse(String(call[0])) as Record<string, string>)
    .find((entry) => entry["event"] === "ingest");
  if (!line) throw new Error("Missing ingest log line");
  return line;
}

/** Only the original's write fails, so the receipt keeps the forward's outcome. */
function failRawWrite() {
  const put = env.MAIL_ARCHIVE.put.bind(env.MAIL_ARCHIVE);
  vi.spyOn(env.MAIL_ARCHIVE, "put").mockImplementation((key, value, options) =>
    key.endsWith("/raw.eml")
      ? Promise.reject(new Error("private raw diagnostic"))
      : put(key, value, options),
  );
}

async function objects() {
  return (await env.MAIL_ARCHIVE.list()).objects;
}

async function receipts(): Promise<Receipt[]> {
  const stored = (await objects()).filter((object) => object.key.endsWith("/receipt.json"));
  return Promise.all(
    stored.map(async ({ key }) => {
      const receipt = await env.MAIL_ARCHIVE.get(key);
      if (!receipt) throw new Error("Missing synthetic receipt");
      return receipt.json<Receipt>();
    }),
  );
}

beforeEach(async () => {
  await Promise.all((await objects()).map(({ key }) => env.MAIL_ARCHIVE.delete(key)));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("archive and forward ingress in workerd", () => {
  it("archives without a forwarding destination only in explicit archive-only mode", async () => {
    const incoming = message();
    const bindings: Env = { ...env, INGRESS_MODE: "archive-only" };
    delete bindings.FORWARD_TO;
    await run(incoming, bindings);
    expect(incoming.forward).not.toHaveBeenCalled();
    expect(incoming.setReject).not.toHaveBeenCalled();
    const receipt = (await receipts())[0]!;
    expect(receipt).toMatchObject({
      schemaVersion: 2,
      archive: { status: "stored" },
      forward: { status: "skipped", reason: "archive_only" },
    });
    expect(parseReceipt(receipt)).toEqual(receipt);
    if (receipt.archive.status !== "stored") throw new Error("Missing synthetic raw");
    const raw = await env.MAIL_ARCHIVE.get(receipt.archive.key);
    expect(raw?.customMetadata).toMatchObject({
      ingressMode: "archive-only",
      eventNotifications: "0",
    });
    expect(new Uint8Array(await raw!.arrayBuffer())).toEqual(mime);
  });

  it("rejects missing original bytes even when all R2 writes fail and keeps diagnostics private", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(env.MAIL_ARCHIVE, "put").mockRejectedValue(new Error("private storage diagnostic"));
    const incoming = message();
    await run(incoming, { ...env, INGRESS_MODE: "archive-only" });
    expect(incoming.setReject).toHaveBeenCalledExactlyOnceWith("Message could not be stored");
    expect(incoming.forward).not.toHaveBeenCalled();
    expect(ingestLine(log)).toMatchObject({
      archive: "failed",
      forward: "skipped",
      receipt: "failed",
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private storage|example.invalid|gmail.com/);
  });

  it("keeps a stored original accepted when its receipt write fails", async () => {
    const put = env.MAIL_ARCHIVE.put.bind(env.MAIL_ARCHIVE);
    vi.spyOn(env.MAIL_ARCHIVE, "put").mockImplementation((key, value, options) =>
      key.endsWith("/receipt.json")
        ? Promise.reject(new Error("synthetic outage"))
        : put(key, value, options),
    );
    const incoming = message();
    await run(incoming, { ...env, INGRESS_MODE: "archive-only" });
    expect(incoming.setReject).not.toHaveBeenCalled();
    expect(incoming.forward).not.toHaveBeenCalled();
    expect((await objects()).map((object) => object.key)).toHaveLength(1);
  });

  it.each(["raw.eml", "receipt.json"])(
    "bounds a stalled %s write without claiming it did not commit",
    async (suffix) => {
      vi.useFakeTimers();
      const started = Promise.withResolvers<void>();
      const put = env.MAIL_ARCHIVE.put.bind(env.MAIL_ARCHIVE);
      vi.spyOn(env.MAIL_ARCHIVE, "put").mockImplementation((key, value, options) => {
        if (!key.endsWith(suffix)) return put(key, value, options);
        started.resolve();
        return new Promise(() => undefined);
      });
      const incoming = message();
      const completed = run(incoming, { ...env, INGRESS_MODE: "archive-only" });
      // The receipt follows a real R2 write. Advancing the clock cannot complete that I/O.
      await started.promise;
      await vi.advanceTimersByTimeAsync(ARCHIVE_WRITE_TIMEOUT_MS + 1);
      await completed;
      expect(incoming.setReject).toHaveBeenCalledTimes(suffix === "raw.eml" ? 1 : 0);
      expect(incoming.forward).not.toHaveBeenCalled();
    },
  );

  it.each([Number.NaN, -1, MAX_RAW_BYTES + 1, mime.byteLength - 1, mime.byteLength + 1])(
    "rejects an unarchivable size %s without forwarding",
    async (size) => {
      const incoming = message(mime, size);
      await run(incoming, { ...env, INGRESS_MODE: "archive-only" });
      expect(incoming.setReject).toHaveBeenCalledWith("Message could not be stored");
      expect(incoming.forward).not.toHaveBeenCalled();
      expect((await receipts())[0]?.archive.status).toBe("failed");
    },
  );

  it("ignores mail-controlled ingress mode headers", async () => {
    const incoming = message();
    incoming.headers.set("FUMI_INGRESS_MODE", "archive-only");
    await run(incoming);
    expect(incoming.forward).toHaveBeenCalledOnce();
    expect((await receipts())[0]?.schemaVersion).toBe(5);
  });

  it("rejects invalid runtime mode instead of silently accepting or forwarding", async () => {
    const incoming = message();
    // @ts-expect-error Exercise a malformed deployed binding rather than trusted build output.
    await run(incoming, { ...env, INGRESS_MODE: "disabled" });
    expect(incoming.setReject).toHaveBeenCalledWith("Mail receiver configuration is invalid");
    expect(incoming.forward).not.toHaveBeenCalled();
    expect(await objects()).toEqual([]);
  });
  it("keeps catalog failures out of delivery and redacts scheduled failure diagnostics", async () => {
    const database = vi.spyOn(env.MAIL_CATALOG, "withSession").mockImplementation(() => {
      throw new Error("private database diagnostic with recipient and key");
    });
    const incoming = message();
    await run(incoming);
    expect(incoming.forward).toHaveBeenCalledOnce();
    // The job, the configuration read (ADR 0020), three tries of the catalog index, and the
    // requests of the Workflow by the head start and by the email handler all fail.
    expect(database).toHaveBeenCalledTimes(7);

    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(worker.scheduled(createScheduledController(), env)).rejects.toThrow(
      "Archive reconciliation did not complete",
    );
    expect(error).toHaveBeenCalledTimes(20);
    expect(error).toHaveBeenNthCalledWith(
      1,
      JSON.stringify({ event: "archive_reconcile", status: "failed" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      2,
      JSON.stringify({ event: "processing_repair", status: "failed" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      3,
      JSON.stringify({ event: "mail_identity", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      4,
      JSON.stringify({ event: "mail_preview_repair", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      5,
      JSON.stringify({ event: "mail_sign_in_links", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      6,
      JSON.stringify({ event: "mail_reply_links", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      7,
      JSON.stringify({ event: "mail_correspondents", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      8,
      JSON.stringify({ event: "content_search_repair", status: "deferred" }),
    );
    // The configuration is read from the catalog too (ADR 0020), so the manifest pass
    // finds it unreadable.
    expect(error).toHaveBeenNthCalledWith(
      9,
      JSON.stringify({ event: "owner_manifest_repin", status: "invalid_config", owners: [] }),
    );
    expect(error).toHaveBeenNthCalledWith(
      10,
      JSON.stringify({ event: "outbound_reconcile", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      11,
      JSON.stringify({ event: "sent_search_projection", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      12,
      JSON.stringify({ event: "sent_reply_projection", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      13,
      JSON.stringify({ event: "scheduled_sends", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      14,
      JSON.stringify({ event: "send_failure_push", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      15,
      JSON.stringify({ event: "attachment_upload_cleanup", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      16,
      JSON.stringify({ event: "sent_body_search", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      17,
      JSON.stringify({ event: "event_delivery", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      18,
      JSON.stringify({ event: "mail_observers", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      19,
      JSON.stringify({ event: "mail_bimi", status: "deferred" }),
    );
    expect(error).toHaveBeenNthCalledWith(
      20,
      JSON.stringify({ event: "mail_smime", status: "deferred" }),
    );
  });

  it("preserves exact multipart bytes, checksum, private envelope and forwarding provenance", async () => {
    const incoming = message();
    await run(incoming);
    const receipt = (await receipts())[0];
    expect(receipt?.envelope).toEqual({ from: incoming.from, to: incoming.to });
    expect(receipt).toMatchObject({
      schemaVersion: 5,
      forward: { status: "skipped", reason: "not_awaited" },
    });
    if (receipt?.archive.status !== "stored") throw new Error("Expected stored fixture");
    const raw = await env.MAIL_ARCHIVE.get(receipt.archive.key);
    expect(new Uint8Array(await raw!.arrayBuffer())).toEqual(mime);
    const digest = await crypto.subtle.digest("SHA-256", mime);
    expect(raw!.checksums.sha256).toEqual(digest);
    expect(raw!.customMetadata).toMatchObject({
      envelopeFrom: incoming.from,
      envelopeTo: incoming.to,
      ingestId: receipt.ingestId,
      sha256: receipt.archive.sha256,
    });
    expect(raw!.customMetadata).not.toHaveProperty("ingressMode");
    expect(incoming.forward).toHaveBeenCalledExactlyOnceWith(env.FORWARD_TO, expect.any(Headers));
    expect(incoming.forward.mock.calls[0]?.[1]?.get("X-Fumi-Ingest-ID")).toBe(receipt.ingestId);
  });

  it("keeps repeated identical deliveries as separate evidence and forwards each", async () => {
    const first = message();
    const second = message();
    await run(first);
    await run(second);
    const stored = await receipts();
    expect(stored).toHaveLength(2);
    expect(stored[0]?.ingestId).not.toBe(stored[1]?.ingestId);
    expect(await objects()).toHaveLength(4);
    expect(first.forward).toHaveBeenCalledOnce();
    expect(second.forward).toHaveBeenCalledOnce();
  });

  it("forwards despite raw R2 failure and persists an independent failure receipt", async () => {
    vi.spyOn(env.MAIL_ARCHIVE, "put").mockRejectedValueOnce(new Error("private raw diagnostic"));
    const incoming = message();
    await run(incoming);
    expect(incoming.forward).toHaveBeenCalledOnce();
    expect((await receipts())[0]?.archive).toEqual({ status: "failed", code: "raw_write_failed" });
  });

  it("forwards despite receipt R2 failure and preserves envelope metadata on the raw object", async () => {
    const original = env.MAIL_ARCHIVE.put.bind(env.MAIL_ARCHIVE);
    vi.spyOn(env.MAIL_ARCHIVE, "put").mockImplementation((key, value, options) => {
      if (key.endsWith("/receipt.json"))
        return Promise.reject(new Error("private receipt diagnostic"));
      return original(key, value, options);
    });
    const incoming = message();
    await run(incoming);
    const stored = await objects();
    expect(stored).toHaveLength(1);
    const raw = await env.MAIL_ARCHIVE.head(stored[0]!.key);
    expect(raw?.customMetadata?.["envelopeTo"]).toBe(incoming.to);
    expect(incoming.forward).toHaveBeenCalledOnce();
  });

  it.each(["raw.eml", "receipt.json"])(
    "keeps awaiting a slow %s write past the standalone deadline in forwarding mode",
    async (suffix) => {
      vi.useFakeTimers();
      const started = Promise.withResolvers<void>();
      const put = env.MAIL_ARCHIVE.put.bind(env.MAIL_ARCHIVE);
      vi.spyOn(env.MAIL_ARCHIVE, "put").mockImplementation(async (key, value, options) => {
        if (key.endsWith(suffix)) {
          started.resolve();
          await new Promise((resolve) => setTimeout(resolve, ARCHIVE_WRITE_TIMEOUT_MS * 2));
        }
        return put(key, value, options);
      });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const incoming = message();
      const completed = run(incoming);
      await started.promise;
      await vi.advanceTimersByTimeAsync(ARCHIVE_WRITE_TIMEOUT_MS * 2 + 1);
      await completed;
      // The ingest outcome must not report an abandoned archive write.
      expect(errors.mock.calls.flat().filter((line) => String(line).includes('"ingest"'))).toEqual(
        [],
      );
      const stored = await receipts();
      expect(stored).toHaveLength(1);
      expect(stored[0]?.archive.status).toBe("stored");
      expect(incoming.setReject).not.toHaveBeenCalled();
      expect(incoming.forward).toHaveBeenCalledOnce();
    },
  );

  it("accepts a stored message whose forward failed and logs the failed outcome", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const incoming = message();
    incoming.forward.mockRejectedValue(new Error("private SMTP diagnostic"));
    // Gmail forwarding is optional: a stored original never asks the sender to retry.
    await run(incoming);
    expect(incoming.setReject).not.toHaveBeenCalled();
    const receipt = (await receipts())[0];
    expect(receipt?.archive.status).toBe("stored");
    // The receipt did not wait for the forward (owner, 2026-12-11): the log keeps it.
    expect(receipt?.schemaVersion).toBe(5);
    expect(ingestLine(log)).toEqual({
      event: "ingest",
      ingestId: receipt?.ingestId,
      archive: "stored",
      forward: "failed",
      receiptForward: "not_awaited",
      forwardCode: "forward_failed",
      receipt: "stored",
    });
  });

  it("logs a classified rejection of a stored original without provider text", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const incoming = message();
    incoming.forward.mockRejectedValue(
      new Error("550 5.7.1 private-recipient@example.invalid rejected"),
    );
    await run(incoming);
    const receipt = (await receipts())[0]!;
    expect(receipt.schemaVersion).toBe(5);
    expect(ingestLine(log)).toEqual({
      event: "ingest",
      ingestId: receipt.ingestId,
      archive: "stored",
      forward: "failed",
      receiptForward: "not_awaited",
      forwardCode: "rejected_permanent",
      smtpStatus: "5.7.1",
      receipt: "stored",
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-recipient");
  });

  it("writes the receipt and starts processing before the forward settles", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const incoming = message();
    let settle = () => {};
    incoming.forward.mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = () => resolve({ messageId: "synthetic-forward-id" });
        }),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const catalog = vi.spyOn(env.MAIL_CATALOG, "withSession");
    const ctx = createExecutionContext();
    const handled = worker.email(incoming, withReceiptRunner(env, ctx), ctx);
    // The receipt is written and processing requested while Gmail has not answered.
    await vi.waitFor(async () => expect(await receipts()).toHaveLength(1));
    const [receipt] = await receipts();
    expect(receipt).toMatchObject({
      schemaVersion: 5,
      archive: { status: "stored" },
      forward: { status: "skipped", reason: "not_awaited" },
    });
    // Processing (src/receipt-runner.ts) reaches the catalog while the forward is still pending.
    await vi.waitFor(() => expect(catalog).toHaveBeenCalled());
    expect(log.mock.calls.flat().some((line) => String(line).includes('"ingest"'))).toBe(false);
    // The email event itself still waits for the forward and then logs its outcome.
    settle();
    await handled;
    await waitOnExecutionContext(ctx);
    expect(
      log.mock.calls.flat().map((line) => JSON.parse(String(line)) as Record<string, string>),
    ).toContainEqual({
      event: "ingest",
      ingestId: receipt?.ingestId,
      archive: "stored",
      forward: "forwarded",
      receiptForward: "not_awaited",
      receipt: "stored",
    });
  });

  it.each([
    ["a forwarded message", null, { status: "forwarded" }],
    ["a missing destination", "no-target", { status: "failed", code: "invalid_target" }],
    [
      "an unclassified error",
      new Error("private SMTP diagnostic"),
      { status: "failed", code: "forward_failed" },
    ],
    [
      "a success-class status in an error",
      new Error("runtime 2.1.3 failed"),
      { status: "failed", code: "forward_failed" },
    ],
  ] as const)(
    "writes the v1 receipt bytes v1-only readers accept for %s",
    async (_, error, forward) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const incoming = message();
      const bindings: Env = { ...env };
      if (error === "no-target") delete bindings.FORWARD_TO;
      else {
        // A forward outcome stays in the receipt only when the original was not stored
        // (a stored one gets v5) or the destination is invalid.
        failRawWrite();
        if (error) incoming.forward.mockRejectedValue(error);
      }
      const handled = run(incoming, bindings);
      if (error && error !== "no-target")
        await expect(handled).rejects.toThrow("Forwarding did not complete");
      else await handled;
      const [stored] = (await objects()).filter((object) => object.key.endsWith("/receipt.json"));
      const text = await (await env.MAIL_ARCHIVE.get(stored!.key))!.text();
      const receipt = JSON.parse(text) as Receipt;
      // The key order and fields are those of the receipt written before forward reasons existed.
      expect(text).toBe(
        JSON.stringify({
          ingestId: receipt.ingestId,
          receivedAt: receipt.receivedAt,
          envelope: { from: incoming.from, to: incoming.to },
          reportedRawSize: mime.byteLength,
          archive:
            receipt.archive.status === "stored"
              ? {
                  status: "stored",
                  key: receipt.archive.key,
                  size: mime.byteLength,
                  sha256: receipt.archive.sha256,
                }
              : { status: "failed", code: "raw_write_failed" },
          schemaVersion: 1,
          forward,
        }),
      );
      expect(receipt.archive.status).toBe(error === "no-target" ? "stored" : "failed");
    },
  );

  it("records a bounded rejection reason without provider text in the receipt or log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    failRawWrite();
    const incoming = message();
    incoming.forward.mockRejectedValue(
      new Error(
        "550 5.7.1 private-recipient@example.invalid rejected <private-id@example.invalid>",
      ),
    );
    await expect(run(incoming)).rejects.toThrow("Forwarding did not complete");
    const receipt = (await receipts())[0]!;
    expect(receipt).toMatchObject({
      schemaVersion: 3,
      archive: { status: "failed" },
      forward: { status: "failed", code: "rejected_permanent", smtpStatus: "5.7.1" },
    });
    expect(parseReceipt(receipt)).toEqual(receipt);
    for (const secret of ["private-recipient", "private-id", "rejected <"])
      expect(JSON.stringify(receipt)).not.toContain(secret);
    const entry: Record<string, string> = ingestLine(log);
    expect(entry).toEqual({
      event: "ingest",
      ingestId: receipt.ingestId,
      archive: "failed",
      forward: "failed",
      forwardCode: "rejected_permanent",
      smtpStatus: "5.7.1",
      receipt: "stored",
    });
  });

  it.each([
    ["421 4.7.0 Try again later", 3, { code: "rejected_temporary", smtpStatus: "4.7.0" }],
    ["Forward request timed out", 3, { code: "timeout" }],
    ["private SMTP diagnostic", 1, { code: "forward_failed" }],
    // A reply code or an enhanced status alone keeps the v1 receipt.
    ["404 Not Found", 1, { code: "forward_failed" }],
    ["runtime 4.1.3 failed", 1, { code: "forward_failed" }],
    ["550 4.1.1 mismatched", 1, { code: "forward_failed" }],
    ["rejected timeout@example.com", 1, { code: "forward_failed" }],
  ] as const)("records %s with receipt v%i", async (text, schemaVersion, reason) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // An unstored original keeps the forward outcome in its receipt.
    failRawWrite();
    const incoming = message();
    incoming.forward.mockRejectedValue(new Error(text));
    await expect(run(incoming)).rejects.toThrow("Forwarding did not complete");
    const receipt = (await receipts())[0]!;
    expect(receipt.schemaVersion).toBe(schemaVersion);
    expect(receipt.forward).toEqual({ status: "failed", ...reason });
    expect(parseReceipt(receipt)).toEqual(receipt);
    const entry: Record<string, string> = ingestLine(log);
    expect(entry).toMatchObject({ forward: "failed", forwardCode: reason.code });
    expect("smtpStatus" in entry).toBe("smtpStatus" in reason);
    expect(JSON.stringify(ingestLine(log))).not.toContain(text);
  });

  it("surfaces combined failures without payload or exception data in logs", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(env.MAIL_ARCHIVE, "put").mockRejectedValue(new Error("private R2 diagnostic"));
    const incoming = message();
    incoming.forward.mockRejectedValue(new Error("private SMTP diagnostic"));
    await expect(run(incoming)).rejects.toThrow("Forwarding did not complete");
    const entry: Record<string, string> = ingestLine(log);
    expect(Object.keys(entry).sort()).toEqual([
      "archive",
      "event",
      "forward",
      "forwardCode",
      "ingestId",
      "receipt",
    ]);
    expect(entry).toMatchObject({
      archive: "failed",
      forward: "failed",
      forwardCode: "forward_failed",
      receipt: "failed",
    });
  });

  it("asks for a retry when the forward failed and the raw capture failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const incoming = message();
    incoming.raw = new ReadableStream({
      start(controller) {
        controller.error(new Error("private reader diagnostic"));
      },
    });
    incoming.forward.mockRejectedValue(new Error("private SMTP diagnostic"));
    await expect(run(incoming)).rejects.toThrow("Forwarding did not complete");
    expect((await receipts())[0]?.archive).toEqual({ status: "failed", code: "read_failed" });
  });

  it("asks for a retry when the forward failed and only the receipt write failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const put = env.MAIL_ARCHIVE.put.bind(env.MAIL_ARCHIVE);
    vi.spyOn(env.MAIL_ARCHIVE, "put").mockImplementation(async (key, value, options) => {
      if (key.endsWith("/receipt.json")) throw new Error("private R2 diagnostic");
      return put(key, value, options);
    });
    const incoming = message();
    incoming.forward.mockRejectedValue(new Error("private SMTP diagnostic"));
    // The receipt is the failure's only durable record, so the sender retries.
    await expect(run(incoming)).rejects.toThrow("Forwarding did not complete");
    expect((await objects()).some((object) => object.key.endsWith("/raw.eml"))).toBe(true);
    expect(await receipts()).toEqual([]);
  });

  it.each([Number.NaN, -1, 1.5, MAX_RAW_BYTES + 1])(
    "bounds invalid advertised size %s without blocking forwarding",
    async (size) => {
      const incoming = message(mime, size);
      await run(incoming);
      expect(incoming.forward).toHaveBeenCalledOnce();
      expect((await receipts())[0]?.archive.status).toBe("failed");
      expect((await objects()).some((object) => object.key.endsWith("/raw.eml"))).toBe(false);
    },
  );

  it.each([-1, 1])(
    "rejects actual stream length mismatch %s while forwarding",
    async (difference) => {
      const incoming = message(mime, mime.byteLength + difference);
      await run(incoming);
      expect((await receipts())[0]?.archive).toEqual({ status: "failed", code: "size_mismatch" });
      expect(incoming.forward).toHaveBeenCalledOnce();
    },
  );

  it("forwards despite a broken raw stream", async () => {
    const incoming = message();
    incoming.raw = new ReadableStream({
      start(controller) {
        controller.error(new Error("private reader diagnostic"));
      },
    });
    await run(incoming);
    expect((await receipts())[0]?.archive).toEqual({ status: "failed", code: "read_failed" });
    expect(incoming.forward).toHaveBeenCalledOnce();
  });

  it("times out a stalled raw reader while forwarding independently", async () => {
    vi.useFakeTimers();
    const incoming = message();
    incoming.raw = new ReadableStream();
    const completed = run(incoming);
    await vi.advanceTimersByTimeAsync(CAPTURE_TIMEOUT_MS + 1);
    await completed;
    expect((await receipts())[0]?.archive).toEqual({ status: "failed", code: "capture_timeout" });
    expect(incoming.forward).toHaveBeenCalledOnce();
  });

  it("stores an exact 25 MiB fixture with bounded chunk reads", async () => {
    const bytes = new Uint8Array(MAX_RAW_BYTES);
    bytes[0] = 1;
    bytes[MAX_RAW_BYTES - 1] = 255;
    const incoming = message(bytes, bytes.byteLength, 64 * 1024);
    await run(incoming);
    expect((await receipts())[0]?.archive).toMatchObject({ status: "stored", size: MAX_RAW_BYTES });
  }, 30_000);

  it("does not let stalled cancellation extend the capture deadline", async () => {
    vi.useFakeTimers();
    const incoming = message();
    incoming.raw = new ReadableStream({
      cancel() {
        return new Promise(() => undefined);
      },
    });
    const completed = run(incoming);
    await vi.advanceTimersByTimeAsync(CAPTURE_TIMEOUT_MS + 1);
    await completed;
    expect((await receipts())[0]?.archive).toEqual({ status: "failed", code: "capture_timeout" });
    expect(incoming.forward).toHaveBeenCalledOnce();
  });

  it.each([
    "",
    "mail@example.invalid",
    "a@gmail.com,b@gmail.com",
    "a@gmail.com\r\nBcc: x@gmail.com",
  ])("rejects unsafe private forwarding configuration %s and still archives", async (target) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const incoming = message();
    await run(incoming, { ...env, FORWARD_TO: target });
    expect(incoming.forward).not.toHaveBeenCalled();
    expect((await receipts())[0]?.archive.status).toBe("stored");
    expect((await receipts())[0]?.forward).toEqual({ status: "failed", code: "invalid_target" });
  });

  it("rejects forwarding directly to the envelope recipient", async () => {
    const incoming = message();
    incoming.to = env.FORWARD_TO!.toUpperCase();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await run(incoming);
    expect(incoming.forward).not.toHaveBeenCalled();
    // The loop guard keeps its own v1 code, distinct from the classified SMTP reasons.
    expect((await receipts())[0]).toMatchObject({
      schemaVersion: 1,
      forward: { status: "failed", code: "invalid_target" },
    });
    expect(ingestLine(log)).toMatchObject({
      forwardCode: "invalid_target",
    });
  });
});
