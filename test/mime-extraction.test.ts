import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { extractArchiveMail, MIME_LIMITS, parseOnce } from "../src/extraction/mime-extraction.ts";

const encoder = new TextEncoder();
const day = "2026-11-11";
const plain =
  "Subject: Synthetic MIME\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSynthetic body\r\n";

interface ExtractionRow {
  status: string;
  failure_code: string | null;
  raw_sha256: string | null;
  raw_size: number | null;
  instance_id: string;
  metadata_json: string | null;
  attachments_json: string | null;
  body_json_key: string | null;
  body_text_key: string | null;
  body_html_key: string | null;
  manifest_key: string | null;
}

interface AttachmentRecord {
  index: number;
  filename: string | null;
  mimeType: string;
  contentId: string | null;
  key: string;
  sha256: string;
  size: number;
  sourceSha256: string;
  extractorVersion: string;
  representation: string;
  charset?: string | null;
}

async function textParts(key: string) {
  const stored = await row(key);
  const records = JSON.parse(stored!.attachments_json!) as AttachmentRecord[];
  return records.filter((record) => record.representation === "mime-body-text-part");
}

async function storedBytes(key: string) {
  return new Uint8Array(await (await env.MAIL_ARCHIVE.get(key))!.arrayBuffer());
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function source(content: string | Uint8Array = plain) {
  const id = crypto.randomUUID();
  const key = `ingest/${day}/${id}/raw.eml`;
  const instanceId = `mime-v1-${day}-${id}-0`;
  const bytes = typeof content === "string" ? encoder.encode(content) : content;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = hex(digest);
  await env.MAIL_ARCHIVE.put(key, bytes, {
    sha256: digest,
    customMetadata: {
      schemaVersion: "1",
      ingestId: id,
      receivedAt: `${day}T00:00:00.000Z`,
      sha256,
      envelopeFrom: "sender@example.invalid",
      envelopeTo: "recipient@example.invalid",
    },
  });
  await env.MAIL_CATALOG.prepare(`INSERT INTO processing_jobs (
    raw_key, pipeline_version, instance_id, state, created_at, updated_at, next_check_at
  ) VALUES (?, 'mime-v1', ?, 'running', 0, 0, 0)`)
    .bind(key, instanceId)
    .run();
  return { key, instanceId, bytes, sha256 };
}

async function row(key: string) {
  return env.MAIL_CATALOG.prepare("SELECT * FROM mail_extractions WHERE raw_key = ?")
    .bind(key)
    .first<ExtractionRow>();
}

async function process(input: { key: string; instanceId: string }) {
  return extractArchiveMail(env.MAIL_ARCHIVE, env.MAIL_CATALOG, input.key, input.instanceId);
}

function mixed(parts: string[]) {
  return `Subject: Synthetic parts\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="synthetic"\r\n\r\n${parts.map((part) => `--synthetic\r\n${part}\r\n`).join("")}--synthetic--\r\n`;
}

function base64(value: string) {
  return btoa(String.fromCharCode(...encoder.encode(value)));
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  const objects = (await env.MAIL_ARCHIVE.list()).objects;
  if (objects.length) await env.MAIL_ARCHIVE.delete(objects.map((object) => object.key));
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions"),
    env.MAIL_CATALOG.prepare("DELETE FROM processing_jobs"),
  ]);
});

afterEach(() => vi.restoreAllMocks());

