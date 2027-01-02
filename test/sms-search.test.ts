import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { dispatchMailTool } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import { repairContentSearch, searchMailContent } from "../src/search/content-search.ts";
import { chunks } from "../src/search/search-text.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { insertSms } from "./synthetic-live-mail.ts";

// SMS in the content index of mail, kept there by the triggers of migration 0090 (#788).
// Synthetic text only; each test searches a phrase of its own.

const db = env.MAIL_CATALOG;
const reader: MailPrincipal = {
  id: "synthetic-reader",
  scopes: ["mail:read", "mail:state"],
  fromAddresses: [],
};
const base = "https://mail.example.invalid";
const context = () => ({ ...env, EMAIL: { send: vi.fn() } }) as unknown as McpEnvironment;

const search = (query: string, filters?: string, options?: { sms?: boolean }) =>
  searchMailContent(env, reader, { query, filters }, base, options);
const found = async (query: string, filters?: string) =>
  (await search(query, filters)).matches.map((match) => match.message_id);
const entries = (rawKey: string) =>
  db
    .prepare("SELECT part,ordinal,text FROM mail_search_chunks WHERE raw_key=? ORDER BY ordinal")
    .bind(rawKey)
    .all<{ part: string; ordinal: number; text: string }>()
    .then(({ results }) => results);

const at = "2026-12-20T03:00:00.000Z";
/** Longer than one chunk, and each part of it is found once. */
const long = Array.from({ length: 1600 }, (_, index) => `語${index};`).join("");
let before: { id: string; rawKey: string }[];

beforeAll(async () => {
  // SMS stored before the migration, then the migration.
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((migration) => migration.name < "0090"),
  );
  before = await insertSms(db, [
    { at: "2026-12-10T00:00:00.000Z", body: "Synthetic backfill, newer" },
    { at: "2026-12-09T00:00:00.000Z", body: "Synthetic backfill, older" },
    { at: "2026-12-08T00:00:00.000Z", body: long },
    { at: "2026-12-07T00:00:00.000Z", body: "" },
    { at: "2026-12-10T00:00:00.500Z", body: "Synthetic same second" },
  ]);
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
});

