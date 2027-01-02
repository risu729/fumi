import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchMailTool } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import { searchMail } from "../src/search/mail-search.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { clearMail, insertMail, insertSms } from "./synthetic-live-mail.ts";

// search_messages puts received mail, fumi's own sends and SMS in one order of time.
const reader: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };
const db = env.MAIL_CATALOG;
const day = (n: number, time = "00:00:00.000") => `2026-11-${String(n).padStart(2, "0")}T${time}Z`;

interface Page {
  message_ids: string[];
  next_page_token: string | null;
  coverage: Record<string, unknown>;
}
const search = async (args: Record<string, unknown> = {}) =>
  (await dispatchMailTool(
    "search_messages",
    { format: "ids", ...args },
    env as unknown as McpEnvironment,
    reader,
    "https://fumi.example.invalid",
  )) as unknown as Page;
const found = async (query: string, args: Record<string, unknown> = {}) =>
  (await search({ query, ...args })).message_ids;

async function send(id: string, at: string) {
  await db.batch([
    db
      .prepare(
        `INSERT INTO outbound_operations(operation_id,principal_id,idempotency_key,input_hash,input_key,receipt_key,from_address,state,created_at,updated_at,subject,attachment_count)
         VALUES(?1,'synthetic',?1,'synthetic',?1,?1,'owner@example.invalid','accepted',?2,0,'Synthetic send',0)`,
      )
      .bind(id, Date.parse(at)),
    db
      .prepare(
        "INSERT INTO outbound_recipients(operation_id,address,kind,state) VALUES(?,'to@example.invalid','to','delivered')",
      )
      .bind(id),
  ]);
  return `sent_${id}`;
}

beforeAll(async () => applyD1Migrations(db, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await clearMail(db);
  await db.exec("DELETE FROM outbound_recipients; DELETE FROM outbound_operations;");
});

