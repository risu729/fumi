import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildMailPreview,
  PREVIEW_LIMITS,
  repairMailPreviews,
} from "../src/processing/mail-preview.ts";
import { VERIFICATION_CODE_VERSION } from "../src/extraction/verification-code.ts";
import { objectPrefix } from "../src/shared/object-prefix.ts";
import { previewText } from "../src/shared/preview-text.ts";
import { SCAN_LIMITS } from "../src/shared/scan-schedule.ts";
import { insertSms } from "./synthetic-live-mail.ts";

// Synthetic live mail only.
async function object(text: string, kind: string) {
  const bytes = new TextEncoder().encode(text);
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
  const key = `synthetic/preview/${kind}/${sha256}`;
  await env.MAIL_ARCHIVE.put(key, bytes, { sha256 });
  return key;
}

async function insert(
  id: string,
  input: {
    subject: string;
    text?: string;
    html?: string;
    receivedAt?: string;
    sourceKind?: string;
  },
) {
  const rawKey = `ingest/2026-12-11/${id}/raw.eml`;
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES(?,'ingress-v1',?,?,?,?,'present','missing',?,0,0)`,
  )
    .bind(
      input.sourceKind ?? "email_routing",
      id,
      rawKey,
      `${rawKey}.receipt`,
      input.receivedAt ?? "2026-12-11T03:00:00.000Z",
      "a".repeat(64),
    )
    .run();
  await env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,body_text_key,body_html_key,manifest_key,updated_at)
    VALUES(?,'mime-v1',?,1,?,'complete',?,'[]',0,'synthetic/body-json',?,?,?,0)`)
    .bind(
      rawKey,
      "a".repeat(64),
      id,
      JSON.stringify({ subject: input.subject, from: { address: "sender@example.invalid" } }),
      input.text === undefined ? null : await object(input.text, "text"),
      input.html === undefined ? null : await object(input.html, "html"),
      `synthetic/manifest/${id}`,
    )
    .run();
  return rawKey;
}

async function row(rawKey: string) {
  return env.MAIL_CATALOG.prepare(
    "SELECT manifest_key,extractor_version,preview,code_value,code_display,code_expires_at,code_lifetime_stated FROM mail_previews WHERE raw_key=?",
  )
    .bind(rawKey)
    .first<Record<string, unknown>>();
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await env.MAIL_CATALOG.exec(
    "DELETE FROM mail_previews; DELETE FROM mail_extractions; DELETE FROM archive_sources; DELETE FROM sms_messages; DELETE FROM catalog_scans;",
  );
});

