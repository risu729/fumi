import { env } from "cloudflare:workers";
import { applyD1Migrations, createScheduledController } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import {
  cleanupAttachmentUploads,
  createAttachmentUpload,
  UPLOAD_LIMITS,
} from "../src/outbound/attachment-upload.ts";
import { handleHttp } from "../src/http/http.ts";
import { handleMcp } from "../src/mcp/mcp.ts";
import type { OutboundContext } from "../src/outbound/outbound-input.ts";
import { previewMail } from "../src/outbound/outbound-message.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { DAILY_CRON } from "../worker-runtime.ts";

const origin = "https://mail.example.invalid";
const owner: MailPrincipal = {
  id: "user:synthetic-upload-owner",
  scopes: ["mail:read", "mail:draft", "mail:send"],
  fromAddresses: ["sender@example.invalid"],
};
const grants = JSON.stringify({
  [owner.id]: { scopes: owner.scopes, fromAddresses: owner.fromAddresses },
});
const uploadEnv = { ...env, MAIL_GRANTS: grants } as Env;
const ctx = {
  MAIL_CATALOG: env.MAIL_CATALOG,
  MAIL_ARCHIVE: env.MAIL_ARCHIVE,
  EMAIL: { send: vi.fn() },
} as unknown as OutboundContext;
const encoder = new TextEncoder();

async function sha256(bytes: Uint8Array) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
}
async function declare(bytes: Uint8Array, principal = owner, now?: number) {
  return createAttachmentUpload(
    ctx,
    principal,
    origin,
    {
      filename: "synthetic.bin",
      content_type: "application/octet-stream",
      size: bytes.length,
      sha256: await sha256(bytes),
    },
    now,
  );
}
/** A PUT as curl -T sends it: with Content-Length, which a test Request does not add. */
function upload(url: string, headers: Record<string, string>, body: Uint8Array) {
  return new Request(url, {
    method: "PUT",
    headers: { "content-length": String(body.byteLength), ...headers },
    body,
  });
}
function put(
  target: { upload: { url: string; headers: Record<string, string> } },
  body: Uint8Array,
  headers: Record<string, string> = {},
) {
  return handleHttp(
    upload(target.upload.url, { ...target.upload.headers, ...headers }, body),
    uploadEnv,
  );
}
async function pendingRow(id: string) {
  return env.MAIL_CATALOG.prepare("SELECT * FROM outbound_uploads WHERE attachment_id = ?")
    .bind(id)
    .first<{ failures: number }>();
}

/** An upload past its grace period that left bytes in R2, and its key there. */
async function abandoned() {
  const bytes = encoder.encode("synthetic abandoned bytes");
  const past = Date.now() - UPLOAD_LIMITS.ttlMs - UPLOAD_LIMITS.cleanupGraceMs - 1000;
  const target = await declare(bytes, owner, past);
  const key = `outbound/attachments/${target.attachment_id}`;
  expect((await put(target, bytes)).status).toBe(404);
  await env.MAIL_ARCHIVE.put(key, bytes);
  return { id: target.attachment_id, key };
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});