describe("search_messages over mail, sends and SMS", () => {
  async function seed() {
    await insertMail(db, "one", { receivedAt: day(1) });
    const [two, four] = await insertSms(db, [
      { at: day(2), sender: "SyntheticBank", line: "+817000000001" },
      { at: day(4), sender: "+81000000009" },
    ]);
    const three = await send("three", day(3));
    await insertMail(db, "five", { receivedAt: day(5), sourceKind: "gmail" });
    return ["mail_five", four!.id, three, two!.id, "mail_one"];
  }

  it("returns all three without a query, newest first, page by page", async () => {
    const all = await seed();
    const whole = await search();
    expect(whole).toMatchObject({
      message_ids: all,
      next_page_token: null,
      coverage: { sms_searched: true, sent_operations: { searched: true } },
    });
    for (const max_results of [1, 2, 3]) {
      const seen: string[] = [];
      let next_page_token: string | null = null;
      do {
        // oxlint-disable-next-line no-await-in-loop -- Pages are sequential.
        const page: Page = await search({
          max_results,
          ...(next_page_token ? { next_page_token } : {}),
        });
        expect(page.message_ids.length).toBeLessThanOrEqual(max_results);
        seen.push(...page.message_ids);
        ({ next_page_token } = page);
      } while (next_page_token);
      expect(seen).toEqual(all);
    }
  });

  it("loses and repeats none of several messages of one time", async () => {
    const at = day(10);
    const sms = await insertSms(db, [{ at }, { at }, { at }]);
    for (const id of ["a", "b", "c"])
      // oxlint-disable-next-line no-await-in-loop -- Sequential synthetic fixtures.
      await insertMail(db, id, { receivedAt: at });
    const sends = [await send("a", at), await send("b", at)];
    const all = [...sms.map(({ id }) => id), "mail_a", "mail_b", "mail_c", ...sends]
      .toSorted()
      .toReversed();
    const seen: string[] = [];
    let token: string | null = null;
    do {
      // oxlint-disable-next-line no-await-in-loop -- Pages are sequential.
      const page: Page = await search({
        max_results: 3,
        ...(token ? { next_page_token: token } : {}),
      });
      seen.push(...page.message_ids);
      token = page.next_page_token;
    } while (token);
    expect(seen).toEqual(all);
  });

  it("narrows by channel, and by time to the millisecond in any offset", async () => {
    const [five, four, three, two, one] = await seed();
    expect(await found("channel:sms")).toEqual([four, two]);
    expect(await found("channel:mail")).toEqual([five, three, one]);
    expect(await found("channel:mail channel:sms")).toEqual([]);
    expect(await found("after:2026-11-02 before:2026-11-04")).toEqual([three, two]);
    // after: takes its own instant in, before: leaves it out.
    expect(await found("after:2026-11-03T09:00+09:00 before:2026-11-04T09:00:00+09:00")).toEqual([
      three,
    ]);
    expect(await found("after:2026-11-03T00:00:00.001Z")).toEqual([five, four]);
    await expect(search({ query: "channel:fax" })).rejects.toMatchObject({
      code: "unsupported_query",
    });
    for (const query of [
      "after:2026-11-03T09:00",
      "after:2026-11-31",
      "before:2026-11-03T24:00Z",
      "before:2026-11-03 09:00",
    ])
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      await expect(search({ query })).rejects.toMatchObject({
        code: expect.stringMatching(/^(?:invalid_search_date|unsupported_query)$/),
      });
  });

  it("reads the fields of an SMS for from: and to:, and leaves SMS out where it has none", async () => {
    const [five, , three, two] = await seed();
    expect(await found("from:syntheticbank")).toEqual([two]);
    expect(await found("to:+81700")).toEqual([two]);
    expect(await found("from:owner@example.invalid")).toEqual([three]);
    for (const query of ["subject:Synthetic", "in:sent", "in:inbox", "has:attachment"])
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      expect((await search({ query })).coverage["sms_searched"]).toBe(false);
    // Naming where mail is stored asks for stored mail.
    for (const args of [{ archive_source: "gmail" }, { label_ids: [], archive_source: "gmail" }])
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      expect((await search(args)).message_ids).toEqual([five]);
  });

  it("finds the mail whose link still waits, and only while its extraction is the same", async () => {
    await insertMail(db, "waiting", { receivedAt: day(1) });
    await insertMail(db, "fetched", { receivedAt: day(2) });
    await insertMail(db, "web-page", { receivedAt: day(3) });
    const link = (id: string, state: string) =>
      db
        .prepare(
          `INSERT INTO mail_link_downloads(raw_key,link_index,url,state,created_at)
           SELECT raw_key,0,'https://files.example.com/a',?,0 FROM archive_sources WHERE external_id=?`,
        )
        .bind(state, id);
    await db.batch([
      link("waiting", "pending_login"),
      link("fetched", "pending"),
      link("web-page", "pending_html"),
    ]);
    expect(await found("has:pending_download")).toEqual(["mail_web-page", "mail_waiting"]);
    expect(await found("has:pending_download before:2026-11-02")).toEqual(["mail_waiting"]);
    await db.exec(
      "UPDATE mail_extractions SET raw_sha256='other' WHERE raw_key IN (SELECT raw_key FROM archive_sources WHERE external_id='waiting')",
    );
    expect(await found("has:pending_download")).toEqual(["mail_web-page"]);
  });

  it("keeps SMS out of the search of the web client, and its page tokens apart", async () => {
    await seed();
    const mail = await searchMail(env, reader, { max_results: 1 });
    expect(mail.emails.map(({ id }) => id)).toEqual(["mail_five"]);
    expect(mail.coverage).not.toHaveProperty("sms_searched");
    expect((await searchMail(env, reader, {})).emails.map(({ id }) => id)).toEqual([
      "mail_five",
      "sent_three",
      "mail_one",
    ]);
    await expect(
      search({ max_results: 1, next_page_token: mail.next_page_token }),
    ).rejects.toMatchObject({ code: "page_query_mismatch" });
    await expect(searchMail(env, reader, { query: "channel:sms" })).rejects.toMatchObject({
      code: "unsupported_query",
    });
  });
});
