import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAttachmentDownload,
  DOWNLOAD_LIMITS,
  handleAttachmentDownload,
} from "../src/mail/attachment-download.ts";
import { handleHttp } from "../src/http/http.ts";
import { handleMcp } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";

const origin = "https://mail.example.invalid";
const reader: MailPrincipal = {
  id: "user:synthetic-download-reader",
  scopes: ["mail:read"],
  fromAddresses: [],
};
const settings = {
  ...env,
  API_ORIGIN: origin,
  MAIL_GRANTS: JSON.stringify({ [reader.id]: { scopes: ["mail:read"], fromAddresses: [] } }),
} as Env;
const message = "mail_with-file";
const rawKey = "ingest/2026-12-23/with-file/raw.eml";
const encoder = new TextEncoder();
const attached = encoder.encode("%PDF-1.7 synthetic receipt\n");
const linked = encoder.encode("synthetic linked statement\n");

async function sha256(bytes: Uint8Array) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
}
type Target = { download: { url: string; headers: Record<string, string> } };
const create = (attachment_id = "part_1", now?: number, principal = reader) =>
  createAttachmentDownload(env, principal, origin, { message_id: message, attachment_id }, now);
const get = (target: Target, init: RequestInit = {}, environment = settings) =>
  handleHttp(
    new Request(target.download.url, { headers: target.download.headers, ...init }),
    environment,
  );
async function expectRefused(response: Response, status: number, code: string) {
  expect({ status: response.status, body: await response.json() }).toEqual({
    status,
    body: { error: { code } },
  });
}
const pending = async () =>
  (await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM attachment_downloads").first<{
    n: number;
  }>())!.n;

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await env.MAIL_CATALOG.exec(
    "DELETE FROM attachment_downloads; DELETE FROM mail_link_downloads; DELETE FROM mail_extractions; DELETE FROM archive_sources;",
  );
  await env.MAIL_ARCHIVE.put("synthetic/file/part", attached);
  await env.MAIL_ARCHIVE.put("synthetic/file/link", linked);
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO archive_sources (source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
     VALUES ('email_routing','ingress-v1','with-file',?,?,'2026-12-23T00:00:00.000Z','present','missing',?,0,0)`,
  )
    .bind(rawKey, `${rawKey}.receipt`, "a".repeat(64))
    .run();
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,body_json_key,manifest_key,updated_at)
     VALUES (?,'mime-v1',?,1,'with-file','complete','{}',?,'synthetic/body','synthetic/manifest',0)`,
  )
    .bind(
      rawKey,
      "a".repeat(64),
      JSON.stringify([
        {
          index: 1,
          filename: "../receipt.pdf",
          mimeType: "application/pdf",
          key: "synthetic/file/part",
          size: attached.length,
          sha256: await sha256(attached),
        },
      ]),
    )
    .run();
  const link = env.MAIL_CATALOG.prepare(
    `INSERT INTO mail_link_downloads(raw_key,link_index,url,state,object_key,sha256,size,mime_type,filename,created_at)
     VALUES (?,?,'https://files.example.com/s',?,?,?,?,?,?,0)`,
  );
  await env.MAIL_CATALOG.batch([
    link.bind(
      rawKey,
      3,
      "fetched",
      "synthetic/file/link",
      await sha256(linked),
      linked.length,
      "text/plain",
      "statement.txt",
    ),
    link.bind(rawKey, 4, "pending_login", null, null, null, null, null),
  ]);
});