describe("bounded MIME extraction in workerd", () => {
  it("keeps the first of two overlapping extractions of one attempt", async () => {
    const input = await source();
    const head = env.MAIL_ARCHIVE.head.bind(env.MAIL_ARCHIVE);
    let first: Awaited<ReturnType<typeof row>> = null;
    // The other run (the head start or the Workflow, ADR 0029) finishes while this one
    // checks the original for the last time.
    vi.spyOn(env.MAIL_ARCHIVE, "head").mockImplementationOnce(async (key) => {
      expect(await process(input)).toEqual({
        status: "complete",
        attachmentCount: 0,
        changed: true,
      });
      first = await row(input.key);
      // A later write would have a later time.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return head(key);
    });
    expect(await process(input)).toEqual({
      status: "complete",
      attachmentCount: 0,
      changed: false,
    });
    expect(first).not.toBeNull();
    expect(await row(input.key)).toEqual(first);
  });

  it("stores Japanese bodies, binary and inline attachments, bounded headers and provenance", async () => {
    const input = await source(
      [
        "From: Synthetic Sender <sender@example.invalid>",
        "To: Synthetic Recipient <recipient@example.invalid>",
        `Subject: =?UTF-8?B?${base64("合成メール")}?=`,
        "Date: Wed, 11 Nov 2026 12:00:00 +0900",
        "Message-ID: <synthetic@example.invalid>",
        "In-Reply-To: <parent@example.invalid>",
        "References: <root@example.invalid> <parent@example.invalid>",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="outer"',
        "",
        "--outer",
        'Content-Type: multipart/alternative; boundary="alternative"',
        "",
        "--alternative",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        base64("合成本文 123"),
        "--alternative",
        "Content-Type: text/html; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        base64('<p>合成本文</p><img src="https://tracker.example.invalid/pixel">'),
        "--alternative--",
        "--outer",
        "Content-Type: application/octet-stream",
        'Content-Disposition: attachment; filename="../../synthetic.bin"',
        "Content-Transfer-Encoding: base64",
        "",
        "AAEC/w==",
        "--outer",
        "Content-Type: image/png",
        'Content-Disposition: inline; filename="synthetic.png"',
        "Content-ID: <inline-synthetic>",
        "Content-Transfer-Encoding: base64",
        "",
        "AQID",
        "--outer--",
        "",
      ].join("\r\n"),
    );
    const rawBefore = await env.MAIL_ARCHIVE.head(input.key);
    const fetch = vi.spyOn(globalThis, "fetch");
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 2, changed: true });
    expect(fetch).not.toHaveBeenCalled();
    const stored = await row(input.key);
    expect(stored).toMatchObject({
      status: "complete",
      failure_code: null,
      raw_sha256: input.sha256,
    });
    expect(JSON.parse(stored?.metadata_json ?? "null")).toMatchObject({
      subject: "合成メール",
      from: { address: "sender@example.invalid" },
      to: [{ address: "recipient@example.invalid" }],
      date: "2026-11-11T03:00:00.000Z",
      messageId: "<synthetic@example.invalid>",
      inReplyTo: "<parent@example.invalid>",
      references: "<root@example.invalid> <parent@example.invalid>",
    });
    const attachments: AttachmentRecord[] = JSON.parse(stored?.attachments_json ?? "[]");
    expect(attachments).toHaveLength(2);
    expect(attachments[0]).toMatchObject({
      index: 0,
      filename: "../../synthetic.bin",
      size: 4,
      sourceSha256: input.sha256,
      extractorVersion: "mime-v1",
    });
    expect(attachments[1]).toMatchObject({ index: 1, contentId: "<inline-synthetic>" });
    for (const attachment of attachments) {
      expect(attachment.key).toMatch(
        new RegExp(`^derived/mime-v1/${input.sha256}/attachment/[a-f0-9]{64}$`),
      );
      expect(attachment.key).not.toContain("synthetic");
    }
    const attachment = await env.MAIL_ARCHIVE.get(attachments[0]?.key ?? "");
    expect(new Uint8Array(await attachment!.arrayBuffer())).toEqual(new Uint8Array([0, 1, 2, 255]));
    expect(await (await env.MAIL_ARCHIVE.get(stored!.body_text_key!))!.text()).toContain(
      "合成本文 123",
    );
    const html = await env.MAIL_ARCHIVE.get(stored!.body_html_key!);
    expect(html?.httpMetadata?.contentType).toBe("application/octet-stream");
    expect(html?.httpMetadata?.contentDisposition).toBe("attachment");
    expect(await html!.text()).toContain("https://tracker.example.invalid/pixel");
    const manifest = await (await env.MAIL_ARCHIVE.get(stored!.manifest_key!))!.json();
    expect(manifest).toMatchObject({
      rawSha256: input.sha256,
      parser: "postal-mime@4.2.1",
      attachments,
    });
    const rawAfter = await env.MAIL_ARCHIVE.get(input.key);
    expect(rawAfter?.version).toBe(rawBefore?.version);
    expect(new Uint8Array(await rawAfter!.arrayBuffer())).toEqual(input.bytes);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT state FROM processing_jobs WHERE raw_key = ?")
        .bind(input.key)
        .first("state"),
    ).toBe("running");
  });

  it("keeps attached message/rfc822 separate from the parent body even when marked inline", async () => {
    const nested =
      "From: nested@example.invalid\r\nSubject: Nested synthetic\r\n\r\nNESTED PRIVATE BODY\r\n";
    const input = await source(
      mixed([
        "Content-Type: text/plain\r\n\r\nPARENT SYNTHETIC BODY",
        `Content-Type: message/rfc822\r\nContent-Disposition: inline\r\n\r\n${nested}`,
      ]),
    );
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 1, changed: true });
    const stored = await row(input.key);
    const body = await (await env.MAIL_ARCHIVE.get(stored!.body_json_key!))!.text();
    expect(body).toContain("PARENT SYNTHETIC BODY");
    expect(body).not.toContain("NESTED PRIVATE BODY");
    const attachments: AttachmentRecord[] = JSON.parse(stored!.attachments_json!);
    expect(attachments[0]?.mimeType).toBe("message/rfc822");
    expect(await (await env.MAIL_ARCHIVE.get(attachments[0]!.key))!.text()).toContain(
      "NESTED PRIVATE BODY",
    );
  });

  it("decodes quoted-printable and non-UTF8 bodies without HTML conversion", async () => {
    const input = await source(
      "Subject: Synthetic legacy charset\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nSynthetic =63=61=66=E9\r\n",
    );
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 0, changed: true });
    const stored = await row(input.key);
    expect(await (await env.MAIL_ARCHIVE.get(stored!.body_text_key!))!.text()).toContain(
      "Synthetic café",
    );
    expect(stored?.body_html_key).toBeNull();
  });

  it("decodes Japanese legacy charsets in headers and bodies", async () => {
    // ISO-2022-JP and EUC-JP headers, an ISO-2022-JP text part with an NEC special
    // character (circled one), and a Shift_JIS HTML part with a full-width tilde, which
    // Windows writes as 0x8160.
    const input = await source(
      [
        "From: =?EUC-JP?B?uefAriDB97+uvNQ=?= <sender@example.invalid>",
        "Subject: =?ISO-2022-JP?B?GyRCOWdALiRON29MPiRHJDkbKEI=?=",
        "MIME-Version: 1.0",
        'Content-Type: multipart/alternative; boundary="legacy"',
        "",
        "--legacy",
        "Content-Type: text/plain; charset=ISO-2022-JP",
        "Content-Transfer-Encoding: 7bit",
        "",
        '\x1b$B$4CmJ8$"$j$,$H$&$4$6$$$^$9!#\x1b(B',
        "\x1b$B9g@.$NK\\J8-!\x1b(B.",
        "--legacy",
        "Content-Type: text/html; charset=Shift_JIS",
        "Content-Transfer-Encoding: base64",
        "",
        "PGh0bWw+PGhlYWQ+PG1ldGEgY2hhcnNldD0ic2hpZnRfamlzIj48L2hlYWQ+PGJvZHk+PHA+jYeQrILMgqiSbYLngrmBYDwvcD48L2JvZHk+PC9odG1sPg==",
        "--legacy--",
        "",
      ].join("\r\n"),
    );
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 0, changed: true });
    const stored = await row(input.key);
    expect(JSON.parse(stored!.metadata_json!)).toMatchObject({
      subject: "合成の件名です",
      from: { name: "合成 送信者", address: "sender@example.invalid" },
    });
    const text = await (await env.MAIL_ARCHIVE.get(stored!.body_text_key!))!.text();
    expect(text).toContain("ご注文ありがとうございます。");
    expect(text).toContain("合成の本文①.");
    expect(await (await env.MAIL_ARCHIVE.get(stored!.body_html_key!))!.text()).toContain(
      "<p>合成のお知らせ～</p>",
    );
  });

  it("reads an ISO-2022-JP escape that another escape follows without U+FFFD", async () => {
    // Senders that switch to ASCII and straight back to JIS X 0208 between two kanji
    // (ESC ( B ESC $ B), in a quoted-printable HTML part and a 7bit text part, which also
    // has an empty JIS X 0208 run. The Encoding Standard's decoder alone reads U+FFFD.
    const input = await source(
      [
        "Subject: Synthetic escapes",
        "MIME-Version: 1.0",
        'Content-Type: multipart/alternative; boundary="escapes"',
        "",
        "--escapes",
        "Content-Type: text/plain; charset=iso-2022-jp",
        "Content-Transfer-Encoding: 7bit",
        "",
        "\x1b$B9g\x1b(B\x1b$B@.\x1b(B a\x1b$B\x1b(Bb",
        "--escapes",
        "Content-Type: text/html; charset=ISO-2022-JP",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "<p>=1B$B9g=1B(B=1B$B@.$N=1B(B</p>",
        "--escapes--",
        "",
      ].join("\r\n"),
    );
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 0, changed: true });
    const stored = await row(input.key);
    const text = await (await env.MAIL_ARCHIVE.get(stored!.body_text_key!))!.text();
    const html = await (await env.MAIL_ARCHIVE.get(stored!.body_html_key!))!.text();
    expect(text).toContain("合成 ab");
    expect(html).toContain("<p>合成の</p>");
    expect(text + html).not.toContain("\ufffd");
    // A part beyond the text budget is kept as sent, escape pairs included.
    const line = "\x1b$B9g\x1b(B\x1b$B@.\x1b(B\r\n";
    const large = await source(
      `Subject: Synthetic large escapes\r\nContent-Type: text/plain; charset=iso-2022-jp\r\n\r\n${line.repeat(MIME_LIMITS.decodedBodyBytes / line.length + 1)}`,
    );
    expect(await process(large)).toEqual({ status: "complete", attachmentCount: 1, changed: true });
    const [part] = await textParts(large.key);
    const kept = new TextDecoder("latin1").decode(await storedBytes(part!.key));
    expect(kept.startsWith(line.repeat(2))).toBe(true);
  });

  it("keeps a body larger than the D1 row limit exclusively in R2", async () => {
    const input = await source(`Subject: Synthetic large body\r\n\r\n${"a".repeat(1_100_000)}`);
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 0, changed: true });
    const stored = await row(input.key);
    expect(stored!.metadata_json!.length + stored!.attachments_json!.length).toBeLessThan(2000);
    expect((await env.MAIL_ARCHIVE.head(stored!.body_text_key!))?.size).toBeGreaterThan(1_000_000);
  });

  it("replays a completed extraction without changing derivative versions", async () => {
    const input = await source();
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 0, changed: true });
    const before = (await env.MAIL_ARCHIVE.list()).objects.map(({ key, version }) => ({
      key,
      version,
    }));
    expect(await process(input)).toEqual({
      status: "complete",
      attachmentCount: 0,
      changed: false,
    });
    expect(
      (await env.MAIL_ARCHIVE.list()).objects.map(({ key, version }) => ({ key, version })),
    ).toEqual(before);
  });

  it("records missing, oversized and invalid inputs as opaque coverage blocks", async () => {
    const missing = await source();
    await env.MAIL_ARCHIVE.delete(missing.key);
    expect(await process(missing)).toEqual({
      status: "blocked",
      attachmentCount: 0,
      changed: true,
      code: "source_missing",
    });
    expect(await row(missing.key)).toMatchObject({
      status: "blocked",
      failure_code: "source_missing",
    });
    const oversized = await source(new Uint8Array(MIME_LIMITS.rawBytes + 1));
    expect(await process(oversized)).toMatchObject({ status: "blocked", code: "input_too_large" });
    const malformed = await source("NOT A MIME MESSAGE with synthetic secret");
    expect(await process(malformed)).toEqual({
      status: "blocked",
      attachmentCount: 0,
      changed: true,
      code: "invalid_mime",
    });
    expect(await row(malformed.key)).toMatchObject({
      raw_sha256: malformed.sha256,
      status: "blocked",
    });
    const rawOnly = (await env.MAIL_ARCHIVE.list()).objects;
    expect(rawOnly.every((object) => object.key.endsWith("raw.eml"))).toBe(true);
  });

  it("extracts an original given in memory without reading it, once the stored one is shown to be it", async () => {
    const input = await source();
    const get = vi.spyOn(env.MAIL_ARCHIVE, "get");
    const extract = (bytes: Uint8Array, sha256: string) =>
      extractArchiveMail(env.MAIL_ARCHIVE, env.MAIL_CATALOG, input.key, input.instanceId, {
        recordBlocked: false,
        original: { ...parseOnce(bytes), sha256 },
      });
    // Bytes other than their digest says, and bytes other than the stored ones.
    const other = encoder.encode("Subject: Another\r\n\r\nAnother body\r\n");
    const otherSha256 = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", other)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    for (const digest of [input.sha256, otherSha256])
      // oxlint-disable-next-line no-await-in-loop -- One attempt at a time.
      expect(await extract(other, digest)).toEqual({
        status: "blocked",
        attachmentCount: 0,
        changed: false,
        code: "source_changed",
      });
    expect(await row(input.key)).toBeNull();
    expect(await extract(input.bytes, input.sha256)).toEqual({
      status: "complete",
      attachmentCount: 0,
      changed: true,
    });
    expect(get).not.toHaveBeenCalled();
    const inMemory = await row(input.key);
    // The same extraction as one that reads the stored original.
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions").run();
    await process(input);
    expect(await row(input.key)).toEqual({ ...inMemory, updated_at: expect.any(Number) });
  });

  it("rejects an invalid raw key without R2 or D1 writes", async () => {
    const put = vi.spyOn(env.MAIL_ARCHIVE, "put");
    const get = vi.spyOn(env.MAIL_ARCHIVE, "get");
    const result = await extractArchiveMail(
      env.MAIL_ARCHIVE,
      env.MAIL_CATALOG,
      "../../synthetic.eml",
      "anything",
    );
    expect(result).toEqual({
      status: "blocked",
      attachmentCount: 0,
      changed: false,
      code: "invalid_key",
    });
    expect(put).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS count FROM mail_extractions").first(
        "count",
      ),
    ).toBe(0);
  });

  it("rejects invalid source metadata and verifies actual bytes against a forged metadata digest", async () => {
    const input = await source();
    const original = await env.MAIL_ARCHIVE.get(input.key);
    expect(original).not.toBeNull();
    const wrong = await crypto.subtle.digest(
      "SHA-256",
      encoder.encode("different synthetic bytes"),
    );
    const get = env.MAIL_ARCHIVE.get.bind(env.MAIL_ARCHIVE);
    vi.spyOn(env.MAIL_ARCHIVE, "get").mockImplementationOnce(async (key) => {
      const object = await get(key);
      if (!object) return null;
      return new Proxy(object, {
        get(target, property) {
          if (property === "customMetadata")
            return { ...object.customMetadata, sha256: hex(wrong) };
          if (property === "checksums") return { ...object.checksums, sha256: wrong };
          return Reflect.get(target, property, target);
        },
      });
    });
    expect(await process(input)).toMatchObject({ status: "blocked", code: "source_changed" });
    const invalid = await source();
    await env.MAIL_ARCHIVE.put(invalid.key, invalid.bytes);
    expect(await process(invalid)).toMatchObject({
      status: "blocked",
      code: "invalid_source_metadata",
    });
    await original!.body.cancel();
  });

  it("never replaces the recorded original digest after the source changes", async () => {
    const input = await source();
    await process(input);
    const before = await row(input.key);
    const content = encoder.encode("Subject: Changed synthetic\r\n\r\nChanged body");
    const digest = await crypto.subtle.digest("SHA-256", content);
    const previous = await env.MAIL_ARCHIVE.head(input.key);
    await env.MAIL_ARCHIVE.put(input.key, content, {
      sha256: digest,
      customMetadata: { ...previous!.customMetadata, sha256: hex(digest) },
    });
    expect(await process(input)).toMatchObject({ status: "blocked", code: "source_changed" });
    expect(await row(input.key)).toMatchObject({
      status: "blocked",
      raw_sha256: input.sha256,
      manifest_key: before?.manifest_key,
    });
  });

  it("fences both inactive startup and superseded completion attempts", async () => {
    const input = await source();
    expect(await process({ ...input, instanceId: "old-synthetic-attempt" })).toMatchObject({
      status: "blocked",
      code: "attempt_inactive",
    });
    expect(await row(input.key)).toBeNull();
    const head = env.MAIL_ARCHIVE.head.bind(env.MAIL_ARCHIVE);
    vi.spyOn(env.MAIL_ARCHIVE, "head").mockImplementation(async (key) => {
      if (key === input.key) {
        await env.MAIL_CATALOG.prepare(
          "UPDATE processing_jobs SET instance_id = ?, state = 'pending' WHERE raw_key = ?",
        )
          .bind("next-synthetic-attempt", input.key)
          .run();
      }
      return head(key);
    });
    expect(await process(input)).toMatchObject({ status: "blocked", code: "attempt_inactive" });
    expect(await row(input.key)).toBeNull();
  });

  it("writes the manifest last and recovers after a partial R2 failure", async () => {
    const input = await source(
      mixed([
        "Content-Type: text/plain\r\n\r\nBody",
        "Content-Type: application/zip\r\nContent-Disposition: attachment; filename=synthetic.zip\r\n\r\nOpaque synthetic ZIP bytes",
      ]),
    );
    const put = env.MAIL_ARCHIVE.put.bind(env.MAIL_ARCHIVE);
    const writes: string[] = [];
    const spy = vi
      .spyOn(env.MAIL_ARCHIVE, "put")
      .mockImplementation(async (key, value, options) => {
        writes.push(key);
        if (key.includes("/attachment/")) throw new Error("synthetic secret in service error");
        return put(key, value, options);
      });
    await expect(process(input)).rejects.toThrow(/^MIME extraction unavailable$/);
    expect(await row(input.key)).toBeNull();
    expect(writes.some((key) => key.includes("/manifest/"))).toBe(false);
    spy.mockImplementation(async (key, value, options) => {
      writes.push(key);
      return put(key, value, options);
    });
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 1, changed: true });
    expect(writes.at(-1)).toContain("/manifest/");
  });

  it("retries safely when D1 fails after the manifest was saved", async () => {
    const input = await source();
    const prepare = env.MAIL_CATALOG.prepare.bind(env.MAIL_CATALOG);
    // Sessions use the same binding, but intercepting withSession preserves native D1 execution.
    const session = env.MAIL_CATALOG.withSession("first-primary");
    const sessionPrepare = session.prepare.bind(session);
    vi.spyOn(env.MAIL_CATALOG, "withSession").mockReturnValue(session);
    const failure = vi.spyOn(session, "prepare").mockImplementation((sql) => {
      if (sql.includes("INSERT INTO mail_extractions"))
        throw new Error("synthetic service details");
      return sessionPrepare(sql);
    });
    await expect(process(input)).rejects.toThrow(/^MIME extraction unavailable$/);
    expect(await prepare("SELECT COUNT(*) AS count FROM mail_extractions").first("count")).toBe(0);
    expect(
      (await env.MAIL_ARCHIVE.list()).objects.some((object) => object.key.includes("/manifest/")),
    ).toBe(true);
    failure.mockRestore();
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 0, changed: true });
  });

  it.each([
    ["header size", () => `Subject: ${"s".repeat(MIME_LIMITS.headersBytes)}\r\n\r\nBody`],
    ["header allocation", () => `${"X: y\r\n".repeat(1100)}\r\nBody`],
    [
      "part count",
      () =>
        mixed(
          Array.from(
            { length: MIME_LIMITS.partCount },
            () => "Content-Type: text/plain\r\n\r\nBody",
          ),
        ),
    ],
    [
      "nesting",
      () => {
        let body = "Content-Type: text/plain\r\n\r\nBody";
        for (let index = 0; index < MIME_LIMITS.nestingDepth + 2; index++)
          body = `Content-Type: multipart/mixed; boundary=n${index}\r\n\r\n--n${index}\r\n${body}\r\n--n${index}--\r\n`;
        return body;
      },
    ],
  ])("enforces the parser %s limit", async (_, fixture) => {
    const input = await source(fixture());
    expect(await process(input)).toEqual({
      status: "blocked",
      attachmentCount: 0,
      changed: true,
      code: "parser_limit",
    });
    expect(await row(input.key)).toMatchObject({ failure_code: "parser_limit" });
  });

  it("bounds attachment count and decoded charset expansion", async () => {
    const many = await source(
      mixed(
        Array.from(
          { length: MIME_LIMITS.attachmentCount + 1 },
          () => "Content-Type: application/octet-stream\r\n\r\nSynthetic",
        ),
      ),
    );
    expect(await process(many)).toMatchObject({ status: "blocked", code: "decoded_limit" });
    const header = encoder.encode(
      "Subject: Synthetic expansion\r\nContent-Type: text/plain; charset=iso-8859-1\r\n\r\n",
    );
    const bytes = new Uint8Array(3 * 1024 * 1024);
    bytes.fill(255);
    bytes.set(header);
    // Beyond the text budget the part keeps its decoded bytes instead of expanding.
    const expansion = await source(bytes);
    expect(await process(expansion)).toEqual({
      status: "complete",
      attachmentCount: 1,
      changed: true,
    });
    const [part] = await textParts(expansion.key);
    // postal-mime ends a part whose last line has no line break with one.
    const decoded = new Uint8Array(bytes.byteLength - header.byteLength + 1);
    decoded.set(bytes.subarray(header.byteLength));
    decoded[decoded.length - 1] = 10;
    expect(part).toMatchObject({
      mimeType: "text/plain",
      charset: "iso-8859-1",
      size: decoded.byteLength,
    });
    expect(await storedBytes(part!.key)).toEqual(decoded);
    expect((await row(expansion.key))?.body_text_key).toBeNull();
  });

  it("extracts an attachment larger than the body bound in a message above 4 MiB", async () => {
    // Attachments may exceed the body and text bounds; text in a large original may not.
    const attachment = new Uint8Array(6 * 1024 * 1024);
    for (let index = 0; index < attachment.length; index++) attachment[index] = index % 251;
    let encoded = "";
    for (let index = 0; index < attachment.length; index += 57)
      encoded += `${btoa(String.fromCharCode(...attachment.subarray(index, index + 57)))}\r\n`;
    const input = await source(
      mixed([
        "Content-Type: text/plain; charset=utf-8\r\n\r\nSynthetic body",
        `Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="synthetic.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encoded}`,
      ]),
    );
    expect(input.bytes.byteLength).toBeGreaterThan(8 * 1024 * 1024);
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 1, changed: true });
    const stored = await row(input.key);
    const [record] = JSON.parse(stored!.attachments_json!) as AttachmentRecord[];
    expect(record).toMatchObject({ size: attachment.byteLength });
    const object = await env.MAIL_ARCHIVE.get(record!.key);
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(attachment);
    const body = await source(
      `Subject: Synthetic large body\r\n\r\n${`${"a".repeat(998)}\r\n`.repeat(MIME_LIMITS.decodedBodyBytes / 1000 + 1)}`,
    );
    expect(await process(body)).toEqual({ status: "complete", attachmentCount: 1, changed: true });
    expect(await textParts(body.key)).toEqual([
      expect.objectContaining({ mimeType: "text/plain", charset: null }),
    ]);
  });

  it("bounds text parts and line length more tightly above the old input limit", async () => {
    const padding = `Content-Type: application/octet-stream\r\n\r\n${"0123456789abcdef\r\n".repeat(MIME_LIMITS.largeInputBytes / 18)}`;
    const text = `Content-Type: text/plain\r\n\r\n${"a\r\n".repeat(MIME_LIMITS.largeInputTextBytes / 3 + 1)}`;
    const largeText = await source(mixed([text, padding]));
    expect(largeText.bytes.byteLength).toBeGreaterThan(MIME_LIMITS.largeInputBytes);
    expect(await process(largeText)).toEqual({
      status: "complete",
      attachmentCount: 2,
      changed: true,
    });
    expect(await textParts(largeText.key)).toEqual([
      expect.objectContaining({ index: 0, mimeType: "text/plain" }),
    ]);
    // The same text is body text in a smaller original.
    const smallOriginal = await source(mixed([text]));
    expect(await process(smallOriginal)).toEqual({
      status: "complete",
      attachmentCount: 0,
      changed: true,
    });
    const smallText = await source(
      mixed(["Content-Type: text/plain\r\n\r\nSynthetic body", padding]),
    );
    expect(await process(smallText)).toMatchObject({ status: "complete", attachmentCount: 1 });
    const longLine = await source(
      mixed([
        "Content-Type: text/plain\r\n\r\nSynthetic body",
        `Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n${"QUJD".repeat(MIME_LIMITS.largeInputLineBytes / 4 + 1)}`,
        padding,
      ]),
    );
    expect(await process(longLine)).toMatchObject({ status: "blocked", code: "parser_limit" });
  });

  it("counts text parts in a large original before decoding them to strings", async () => {
    const padding = `Content-Type: application/octet-stream\r\n\r\n${"0123456789abcdef\r\n".repeat(MIME_LIMITS.largeInputBytes / 18)}`;
    const half = `${"a".repeat(98)}\r\n`.repeat(MIME_LIMITS.largeInputTextBytes / 200 + 1);
    // Each body alone is within every body bound; only the parser hook sees both.
    const alternative = `Content-Type: multipart/alternative; boundary="alt"\r\n\r\n--alt\r\nContent-Type: text/plain\r\n\r\n${half}\r\n--alt\r\nContent-Type: text/html\r\n\r\n${half}\r\n--alt--`;
    const twoBodies = await source(mixed([alternative, padding]));
    expect(await process(twoBodies)).toEqual({
      status: "complete",
      attachmentCount: 2,
      changed: true,
    });
    expect(await textParts(twoBodies.key)).toEqual([
      expect.objectContaining({ index: 0, mimeType: "text/html" }),
    ]);
    const stored = await row(twoBodies.key);
    expect(stored?.body_text_key).not.toBeNull();
    expect(stored?.body_html_key).toBeNull();
    const calendar = await source(
      mixed([
        "Content-Type: text/plain\r\n\r\nSynthetic body",
        `Content-Type: text/calendar\r\nContent-Disposition: attachment\r\n\r\n${half}${half}`,
        padding,
      ]),
    );
    expect(await process(calendar)).toMatchObject({ status: "blocked", code: "decoded_limit" });
    expect(
      (await env.MAIL_ARCHIVE.list({ prefix: `ingest/${day}/` })).objects.filter((object) =>
        object.key.includes(calendar.key.split("/")[2]!),
      ),
    ).toHaveLength(1);
  });

  it("keeps text parts as bytes when HTML conversion or JSON escapes outgrow the body", async () => {
    const quotes = new Uint8Array(1_500_000).fill(0x22);
    const header = encoder.encode(
      'Subject: Synthetic escapes\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="s"\r\n\r\n--s\r\nContent-Type: text/plain; charset=windows-1252\r\n\r\n',
    );
    const trailer = encoder.encode(
      "\r\n--s\r\nContent-Type: text/html\r\n\r\n<p>Synthetic</p>\r\n--s--\r\n",
    );
    const bytes = new Uint8Array(header.length + quotes.length + trailer.length);
    bytes.set(header);
    bytes.set(quotes, header.length);
    bytes.set(trailer, header.length + quotes.length);
    // Within the text budget, but the plain part becomes about 9 MB of escaped HTML.
    const escaped = await source(bytes);
    expect(await process(escaped)).toEqual({
      status: "complete",
      attachmentCount: 1,
      changed: true,
    });
    const [part] = await textParts(escaped.key);
    expect(part).toMatchObject({ index: 0, charset: "windows-1252", size: quotes.length });
    const stored = await row(escaped.key);
    expect(await (await env.MAIL_ARCHIVE.get(stored!.body_html_key!))!.text()).toBe(
      "<p>Synthetic</p>",
    );
  });

  it("keeps the full calendar budget when a message is parsed again", async () => {
    const quotes = '"'.repeat(1_500_000);
    const calendar = "c".repeat(1024 * 1024);
    // The escapes force a parse with a quarter of the text budget; the calendar part
    // is over that quarter but within the calendar budget.
    const input = await source(
      `Subject: Synthetic calendar retry\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="s"\r\n\r\n--s\r\nContent-Type: text/plain\r\n\r\n${quotes}\r\n--s\r\nContent-Type: text/html\r\n\r\n<p>Synthetic</p>\r\n--s\r\nContent-Type: text/calendar\r\nContent-Disposition: attachment\r\n\r\n${calendar}\r\n--s--\r\n`,
    );
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 2, changed: true });
    expect(await textParts(input.key)).toEqual([expect.objectContaining({ index: 0 })]);
  });

  it("keeps a small text part after the budget is spent by earlier parts", async () => {
    // The first part nearly spends the budget, so a small second part no longer fits,
    // while a smaller third part still does.
    const first = "x".repeat(2 * 1024 * 1024 - 100);
    const second = "q".repeat(200);
    const input = await source(
      `Subject: Synthetic cumulative\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="s"\r\n\r\n--s\r\nContent-Type: text/plain\r\n\r\n${first}\r\n--s\r\nContent-Type: text/plain; charset=iso-8859-1\r\n\r\n${second}\r\n--s\r\nContent-Type: text/plain\r\n\r\nSynthetic tail\r\n--s--\r\n`,
    );
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 1, changed: true });
    expect(await textParts(input.key)).toEqual([
      expect.objectContaining({ index: 0, charset: "iso-8859-1" }),
    ]);
    const stored = await row(input.key);
    const text = await (await env.MAIL_ARCHIVE.get(stored!.body_text_key!))!.text();
    expect(text.startsWith(first)).toBe(true);
    expect(text.slice(-40)).toContain("Synthetic tail");
    expect(text.includes("q")).toBe(false);
  });

  it("bounds JSON escape expansion before allocating the body JSON", async () => {
    const input = await source(
      `Subject: Synthetic JSON expansion\r\n\r\n${"\u0001".repeat(1_500_000)}`,
    );
    expect(await process(input)).toEqual({ status: "complete", attachmentCount: 1, changed: true });
    expect(await textParts(input.key)).toEqual([expect.objectContaining({ size: 1_500_001 })]);
    const stored = await row(input.key);
    expect(await (await env.MAIL_ARCHIVE.get(stored!.body_json_key!))!.json()).toEqual({
      text: null,
      html: null,
    });
  });

  it("rejects oversized selected metadata without saving body derivatives", async () => {
    const input = await source(`Subject: ${"s".repeat(MIME_LIMITS.fieldBytes + 1)}\r\n\r\nBody`);
    expect(await process(input)).toMatchObject({ status: "blocked", code: "metadata_limit" });
    expect((await env.MAIL_ARCHIVE.list()).objects).toHaveLength(1);
  });

  it("blocks oversized stored attachment records before saving any derivative", async () => {
    // Each record fits the field and the name-only list fits the metadata limit,
    // but adding the derivative key and digests pushes the stored list over it.
    const filename = "n".repeat(3300);
    const input = await source(
      mixed(
        Array.from(
          { length: 9 },
          (_, index) =>
            `Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="${filename}"\r\n\r\nSynthetic ${index}`,
        ),
      ),
    );
    expect(await process(input)).toEqual({
      status: "blocked",
      attachmentCount: 0,
      changed: true,
      code: "metadata_limit",
    });
    expect((await env.MAIL_ARCHIVE.list()).objects.map((object) => object.key)).toEqual([
      input.key,
    ]);
  });

  it("reports large headerless input as invalid MIME, not as a parser limit", async () => {
    const input = await source(
      `NOT A MIME MESSAGE\r\n\r\n${"a".repeat(MIME_LIMITS.headersBytes + 1024)}`,
    );
    expect(await process(input)).toEqual({
      status: "blocked",
      attachmentCount: 0,
      changed: true,
      code: "invalid_mime",
    });
  });

  it("blocks a conflicting derivative instead of overwriting its bytes", async () => {
    const input = await source();
    await process(input);
    const stored = await row(input.key);
    await env.MAIL_ARCHIVE.put(stored!.body_json_key!, "Different synthetic derivative");
    expect(await process(input)).toMatchObject({ status: "blocked", code: "derivative_conflict" });
    expect(await (await env.MAIL_ARCHIVE.get(stored!.body_json_key!))!.text()).toBe(
      "Different synthetic derivative",
    );
  });
});
