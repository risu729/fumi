// The inbox list as it reads `mail_list_items`: the query plans of every filter, and its
// rows beside those read from the tables that own the values. Synthetic rows only.
import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { freshMailListItems, repairMailListItems } from "../src/mail/mail-list-items.ts";
import { readMailRows } from "../src/mail/mail-list-rows.ts";
import { listFilterSql } from "../src/search/query-parser.ts";
import type { MailReadEnvironment } from "../src/shared/mail-record.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { countProcessingLiveMail, listItems } from "../src/web/mail-queries.ts";
import { webMail } from "../src/web/web-mail.ts";
import { searchMail, searchMessages } from "../src/search/mail-search.ts";
import {
  clearMail,
  insertMail,
  insertManyMail,
  insertOutcome,
  insertSms,
} from "./synthetic-live-mail.ts";

const reader: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };
const SHA = "a".repeat(64);
const PLACE = { time: "2026-12-01T00:00:00.000Z", id: "mail_synthetic" };
/** The mail of a page, as the list shows it. */
const listedMail = async () =>
  (await listItems(env, reader, { limit: 10 })).flatMap((item) =>
    "mail" in item ? [item.mail] : [],
  );

beforeAll(() => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(() => clearMail(env.MAIL_CATALOG));

/** The query plan of the last statement `read` prepares; the lists get no rows. */
async function planOf(read: (environment: MailReadEnvironment) => Promise<unknown>) {
  let plan: string[] = [];
  const explained = (sql: string) => {
    const statement = (values: unknown[]) => {
      const all = async () => {
        const { results } = await env.MAIL_CATALOG.prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...values)
          .all<{ detail: string }>();
        plan = results.map((row) => row.detail);
        return { results: [] };
      };
      const first = async () => {
        await all();
        return env.MAIL_CATALOG.prepare(sql)
          .bind(...values)
          .first();
      };
      return { all, first };
    };
    return { ...statement([]), bind: (...values: unknown[]) => statement(values) };
  };
  const catalog = { prepare: explained, withSession: () => ({ prepare: explained }) };
  await read({ ...env, MAIL_CATALOG: catalog } as unknown as MailReadEnvironment);
  expect(plan.length).toBeGreaterThan(0);
  return plan;
}