describe("out-of-band attachment upload", () => {
  it("stores verified bytes once and makes them a usable staged attachment", async () => {
    const bytes = encoder.encode("synthetic upload body\n");
    const target = await declare(bytes);
    expect(target).toMatchObject({
      status: "pending_upload",
      size: bytes.length,
      upload: { method: "PUT", url: `${origin}/api/uploads/${target.attachment_id}` },
    });
    expect(Object.keys(target.upload.headers)).toEqual(["X-Fumi-Upload-Token"]);
    const reference = { attachment_id: target.attachment_id, sha256: target.sha256 };
    const mail = {
      from_address: "sender@example.invalid",
      to: ["recipient@example.invalid"],
      subject: "Synthetic",
      payload: { text: "Body", attachments: [reference] },
    };
    // Not usable before the bytes arrive.
    await expect(previewMail(ctx, owner, mail)).rejects.toMatchObject({
      code: "attachment_not_found",
    });
    const response = await put(target, bytes);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ ...reference, status: "stored" });
    const object = await env.MAIL_ARCHIVE.get(`outbound/attachments/${target.attachment_id}`);
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(bytes);
    expect(await pendingRow(target.attachment_id)).toBeNull();
    await expect(previewMail(ctx, owner, mail)).resolves.toBeTruthy();
    // Another sign-in of the mailbox can attach it too (ADR 0008).
    await expect(
      previewMail(ctx, { ...owner, id: "user:someone-else" }, mail),
    ).resolves.toBeTruthy();
    // Single use: the same token cannot write again.
    expect((await put(target, bytes)).status).toBe(404);
  });

  it("refuses other bytes without consuming the token, then stops after five failures", async () => {
    const bytes = encoder.encode("expected bytes");
    const target = await declare(bytes);
    const wrong = await put(target, encoder.encode("EXPECTED BYTES"));
    expect(wrong.status).toBe(422);
    expect(await env.MAIL_ARCHIVE.head(`outbound/attachments/${target.attachment_id}`)).toBeNull();
    expect((await put(target, encoder.encode("short"))).status).toBe(409);
    expect((await pendingRow(target.attachment_id))?.failures).toBe(2);
    expect((await put(target, bytes)).status).toBe(200);

    const other = await declare(bytes);
    const badToken = {
      upload: { ...other.upload, headers: { "X-Fumi-Upload-Token": "A".repeat(43) } },
    };
    for (let i = 0; i < UPLOAD_LIMITS.failures; i++)
      // oxlint-disable-next-line no-await-in-loop -- Each refusal is counted in order.
      expect((await put(badToken, bytes)).status).toBe(404);
    expect((await put(other, bytes)).status).toBe(404);
  });

  it("checks method, length, encoding, path and origin before any storage read", async () => {
    const bytes = encoder.encode("synthetic");
    const target = await declare(bytes);
    const first = vi.spyOn(env.MAIL_CATALOG, "withSession");
    try {
      const call = (init: RequestInit, url = target.upload.url) =>
        handleHttp(new Request(url, init), uploadEnv);
      const options = await call({ method: "OPTIONS" });
      expect(options.status).toBe(405);
      expect(options.headers.get("access-control-allow-origin")).toBeNull();
      expect((await call({ method: "POST", body: bytes })).status).toBe(405);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      expect(
        (await call({ method: "PUT", headers: target.upload.headers, body: stream })).status,
      ).toBe(411);
      const send = (headers: Record<string, string>, body: Uint8Array, url = target.upload.url) =>
        handleHttp(upload(url, headers, body), uploadEnv);
      expect(
        (await send({ ...target.upload.headers, "content-encoding": "gzip" }, bytes)).status,
      ).toBe(415);
      expect((await send(target.upload.headers, new Uint8Array(10 * 1024 * 1024 + 1))).status).toBe(
        413,
      );
      expect((await send({}, bytes)).status).toBe(404);
      expect((await send(target.upload.headers, bytes, `${target.upload.url}?x=1`)).status).toBe(
        404,
      );
      expect(first).not.toHaveBeenCalled();
    } finally {
      first.mockRestore();
    }
    // Paths that only look like an upload never skip Access verification.
    for (const path of [
      "/api/uploads/../mcp",
      "/api/uploads/att_x%2F..%2F..%2Fmcp",
      "/api/uploadsx",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- Small synthetic rejection checks.
      const response = await handleHttp(
        upload(`${origin}${path}`, target.upload.headers, bytes),
        uploadEnv,
      );
      expect([401, 404]).toContain(response.status);
    }
    const crossOrigin = await put(target, bytes, { origin: "https://attacker.example.invalid" });
    expect(crossOrigin.status).toBe(403);
    const workersDev = await handleHttp(
      upload(
        target.upload.url.replace(origin, "https://fumi.synthetic.workers.dev"),
        target.upload.headers,
        bytes,
      ),
      uploadEnv,
    );
    expect(workersDev.status).toBe(403);
    expect((await put(target, bytes)).status).toBe(200);
  });

  it("refuses an upload whose principal lost its grant", async () => {
    const bytes = encoder.encode("synthetic");
    const target = await declare(bytes);
    const response = await handleHttp(upload(target.upload.url, target.upload.headers, bytes), {
      ...uploadEnv,
      MAIL_GRANTS: "{}",
    });
    expect(response.status).toBe(403);
    expect((await put(target, bytes)).status).toBe(200);
  });

  it("finalizes bytes an earlier attempt already wrote, and never overwrites others", async () => {
    const bytes = encoder.encode("written before a crash");
    const target = await declare(bytes);
    const key = `outbound/attachments/${target.attachment_id}`;
    await env.MAIL_ARCHIVE.put(key, bytes, { sha256: target.sha256 });
    expect((await put(target, bytes)).status).toBe(200);

    const other = await declare(bytes);
    await env.MAIL_ARCHIVE.put(`outbound/attachments/${other.attachment_id}`, "something else");
    expect((await put(other, bytes)).status).toBe(409);
    const kept = await env.MAIL_ARCHIVE.get(`outbound/attachments/${other.attachment_id}`);
    expect(await kept!.text()).toBe("something else");
  });

  it("clears expired uploads when another is created, after the grace period only", async () => {
    const bytes = encoder.encode("synthetic");
    const stored = await declare(bytes);
    expect((await put(stored, bytes)).status).toBe(200);
    const expired = await abandoned();
    const inGrace = await declare(bytes, owner, Date.now() - UPLOAD_LIMITS.ttlMs - 1000);
    const waiting = await declare(bytes);
    expect(await pendingRow(expired.id)).toBeNull();
    expect(await env.MAIL_ARCHIVE.head(expired.key)).toBeNull();
    expect(await pendingRow(inGrace.attachment_id)).not.toBeNull();
    expect((await put(waiting, bytes)).status).toBe(200);
    // A stored attachment has the same kind of key, and stays.
    expect(
      await env.MAIL_ARCHIVE.head(`outbound/attachments/${stored.attachment_id}`),
    ).not.toBeNull();
  });

  it("creates an upload although the cleanup fails, and keeps the rows for the next", async () => {
    const expired = await abandoned();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const remove = vi
      .spyOn(env.MAIL_ARCHIVE, "delete")
      .mockRejectedValue(new Error("private storage diagnostic"));
    try {
      const bytes = encoder.encode("synthetic");
      const target = await declare(bytes);
      expect((await put(target, bytes)).status).toBe(200);
      expect(await pendingRow(expired.id)).not.toBeNull();
      expect(error).toHaveBeenCalledOnce();
      expect(String(error.mock.calls[0]?.[0])).toContain('"event":"attachment_upload_cleanup"');
      expect(String(error.mock.calls[0]?.[0])).not.toContain("private storage diagnostic");

      const daily = createScheduledController({ cron: DAILY_CRON });
      await expect(worker.scheduled(daily, env)).rejects.toThrow(
        `The cron ${DAILY_CRON} did not complete`,
      );
    } finally {
      remove.mockRestore();
      error.mockRestore();
    }
    expect((await cleanupAttachmentUploads(ctx)).expired).toBeGreaterThanOrEqual(1);
    expect(await pendingRow(expired.id)).toBeNull();
  });

  it("sweeps expired uploads once a day, and nothing else then", async () => {
    const expired = await abandoned();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await worker.scheduled(createScheduledController({ cron: DAILY_CRON }), env);
      expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        { event: "attachment_upload_cleanup", expired: 1, durationMs: expect.any(Number) },
      ]);
    } finally {
      log.mockRestore();
    }
    expect(await pendingRow(expired.id)).toBeNull();
    expect(await env.MAIL_ARCHIVE.head(expired.key)).toBeNull();
  });

  it("caps pending uploads and refuses what the principal or the file may not", async () => {
    const bytes = encoder.encode("synthetic");
    const busy = { ...owner, id: "user:synthetic-busy" };
    await Promise.all(
      Array.from({ length: UPLOAD_LIMITS.pending }, async () => declare(bytes, busy)),
    );
    await expect(declare(bytes, busy)).rejects.toMatchObject({ code: "upload_limit" });
    await expect(declare(bytes, { ...owner, scopes: ["mail:read"] })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      createAttachmentUpload(ctx, owner, origin, {
        filename: "synthetic.bin",
        content_type: "application/octet-stream",
        size: 10 * 1024 * 1024 + 1,
        sha256: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "attachment_limit" });
  });

  it("is an MCP tool for principals that can stage attachments", async () => {
    const listFor = async (principal: MailPrincipal) => {
      const client = new Client(
        { name: "synthetic-agent", version: "1" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
          fetch: async (url, init) =>
            handleMcp(new Request(url, init), { ...ctx, API_ORIGIN: origin }, principal),
        }),
      );
      return client;
    };
    const reader = await listFor({ ...owner, scopes: ["mail:read"] });
    expect((await reader.listTools()).tools.map((t) => t.name)).not.toContain(
      "create_attachment_upload",
    );
    await reader.close();
    const client = await listFor(owner);
    try {
      const bytes = encoder.encode("via mcp");
      const result = await client.callTool({
        name: "create_attachment_upload",
        arguments: {
          filename: "synthetic.txt",
          content_type: "text/plain",
          size: bytes.length,
          sha256: await sha256(bytes),
        },
      });
      expect(result.isError).toBeFalsy();
      const target = result.structuredContent as {
        upload: { url: string; headers: Record<string, string> };
      };
      expect(target.upload.url.startsWith(`${origin}/api/uploads/att_`)).toBe(true);
      expect((await put(target, bytes)).status).toBe(200);
      const profile = await client.callTool({ name: "get_profile", arguments: {} });
      expect(profile.structuredContent).toMatchObject({
        limits: { pending_uploads: 16, upload_ttl_seconds: 900 },
      });
    } finally {
      await client.close();
    }
  });
});