describe("out-of-band attachment download", () => {
  it("serves the exact bytes of an attachment once, as a file", async () => {
    const target = await create();
    expect(target).toMatchObject({
      message_id: message,
      attachment_id: "part_1",
      filename: "../receipt.pdf",
      mime_type: "application/pdf",
      size: attached.length,
      sha256: await sha256(attached),
      download: { method: "GET" },
    });
    expect(target.download.url).toMatch(/^https:\/\/mail\.example\.invalid\/api\/downloads\/dl_/);
    expect(Object.keys(target.download.headers)).toEqual(["X-Fumi-Download-Token"]);
    // The catalog keeps the token's hash, never the token.
    const row = await env.MAIL_CATALOG.prepare("SELECT * FROM attachment_downloads").first();
    expect(JSON.stringify(row)).not.toContain(target.download.headers["X-Fumi-Download-Token"]);

    const response = await get(target);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(attached);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "application/octet-stream",
      "content-length": String(attached.length),
      "content-disposition": "attachment",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    expect(await pending()).toBe(0);
    await expectRefused(await get(target), 404, "download_not_found");
  });

  it("serves a file fumi downloaded from the mail's link, and only a fetched one", async () => {
    const target = await create("link_3");
    expect(target).toMatchObject({ filename: "statement.txt", sha256: await sha256(linked) });
    expect(new Uint8Array(await (await get(target)).arrayBuffer())).toEqual(linked);
    await expect(create("link_4")).rejects.toMatchObject({ code: "attachment_not_found" });
    await expect(create("part_0")).rejects.toMatchObject({ code: "attachment_not_found" });
  });

  it("gives the file to one of two requests that arrive together", async () => {
    const target = await create();
    const answers = await Promise.all([get(target), get(target)]);
    expect(answers.map((answer) => answer.status).toSorted()).toEqual([200, 404]);
    await Promise.all(answers.map((answer) => answer.arrayBuffer()));
  });

  it("does not use up the download on a wrong token, method, path or origin", async () => {
    const target = await create();
    const first = vi.spyOn(env.MAIL_CATALOG, "withSession");
    try {
      const call = (init: RequestInit, url = target.download.url) =>
        handleAttachmentDownload(
          new Request(url, { headers: target.download.headers, ...init }),
          settings,
        );
      for (const method of ["HEAD", "OPTIONS", "POST"]) {
        // oxlint-disable-next-line no-await-in-loop -- Small synthetic rejection checks.
        const response = await call({ method });
        expect(response.status).toBe(405);
        expect(response.headers.get("allow")).toBe("GET");
        expect(response.headers.get("access-control-allow-origin")).toBeNull();
      }
      await expectRefused(await call({}, `${target.download.url}?x=1`), 404, "not_found");
      await expectRefused(await call({}, `${target.download.url}/x`), 404, "not_found");
      await expectRefused(await call({ headers: {} }), 404, "download_not_found");
      await expectRefused(
        await call({ headers: { "X-Fumi-Download-Token": "short" } }),
        404,
        "download_not_found",
      );
      // None of these reads the catalog.
      expect(first).not.toHaveBeenCalled();
    } finally {
      first.mockRestore();
    }
    await expectRefused(
      await get(target, { headers: { "X-Fumi-Download-Token": "A".repeat(43) } }),
      404,
      "download_not_found",
    );
    // Another download's token does not open this one.
    const other = await create("link_3");
    await expectRefused(
      await get(target, { headers: other.download.headers }),
      404,
      "download_not_found",
    );
    await expectRefused(
      await get(target, {
        headers: { ...target.download.headers, origin: "https://attacker.example.invalid" },
      }),
      403,
      "origin_not_allowed",
    );
    await expectRefused(
      await handleHttp(
        new Request(target.download.url.replace(origin, "https://fumi.synthetic.workers.dev"), {
          headers: target.download.headers,
        }),
        settings,
      ),
      403,
      "origin_not_allowed",
    );
    expect((await get(target)).status).toBe(200);
  });

  it("expires after five minutes and allows 16 unused downloads", async () => {
    const start = Date.now();
    const expired = await create("part_1", start - DOWNLOAD_LIMITS.ttlMs);
    await expectRefused(await get(expired), 404, "download_not_found");
    expect(expired.download.expires_at).toBe(new Date(start).toISOString());

    // Creating one deletes the expired row, so it does not count.
    const results = await Promise.allSettled(
      Array.from({ length: DOWNLOAD_LIMITS.pending + 1 }, async () => create()),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
      DOWNLOAD_LIMITS.pending,
    );
    expect(results.find((result) => result.status === "rejected")?.reason).toMatchObject({
      code: "download_limit",
    });
    expect(await pending()).toBe(DOWNLOAD_LIMITS.pending);
    // Another principal has its own limit.
    await expect(
      create("part_1", undefined, { ...reader, id: "user:other" }),
    ).resolves.toBeTruthy();
  });

  it("checks the grant at creation and again at the GET", async () => {
    await expect(
      create("part_1", undefined, { ...reader, scopes: ["mail:draft", "mail:send"] }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const removed = { ...settings, MAIL_GRANTS: "{}" } as Env;
    await expectRefused(await get(await create(), {}, removed), 403, "grant_required");
    const narrowed = {
      ...settings,
      MAIL_GRANTS: JSON.stringify({ [reader.id]: { scopes: ["mail:send"], fromAddresses: [] } }),
    } as Env;
    await expectRefused(await get(await create(), {}, narrowed), 403, "grant_required");
  });

  it("refuses a file that changed or went away after the tool answered", async () => {
    const changed = await create();
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET attachments_json=json_set(attachments_json,'$[0].sha256',?)",
    )
      .bind("b".repeat(64))
      .run();
    await expectRefused(await get(changed), 404, "attachment_unavailable");

    const cut = await create();
    await env.MAIL_ARCHIVE.put("synthetic/file/part", "short");
    await expectRefused(await get(cut), 404, "attachment_unavailable");
    const gone = await create();
    await env.MAIL_ARCHIVE.delete("synthetic/file/part");
    await expectRefused(await get(gone), 404, "attachment_unavailable");

    const blocked = await create("link_3");
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_state='missing'").run();
    await expectRefused(await get(blocked), 404, "attachment_unavailable");
    await expect(create()).rejects.toMatchObject({ code: "extraction_incomplete" });
  });

  it("is an MCP tool for principals that read mail", async () => {
    const connect = async (principal: MailPrincipal) => {
      const client = new Client(
        { name: "synthetic-agent", version: "1" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
          fetch: async (url, init) =>
            handleMcp(new Request(url, init), settings as unknown as McpEnvironment, principal),
        }),
      );
      return client;
    };
    const sender = await connect({ ...reader, scopes: ["mail:draft", "mail:send"] });
    expect((await sender.listTools()).tools.map((tool) => tool.name)).not.toContain(
      "create_attachment_download",
    );
    await sender.close();
    const client = await connect(reader);
    try {
      await client.listTools();
      const result = await client.callTool({
        name: "create_attachment_download",
        arguments: { message_id: message, attachment_id: "part_1" },
      });
      expect(result.isError).toBeFalsy();
      const response = await get(result.structuredContent as Target);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(attached);
      const missing = await client.callTool({
        name: "create_attachment_download",
        arguments: { message_id: message, attachment_id: "part_9" },
      });
      expect(missing.structuredContent).toEqual({ error: { code: "attachment_not_found" } });
      const profile = await client.callTool({ name: "get_profile", arguments: {} });
      expect(profile.structuredContent).toMatchObject({
        limits: { pending_attachment_downloads: 16, attachment_download_ttl_seconds: 300 },
      });
    } finally {
      await client.close();
    }
  });
});