describe("SMS in the content search", () => {
  it("indexes the SMS stored before the migration, newest match first", async () => {
    expect(await found("BACKFILL")).toEqual([before[0]!.id, before[1]!.id]);
    expect(await entries(before[3]!.rawKey)).toEqual([]);
  });

  it("gives the chunks IDs by time, before and after the migration", async () => {
    const ids = async (rawKey: string) =>
      (
        await db
          .prepare("SELECT id FROM mail_search_chunks WHERE raw_key=? ORDER BY ordinal")
          .bind(rawKey)
          .all<{ id: number }>()
      ).results.map(({ id }) => id);
    const second = (time: string) => (Date.parse(time) / 1000) * 1024;
    const newest = second("2026-12-10T00:00:00.000Z");
    expect(await ids(before[0]!.rawKey)).toEqual([newest]);
    expect(await ids(before[4]!.rawKey)).toEqual([newest + 1]);
    const first = second("2026-12-08T00:00:00.000Z");
    const cut = await ids(before[2]!.rawKey);
    expect(cut).toEqual(cut.map((_, ordinal) => first + ordinal));
    const [later] = await insertSms(db, [
      { at: "2026-12-10T00:00:00.900Z", body: "Synthetic same second, later" },
    ]);
    expect(await ids(later!.rawKey)).toEqual([newest + 2]);
  });

  it("stores an SMS of a second whose IDs are all taken", async () => {
    const full = "2026-11-10T00:00:00.000Z";
    const [sms] = await insertSms(db, [{ at: full, body: "Synthetic full second" }]);
    const next = (Date.parse(full) / 1000 + 1) * 1024;
    await db.batch([
      db.prepare("UPDATE mail_search_chunks SET id=? WHERE raw_key=?").bind(next - 1, sms!.rawKey),
      db
        .prepare(
          "INSERT INTO mail_search_chunks(id,raw_key,part,ordinal,text,sha256) VALUES(?,?,'body',9,'taken','')",
        )
        .bind(next, sms!.rawKey),
    ]);
    const [stored] = await insertSms(db, [{ at: full, body: "Synthetic overflow" }]);
    expect(await entries(stored!.rawKey)).toEqual([]);
  });

  it("returns an SMS by its own ID, with the hash that read_sms returns", async () => {
    const [sms] = await insertSms(db, [{ at, body: "合成の確認コードは Needle です" }]);
    const page = await dispatchMailTool(
      "search_mail_content",
      { query: "の確認コードは needle" },
      context(),
      reader,
      base,
    );
    const read = (await dispatchMailTool(
      "read_sms",
      { sms_id: sms!.id },
      context(),
      reader,
      base,
    )) as { raw_sha256: string };
    expect(page).toMatchObject({
      matches: [
        {
          message_id: sms!.id,
          web_url: `${base}/sms/${sms!.id}`,
          group_id: null,
          excerpt: "合成の確認コードは Needle です",
          citation: {
            part: "body",
            chunk: 0,
            representation: "original_text",
            raw_sha256: read.raw_sha256,
          },
          coverage: { version: "sms-v1", omitted: [], chunks: 1 },
        },
      ],
      next_page_token: null,
    });
  });

  it("cuts a long SMS as mail is cut, before and after the migration", async () => {
    const [sms] = await insertSms(db, [{ at, body: long }]);
    const expected = chunks(long, "body", "").map(({ part, ordinal, text }) => ({
      part,
      ordinal,
      text,
    }));
    expect(expected.length).toBeGreaterThan(2);
    expect(await entries(sms!.rawKey)).toEqual(expected);
    expect(await entries(before[2]!.rawKey)).toEqual(expected);
    // The longest text the ingest accepts is held whole.
    const [longest] = await insertSms(db, [{ at, body: `${"x".repeat(16_380)}tail` }]);
    expect((await entries(longest!.rawKey)).at(-1)!.text).toMatch(/x{200}tail$/);
    expect(await found("xtail")).toEqual([longest!.id]);
  });

  it("applies the filters that SMS have and leaves SMS out of the others", async () => {
    const [done, fresh] = await insertSms(db, [
      { at, body: "Synthetic filter one" },
      { at: "2026-12-21T03:00:00.000Z", body: "Synthetic filter two" },
    ]);
    await db
      .prepare("INSERT OR REPLACE INTO mail_state_start(id,start_at) VALUES(1,?)")
      .bind("2026-12-01T00:00:00.000Z")
      .run();
    await dispatchMailTool(
      "set_mail_state",
      { ids: [done!.id], state: "kept", actor: "synthetic" },
      context(),
      reader,
      base,
    );
    expect(await found("synthetic filter", "is:kept")).toEqual([done!.id]);
    expect(await found("synthetic filter", "is:new")).toEqual([fresh!.id]);
    expect(await found("synthetic filter", "is:todo")).toEqual([fresh!.id, done!.id]);
    expect(await found("synthetic filter", "-is:spam")).toEqual([fresh!.id, done!.id]);
    expect(await found("synthetic filter", "after:2026-12-21")).toEqual([fresh!.id]);
    expect(await found("synthetic filter", "outcome:none")).toEqual([fresh!.id, done!.id]);
    expect(await found("synthetic filter", "-outcome:none")).toEqual([]);
    for (const mailOnly of [
      "in:inbox",
      "in:sent",
      "from:81",
      "to:synthetic",
      "subject:synthetic",
      "has:attachment",
      "rfc822msgid:synthetic@example.invalid",
    ])
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      expect(await found("synthetic filter", mailOnly)).toEqual([]);
    // The metadata search stays one of mail.
    for (const query of ["is:todo", "is:kept", "outcome:none"]) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const mail = await dispatchMailTool("search_emails", { query }, context(), reader, base);
      expect(mail).toMatchObject({ emails: [] });
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const ids = await dispatchMailTool("search_email_ids", { query }, context(), reader, base);
      expect(ids).toMatchObject({ message_ids: [] });
    }
  });

  it("leaves SMS out for a caller that cannot show them", async () => {
    await insertSms(db, [{ at, body: "Synthetic mail only" }]);
    const all = await search("synthetic mail only");
    expect(all.matches).toHaveLength(1);
    expect(all.coverage.sms_searched).toBe(true);
    const mail = await search("synthetic mail only", "", { sms: false });
    expect(mail.matches).toEqual([]);
    expect(mail.coverage.sms_searched).toBe(false);
  });

  it("leaves out an SMS whose original is missing", async () => {
    const [sms] = await insertSms(db, [{ at, body: "Synthetic missing original" }]);
    expect(await found("missing original")).toEqual([sms!.id]);
    await db
      .prepare("UPDATE archive_sources SET raw_state='missing' WHERE raw_key=?")
      .bind(sms!.rawKey)
      .run();
    expect(await found("missing original")).toEqual([]);
  });

  it("drops the entry with the SMS and keeps SMS out of the counts of mail", async () => {
    const [sms] = await insertSms(db, [{ at, body: "Synthetic removal" }]);
    expect(await found("synthetic removal")).toEqual([sms!.id]);
    expect((await search("synthetic removal")).coverage).toMatchObject({
      extracted_messages: 0,
      indexed_messages: 0,
    });
    await db.prepare("DELETE FROM sms_messages WHERE raw_key=?").bind(sms!.rawKey).run();
    expect(await entries(sms!.rawKey)).toEqual([]);
    expect(await found("synthetic removal")).toEqual([]);
    // The scheduled repair has nothing to do for it, and forgets it.
    expect(await repairContentSearch(env, Date.now(), true)).toEqual({ indexed: 0, deferred: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM mail_search_pending").first("n")).toBe(0);
  });
});