describe("query plans of the inbox list", () => {
  const ORDER = "mail_list_items_order";
  const TIME = "mail_list_items_time";
  const STATE = "mail_list_items_state";
  const OUTCOME = "mail_list_items_outcome";
  const SIGN_IN =
    "SEARCH sl USING INDEX sqlite_autoindex_mail_sign_in_links_1 (raw_key=?) LEFT-JOIN";
  const START = "SEARCH mail_state_start USING INTEGER PRIMARY KEY (rowid=?)";
  // What a plan may name beside the walk of the items. `is:done` also looks up the other
  // copies of each done mail.
  const COPIES = [
    "SEARCH a USING INDEX sqlite_autoindex_mail_identity_1 (raw_key=?)",
    "SEARCH b USING INDEX mail_identity_group (group_id=?)",
    "SEARCH other USING INDEX sqlite_autoindex_mail_list_items_1 (raw_key=?)",
  ];

  it.each([
    ["", TIME],
    ["is:kept", STATE],
    ["is:new", STATE],
    ["is:done", STATE, COPIES],
    ["is:new,done", TIME, COPIES],
    ["is:kept,done", TIME, COPIES],
    ["is:unmarked", TIME],
    ["is:spam", TIME],
    ["outcome:owner", OUTCOME],
    ["outcome:left,ignored", TIME],
    ["outcome:none", TIME],
    ["-outcome:notified", TIME],
  ])("reads %j from one index in the order of the list", async (query, index, extra = []) => {
    const { where } = listFilterSql(query)!;
    for (const kind of ["all", "mail", "sms"] as const)
      for (const place of [{}, { before: PLACE }, { after: PLACE }]) {
        // oxlint-disable-next-line no-await-in-loop -- Nine statements in turn.
        const plan = await planOf((environment) =>
          listItems(environment, reader, { limit: 51, kind, where, ...place }),
        );
        const steps = plan.filter((step) => !/SUBQUERY/.test(step));
        // The walk of the items comes first and needs no sort; the rest are lookups by key.
        // SMS alone are few, and walked by themselves whatever the filter.
        const walked = kind === "sms" ? ORDER : index;
        expect([kind, steps[0]]).toEqual([
          kind,
          expect.stringMatching(new RegExp(`^(SEARCH|SCAN) li USING INDEX ${walked}\\b`)),
        ]);
        expect([SIGN_IN, START, ...extra]).toEqual(expect.arrayContaining(steps.slice(1)));
        if (query === "" && "before" in place) expect(steps[0]).toContain("<expr><?");
        if (query === "" && "after" in place) expect(steps[0]).toContain("<expr>>?");
        // A filter with an index reads the matching items alone.
        if (walked === STATE || walked === OUTCOME)
          expect(steps[0]).toMatch(/\((stored_state|outcome)=\?/);
      }
  });

  it("finds what is to do, a few items among thousands, by the index of the state", async () => {
    const { where } = listFilterSql("is:todo")!;
    for (const kind of ["all", "mail"] as const)
      for (const place of [{}, { before: PLACE }, { after: PLACE }]) {
        // oxlint-disable-next-line no-await-in-loop -- Six statements in turn.
        const plan = await planOf((environment) =>
          listItems(environment, reader, { limit: 51, kind, where, ...place }),
        );
        // Both halves, kept and new, and then a sort of the few found.
        expect(plan).toContain("MULTI-INDEX OR");
        const walks = plan.filter((step) => / li /.test(step));
        expect(walks).toHaveLength(2);
        for (const step of walks)
          expect(step).toContain(`SEARCH li USING INDEX ${STATE} (stored_state=?`);
      }
  });

  it("finds the marked items by their mark, not by reading all in the order of time", async () => {
    const plan = await planOf((environment) => repairMailListItems(environment));
    expect(plan.find((step) => / mail_list_items /.test(step))).toContain(
      "USING INDEX mail_list_items_projection",
    );
  });

  it.each(["new", "kept", "todo", "done"] as const)(
    "narrows SMS to %s without reading the items of mail",
    async (state) => {
      const plan = await planOf((environment) =>
        searchMessages(environment, reader, { max_results: 10, query: `channel:sms is:${state}` }),
      );
      expect(plan[0]).toContain(
        "SEARCH s USING INDEX archive_sources_search_kind_order (source_kind=?",
      );
      expect(plan.join("\n")).not.toMatch(/SCAN/);
    },
  );

  it("counts mail being read without the tables behind the items", async () => {
    const counted = await planOf((environment) => countProcessingLiveMail(environment, reader));
    expect(counted.filter((step) => /^(SEARCH|SCAN) /.test(step))[0]).toContain(ORDER);
    expect(counted.join("\n")).not.toMatch(/TEMP B-TREE|archive_sources|mail_extractions/);
  });
});

describe("rows of the inbox list", () => {
  it("shows what the tables behind the items hold", async () => {
    await env.MAIL_CATALOG.exec(
      "INSERT OR REPLACE INTO mail_state_start(id,start_at) VALUES(1,'2026-12-11T00:00:00.000Z')",
    );
    const full = await insertMail(env.MAIL_CATALOG, "synthetic-full", {
      receivedAt: "2026-12-11T05:00:00.000Z",
      metadata: {
        subject: "請求書 synthetic",
        from: { name: "Synthetic Shop", address: "shop@example.invalid" },
        to: [{ address: "owner@example.invalid" }, { address: "other@example.invalid" }],
      },
      preview: "Synthetic preview",
      code: { value: "123456", display: "123 456", expiresAt: 1_800_000_000_000 },
      attachments: [
        {
          index: 0,
          filename: "invoice.pdf",
          mimeType: "application/pdf",
          key: "synthetic/part/0",
          size: 1,
          sha256: SHA,
        },
      ],
    });
    await insertOutcome(env.MAIL_CATALOG, full, {
      state: "complete",
      outcome: "notify",
      spam: 1,
      notification: { state: "handled", ruleId: "synthetic-rule", category: "security" },
    });
    const done = await insertMail(env.MAIL_CATALOG, "synthetic-done", {
      receivedAt: "2026-12-11T04:00:00.000Z",
    });
    await insertOutcome(env.MAIL_CATALOG, done, {
      state: "complete",
      owner: { id: "synthetic-owner", state: "handled" },
    });
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET receipt_snapshot=?,forward_status='forwarded' WHERE raw_key=?",
      ).bind(JSON.stringify({ envelope: { from: "bounce@example.invalid" } }), full),
      env.MAIL_CATALOG.prepare(
        `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
         VALUES(?,'mail','done','2026-12-11T04:00:00.000Z',1,'synthetic','synthetic','Paid')`,
      ).bind(done),
      env.MAIL_CATALOG.prepare(
        "INSERT INTO mail_bimi(raw_key,result,logo_sha256,checked_at) VALUES(?,'self_asserted',?,1)",
      ).bind(full, SHA),
    ]);
    // From before the start time, and with nothing but its source.
    await insertMail(env.MAIL_CATALOG, "synthetic-old", {
      receivedAt: "2026-12-10T04:00:00.000Z",
    });
    await freshMailListItems(env);
    const listed = await listedMail();
    expect(listed.map((row) => [row.id, row.state, row.outcome?.result])).toEqual([
      ["mail_synthetic-full", "new", "notified"],
      ["mail_synthetic-done", "done", "owner"],
      ["mail_synthetic-old", null, listed[2]?.outcome?.result],
    ]);
    const joined = await readMailRows(
      env,
      reader,
      listed.map((row) => row.id),
    );
    for (const row of listed) expect(joined.get(row.id)).toMatchObject(row);
    expect(listed[0]).toMatchObject({
      to: { address: "owner@example.invalid", others: 1 },
      envelope_from: "bounce@example.invalid",
      files: 1,
      logo: expect.stringContaining(SHA) as string,
    });
  });

  it("counts a mail it has not computed yet as being read, and never shows it blank", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-late");
    // As when it arrives between the refresh and the read.
    expect(await listedMail()).toEqual([]);
    expect(await countProcessingLiveMail(env, reader)).toBe(1);
    // It changes while it is computed: the same refresh computes it again.
    let writes = 0;
    const racing = {
      MAIL_CATALOG: {
        prepare: (sql: string) => {
          const statement = env.MAIL_CATALOG.prepare(sql);
          if (!/^\s*UPDATE/.test(sql)) return statement;
          return {
            bind: (...values: unknown[]) => ({
              run: async () => {
                writes += 1;
                if (writes === 1)
                  await env.MAIL_CATALOG.prepare(
                    "UPDATE mail_extractions SET metadata_json=json_set(metadata_json,'$.subject','Changed')",
                  ).run();
                return statement.bind(...values).run();
              },
            }),
          };
        },
      },
    } as unknown as Parameters<typeof freshMailListItems>[0];
    await freshMailListItems(racing);
    expect(writes).toBe(2);
    const listed = await listedMail();
    expect(listed.map((row) => row.subject)).toEqual(["Changed"]);
    expect(await countProcessingLiveMail(env, reader)).toBe(0);
  });

  it("searches what is to do without reading the handled mail below the page", async () => {
    await env.MAIL_CATALOG.exec("UPDATE mail_state_start SET start_at='2020-01-01T00:00:00.000Z'");
    await env.MAIL_CATALOG.exec(
      "INSERT OR IGNORE INTO mail_state_start(id,start_at) VALUES(1,'2020-01-01T00:00:00.000Z')",
    );
    const at = (index: number) => new Date(Date.UTC(2026, 10, 30) - index * 60_000).toISOString();
    const mails = (name: string, count: number, from: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `synthetic-${name}-${index}`,
        receivedAt: at(from + index),
      }));
    const cost = async () => {
      let rows = 0;
      await repairMailListItems(env);
      const counting = (statement: D1PreparedStatement): D1PreparedStatement =>
        ({
          bind: (...values: unknown[]) => counting(statement.bind(...values)),
          first: () => statement.first(),
          all: async () => {
            const result = await statement.all();
            rows += result.meta.rows_read;
            return result;
          },
        }) as unknown as D1PreparedStatement;
      const environment = {
        ...env,
        MAIL_CATALOG: { prepare: (sql: string) => counting(env.MAIL_CATALOG.prepare(sql)) },
      } as unknown as typeof env;
      const found = await searchMail(environment, reader, { query: "is:todo", max_results: 5 });
      expect(found.emails).toHaveLength(5);
      return rows;
    };
    await insertManyMail(env.MAIL_CATALOG, "email_routing", mails("new", 30, 0));
    const before = await cost();
    await insertManyMail(env.MAIL_CATALOG, "email_routing", mails("done", 300, 100));
    await env.MAIL_CATALOG.exec(
      "INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal) SELECT raw_key,'mail','done',received_at,1,'synthetic','synthetic' FROM archive_sources WHERE external_id LIKE 'synthetic-done-%'",
    );
    expect(await cost()).toBeLessThanOrEqual(before);
  });

  it("still lists mail and SMS while the catalog refuses writes", async () => {
    const key = await insertMail(env.MAIL_CATALOG, "synthetic-kept");
    await insertSms(env.MAIL_CATALOG, [{ at: "2026-12-11T01:00:00.000Z" }]);
    await freshMailListItems(env);
    await env.MAIL_CATALOG.prepare("UPDATE mail_list_items SET projection_version=0").run();
    const catalog = {
      prepare: (sql: string) => {
        if (/^\s*UPDATE/.test(sql)) throw new Error("D1_ERROR: read-only");
        return env.MAIL_CATALOG.prepare(sql);
      },
    };
    const refusing = {
      ...env,
      MAIL_CATALOG: { ...catalog, withSession: () => catalog },
    } as unknown as typeof env;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await webMail(refusing, reader, "UTC").list(null);
    expect(result.status === "ready" && result.rows).toHaveLength(2);
    expect(logged.mock.calls.flat().join("\n")).toContain('"status":"refresh_failed"');
    expect(logged.mock.calls.flat().join("\n")).not.toContain(key);
    logged.mockRestore();
  });
});