describe("mail previews", () => {
  it("builds the preview and code of a text mail and returns only a status", async () => {
    const rawKey = await insert("text", {
      subject: "Your Example sign-in code",
      text: "Hi,\r\n\r\n  Your verification code is 482913.\nIt expires in 10 minutes.",
    });
    expect(await buildMailPreview(env, rawKey, 1)).toEqual({ status: "built", changed: true });
    expect(await row(rawKey)).toEqual({
      manifest_key: "synthetic/manifest/text",
      extractor_version: 4,
      preview: "Hi, Your verification code is 482913. It expires in 10 minutes.",
      code_value: "482913",
      code_display: "482913",
      // Receipt plus the 10 minutes the mail states.
      code_expires_at: Date.parse("2026-12-11T03:10:00.000Z"),
      code_lifetime_stated: 1,
    });
    expect(await buildMailPreview(env, rawKey, 2)).toEqual({ status: "current", changed: false });
  });

  it("reads HTML-only mail through its text", async () => {
    const rawKey = await insert("html", {
      subject: "ログインに必要な認証コード",
      html: "<html><head><style>p{}</style></head><body><p>認証コード</p><p>L-518204</p></body></html>",
    });
    await buildMailPreview(env, rawKey, 1);
    expect(await row(rawKey)).toMatchObject({
      preview: "認証コード L-518204",
      code_value: "518204",
      code_display: "L-518204",
      // No lifetime stated: receipt plus 30 minutes.
      code_expires_at: Date.parse("2026-12-11T03:30:00.000Z"),
      code_lifetime_stated: 0,
    });
  });

  it("does not give a quoted Japanese password a fresh lifetime on an HTML-only reply", async () => {
    const digits = "07".repeat(4);
    const rawKey = await insert("quoted", {
      subject: "Re: ワンタイムパスワードのお知らせ",
      html: `<p>Thanks</p><div class="gmail_attr">On Tuesday, Alex wrote:</div>
        <blockquote class="gmail_quote"><p>サンプル商店</p><p>パスワード：${digits}</p></blockquote>`,
    });
    await buildMailPreview(env, rawKey, 1);
    expect(await row(rawKey)).toMatchObject({
      preview: expect.stringContaining(digits),
      code_value: null,
      code_display: null,
      code_expires_at: null,
    });
  });

  it("stores no code for ordinary mail and skips other sources", async () => {
    const rawKey = await insert("plain", {
      subject: "Weekly digest",
      text: "Order 123456 shipped.",
    });
    await buildMailPreview(env, rawKey, 1);
    expect(await row(rawKey)).toMatchObject({ code_value: null, code_display: null });
    const imported = await insert("import", {
      subject: "Your verification code",
      text: "Code: 482913",
      sourceKind: "gmail",
    });
    expect(await buildMailPreview(env, imported, 1)).toEqual({ status: "skipped", changed: false });
    expect(await row(imported)).toBeNull();
  });

  it("rebuilds a row after the extraction changes", async () => {
    const rawKey = await insert("changed", { subject: "Hello", text: "First text" });
    await buildMailPreview(env, rawKey, 1);
    const key = await object("認証コード：654321", "text");
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET manifest_key='synthetic/manifest/changed-2',body_text_key=? WHERE raw_key=?",
    )
      .bind(key, rawKey)
      .run();
    const result = await repairMailPreviews(env, 10, true);
    expect(result).toMatchObject({ selected: 1, built: 1, deferred: 0 });
    expect(await row(rawKey)).toMatchObject({
      manifest_key: "synthetic/manifest/changed-2",
      code_value: "654321",
    });
  });

  it("fills missing rows since the approved date, newest first, and then scans only new sources", async () => {
    const old = await insert("old", {
      subject: "Old",
      text: "Before the backfill window",
      receivedAt: "2026-11-10T23:59:59.000Z",
    });
    const first = await insert("first", {
      subject: "First",
      text: "One",
      receivedAt: "2026-11-11T00:00:00.000Z",
    });
    const now = Date.parse("2026-12-11T04:00:00.000Z");
    expect(await repairMailPreviews(env, now, true)).toMatchObject({
      selected: 1,
      built: 1,
      full: true,
    });
    expect(await row(old)).toBeNull();
    expect(await row(first)).not.toBeNull();
    const later = await insert("later", { subject: "Later", text: "Two" });
    expect(await repairMailPreviews(env, now + 1, true)).toMatchObject({
      selected: 1,
      built: 1,
      full: false,
    });
    expect(await row(later)).not.toBeNull();
    expect(await repairMailPreviews(env, now + 2, true)).toMatchObject({
      selected: 0,
      full: false,
    });
    expect(await repairMailPreviews(env, now + SCAN_LIMITS.fullIntervalMs + 3, true)).toMatchObject(
      {
        selected: 0,
        full: true,
      },
    );
  });

  it("stores a missing body object as a row without a preview and closes the scan", async () => {
    const rawKey = await insert("missing", { subject: "Your verification code", text: "Gone" });
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET body_text_key='synthetic/preview/text/absent' WHERE raw_key=?",
    )
      .bind(rawKey)
      .run();
    expect(await buildMailPreview(env, rawKey, 1)).toEqual({ status: "missing", changed: true });
    expect(await row(rawKey)).toMatchObject({ preview: null, code_value: null });
    await env.MAIL_CATALOG.exec("DELETE FROM mail_previews");
    expect(await repairMailPreviews(env, 1, true)).toMatchObject({
      selected: 1,
      missing: 1,
      deferred: 0,
      full: true,
    });
    expect(await repairMailPreviews(env, 2, true)).toMatchObject({ selected: 0, full: false });
  });

  it("keeps the scan open after a transient error", async () => {
    await insert("transient", { subject: "Hello", text: "Text" });
    const bucket = {
      get: () => Promise.reject(new Error("synthetic outage")),
    } as unknown as R2Bucket;
    expect(await repairMailPreviews({ ...env, MAIL_ARCHIVE: bucket }, 1, true)).toMatchObject({
      selected: 1,
      deferred: 1,
      full: true,
    });
    expect(await repairMailPreviews(env, 2, true)).toMatchObject({
      selected: 1,
      built: 1,
      full: true,
    });
    expect(await repairMailPreviews(env, 3, true)).toMatchObject({ full: false });
  });

  it("keeps the scan open while a pass fills its whole limit", async () => {
    for (let index = 0; index < 51; index += 1)
      // oxlint-disable-next-line no-await-in-loop -- Sequential synthetic inserts.
      await insert(`bulk-${index}`, { subject: "Hello", text: `Text ${index}` });
    expect(await repairMailPreviews(env, 1, true)).toMatchObject({ selected: 50, full: true });
    expect(await repairMailPreviews(env, 2, true)).toMatchObject({ selected: 1, full: true });
    expect(await repairMailPreviews(env, 3, true)).toMatchObject({ selected: 0, full: false });
  });

  it("rebuilds rows of older patterns only for the last 7 days and restarts on a new version", async () => {
    const now = Date.parse("2026-12-11T04:00:00.000Z");
    const digits = "07".repeat(4);
    const recent = await insert("recent", {
      subject: "ワンタイムパスワードのお知らせ",
      text: `サンプル商店\nパスワード：${digits}\n有効期限は10分です`,
      receivedAt: "2026-12-05T00:00:00.000Z",
    });
    const older = await insert("older", {
      subject: "Hello",
      text: "Older",
      receivedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(await repairMailPreviews(env, now, true)).toMatchObject({ built: 2 });
    await env.MAIL_CATALOG.exec(
      "UPDATE mail_previews SET extractor_version=2, code_value=NULL, code_display=NULL, code_expires_at=NULL, code_lifetime_stated=NULL, updated_at=0; UPDATE catalog_scans SET fingerprint='v2' WHERE name='mail_previews';",
    );
    // The changed fingerprint opens a full pass at once.
    expect(await repairMailPreviews(env, now + 1, true)).toMatchObject({
      selected: 1,
      built: 1,
      full: true,
    });
    expect(await row(recent)).toMatchObject({
      extractor_version: 4,
      code_value: digits,
      code_display: digits,
      code_expires_at: Date.parse("2026-12-05T00:10:00.000Z"),
      code_lifetime_stated: 1,
    });
    expect(await row(older)).toMatchObject({ extractor_version: 2 });
  });

  it("fills the rows of stored SMS, and rebuilds those of older patterns for the last 7 days", async () => {
    const now = Date.parse("2026-12-11T04:00:00.000Z");
    const digits = "07".repeat(3);
    const body = `Synthetic 認証コード：${digits}\n有効期限は10分です`;
    const [recent, older] = await insertSms(env.MAIL_CATALOG, [
      { at: "2026-12-05T00:00:00.000Z", body },
      { at: "2026-12-01T00:00:00.000Z", body: "あ".repeat(400) },
    ]);
    await env.MAIL_CATALOG.exec("DELETE FROM mail_previews");
    const mail = await insert("beside", { subject: "Hello", text: "Mail text" });
    expect(await repairMailPreviews(env, now, true)).toMatchObject({ built: 1, sms: 2 });
    expect(await row(mail)).toMatchObject({ preview: "Mail text" });
    expect(await row(recent!.rawKey)).toEqual({
      manifest_key: "sms-v1",
      extractor_version: VERIFICATION_CODE_VERSION,
      preview: `Synthetic 認証コード：${digits} 有効期限は10分です`,
      code_value: digits,
      code_display: digits,
      code_expires_at: Date.parse("2026-12-05T00:10:00.000Z"),
      code_lifetime_stated: 1,
    });
    // An SMS's row shows two lines, more than a mail's.
    expect(await row(older!.rawKey)).toMatchObject({ preview: "あ".repeat(300), code_value: null });
    // The rows are current, so neither kind of pass writes them again.
    for (const at of [now + 1, now + SCAN_LIMITS.fullIntervalMs + 2])
      // oxlint-disable-next-line no-await-in-loop -- One pass after the other.
      expect(await repairMailPreviews(env, at, true)).toMatchObject({ built: 0, sms: 0 });
    await env.MAIL_CATALOG.exec(
      "UPDATE mail_previews SET extractor_version=2,preview='Synthetic old'; UPDATE catalog_scans SET fingerprint='v2' WHERE name='mail_previews';",
    );
    expect(await repairMailPreviews(env, now + 2, true)).toMatchObject({ sms: 1 });
    expect(await row(recent!.rawKey)).toMatchObject({ code_value: digits });
    expect(await row(older!.rawKey)).toMatchObject({ preview: "Synthetic old" });
    // One that an older Worker stores between full passes is found by the next pass.
    const [later] = await insertSms(env.MAIL_CATALOG, [
      { at: "2026-12-11T03:59:00.000Z", body: "Synthetic later" },
    ]);
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_previews WHERE raw_key=?")
      .bind(later!.rawKey)
      .run();
    expect(await repairMailPreviews(env, now + 3, true)).toMatchObject({ sms: 1, full: false });
    expect(await row(later!.rawKey)).toMatchObject({ preview: "Synthetic later" });
  });

  it("reads the sources of one kind in a full pass, and only the new ones between", async () => {
    await insertSms(env.MAIL_CATALOG, [{ at: "2026-12-05T00:00:00.000Z" }]);
    await insert("imported", { subject: "Hello", text: "Text", sourceKind: "gmail" });
    const plans = async (now: number) => {
      const made: string[][] = [];
      const catalog: D1Database = Object.assign(Object.create(env.MAIL_CATALOG) as D1Database, {
        batch: (statements: D1PreparedStatement[]) => env.MAIL_CATALOG.batch(statements),
        withSession: (...args: []) => env.MAIL_CATALOG.withSession(...args),
        prepare(sql: string): unknown {
          const statement: D1PreparedStatement = env.MAIL_CATALOG.prepare(sql);
          if (!/^SELECT[^]*INDEXED BY|^SELECT[^]*\+s\.source_kind/.test(sql)) return statement;
          return {
            bind: (...values: unknown[]) => ({
              all: async () => {
                const { results } = await env.MAIL_CATALOG.prepare(`EXPLAIN QUERY PLAN ${sql}`)
                  .bind(...values)
                  .all<{ detail: string }>();
                made.push(results.map(({ detail }) => detail));
                return statement.bind(...values).all();
              },
            }),
          };
        },
      });
      await repairMailPreviews({ ...env, MAIL_CATALOG: catalog }, now, true);
      return made.map((details) => details.find((detail) => / s /.test(`${detail} `)));
    };
    const index = expect.stringContaining("USING INDEX archive_sources_search_kind_order");
    expect(await plans(1)).toEqual([index, index]);
    const window = expect.stringContaining("USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)");
    expect(await plans(2)).toEqual([window, window]);
  });

  it("skips extractions that are not current", async () => {
    const missingRaw = await insert("raw-missing", { subject: "Hello", text: "Text" });
    const otherDigest = await insert("raw-changed", { subject: "Hello", text: "Text" });
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_state='missing' WHERE raw_key=?")
      .bind(missingRaw)
      .run();
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_sha256=? WHERE raw_key=?")
      .bind("b".repeat(64), otherDigest)
      .run();
    expect(await buildMailPreview(env, missingRaw, 1)).toEqual({
      status: "skipped",
      changed: false,
    });
    expect(await buildMailPreview(env, otherDigest, 1)).toEqual({
      status: "skipped",
      changed: false,
    });
    expect(await repairMailPreviews(env, 1, true)).toMatchObject({ selected: 0 });
  });

  it("writes nothing when the extraction changes while the body is read", async () => {
    const rawKey = await insert("race", { subject: "Hello", text: "Text" });
    const bucket = {
      get: async (key: string, options: R2GetOptions) => {
        await env.MAIL_CATALOG.prepare(
          "UPDATE mail_extractions SET manifest_key='synthetic/manifest/race-2' WHERE raw_key=?",
        )
          .bind(rawKey)
          .run();
        return env.MAIL_ARCHIVE.get(key, options);
      },
    } as unknown as R2Bucket;
    expect(await buildMailPreview({ ...env, MAIL_ARCHIVE: bucket }, rawKey, 1)).toEqual({
      status: "unchanged",
      changed: false,
    });
    expect(await row(rawKey)).toBeNull();
  });

  it("reads an empty part as empty text when its range is refused", async () => {
    const key = await object("", "text");
    const bucket = {
      get: () => Promise.reject(new Error("synthetic range not satisfiable")),
      head: (name: string) => env.MAIL_ARCHIVE.head(name),
    } as unknown as R2Bucket;
    expect(await objectPrefix(bucket, key, 10)).toEqual({ text: "", truncated: false });
    const other = await object("x", "text");
    await expect(objectPrefix(bucket, other, 10)).rejects.toThrow("synthetic range");
  });

  it("reads a prefix of a long object without a cut character", async () => {
    const key = await object("aあい", "text");
    expect(await objectPrefix(env.MAIL_ARCHIVE, key, 5)).toEqual({ text: "aあ", truncated: true });
    expect(await objectPrefix(env.MAIL_ARCHIVE, key, 7)).toEqual({
      text: "aあい",
      truncated: false,
    });
    const long = await insert("long", {
      subject: "Hello",
      text: `${"あ".repeat(8000)}`,
    });
    expect(await buildMailPreview(env, long, 1)).toEqual({ status: "built", changed: true });
    expect(await row(long)).toMatchObject({ preview: "あ".repeat(160) });
  });

  it("cuts the preview by characters, not UTF-16 units", () => {
    expect(previewText("😀".repeat(200), PREVIEW_LIMITS.characters)).toBe("😀".repeat(160));
    expect(previewText("  a\n\n b\t c ", PREVIEW_LIMITS.characters)).toBe("a b c");
  });
});
