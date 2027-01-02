import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  compareMailListItems,
  LIST_PROJECTION_VERSION,
  repairMailListItems,
} from "../src/mail/mail-list-items.ts";
import { getMailHealth } from "../src/mail/mail-health.ts";
import { setMailStates } from "../src/mail/mail-state.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { smsPreviewStatement } from "../src/sms/sms-preview.ts";
import {
  clearMail,
  insertMail,
  insertManyMail,
  insertOutcome,
  insertSms,
} from "./synthetic-live-mail.ts";

// Synthetic rows only.
const db = () => env.MAIL_CATALOG;
const ID = "00000000-0000-4000-8000-00000000b001";
const NEXT = "00000000-0000-4000-8000-00000000b002";
const SHA = "a".repeat(64);
const SIGNATURE = "c".repeat(64);
const LOGO = "d".repeat(64);
const marker: MailPrincipal = {
  id: "user:synthetic-marker",
  scopes: ["mail:read", "mail:state"],
  fromAddresses: [],
};
const attachment = (index: number, filename: string, mimeType: string, sha256: string) => ({
  index,
  filename,
  mimeType,
  key: `synthetic/part/${index}`,
  size: 1,
  sha256,
});

/** A live mail with a row in every table its item is computed from. */
async function completeMail(id = ID) {
  const rawKey = await insertMail(db(), id, {
    metadata: {
      subject: "請求書 synthetic",
      from: { name: "Synthetic Shop", address: "shop@example.invalid" },
      to: [{ address: "owner@example.invalid" }, { address: "other@example.invalid" }],
    },
    preview: "Synthetic preview",
    code: { value: "123456", display: "123 456", expiresAt: 1_800_000_000_000 },
    attachments: [
      attachment(0, "invoice.pdf", "application/pdf", SHA),
      attachment(1, "smime.p7s", "application/pkcs7-signature", SIGNATURE),
    ],
  });
  await insertOutcome(db(), rawKey, {
    state: "complete",
    outcome: "notify",
    spam: 0,
    notification: { state: "handled", ruleId: "synthetic-rule", category: "security" },
    owner: { id: "synthetic-owner", state: "ready" },
  });
  await db().batch([
    db()
      .prepare(
        "UPDATE archive_sources SET receipt_snapshot=?,forward_status='forwarded' WHERE raw_key=?",
      )
      .bind(JSON.stringify({ envelope: { from: "bounce@example.invalid" } }), rawKey),
    db()
      .prepare(
        `INSERT INTO mail_identity(raw_key,identity_version,raw_sha256,status,from_address,subject,group_id,group_rule,indexed_at)
         VALUES(?,'identity-v2',?,'complete','header@example.invalid','Header subject','g','single','2026-12-11T03:00:00.000Z')`,
      )
      .bind(rawKey, SHA),
    db()
      .prepare(
        `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
         VALUES(?,'mail','kept','2026-12-11T03:00:00.000Z',1,'synthetic','synthetic','Pay it')`,
      )
      .bind(rawKey),
    db()
      .prepare(
        "INSERT INTO mail_bimi(raw_key,result,logo_sha256,checked_at) VALUES(?,'self_asserted',?,1)",
      )
      .bind(rawKey, LOGO),
    db()
      .prepare(
        "INSERT INTO mail_smime(raw_key,result,signature_sha256,checked_at) VALUES(?,'signed',?,1)",
      )
      .bind(rawKey, SIGNATURE),
    db()
      .prepare(
        `INSERT INTO processing_jobs(raw_key,pipeline_version,instance_id,state,created_at,updated_at,next_check_at)
         VALUES(?,'mime-v1',?,'running',0,0,0)`,
      )
      .bind(rawKey, id),
  ]);
  return rawKey;
}
const item = (rawKey: string) =>
  db()
    .prepare("SELECT * FROM mail_list_items WHERE raw_key=?")
    .bind(rawKey)
    .first<Record<string, unknown>>();
const marked = async () =>
  (
    await db()
      .prepare("SELECT raw_key FROM mail_list_items WHERE projection_version=0")
      .all<{ raw_key: string }>()
  ).results.map((row) => row.raw_key);
/** Everything in the table is what a fresh computation gives. */
async function expectCurrent(count: number) {
  await repairMailListItems(env);
  expect(await marked()).toEqual([]);
  expect(await compareMailListItems(env, 1000)).toEqual({ compared: count, different: [] });
}

// Here rather than in a hook: the cases below are made from the tables' columns.
await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
beforeEach(async () => {
  await clearMail(db());
  await db().exec("DELETE FROM mail_states");
});

describe("the list table", () => {
  it("holds what the list shows of a live mail", async () => {
    const rawKey = await completeMail();
    expect(await marked()).toEqual([rawKey]);
    expect(await repairMailListItems(env)).toEqual({ refreshed: 1, failed: 0 });
    expect(await item(rawKey)).toMatchObject({
      source_kind: "email_routing",
      external_id: ID,
      projection_version: LIST_PROJECTION_VERSION,
      received_at: "2026-12-11T03:00:00.000Z",
      raw_state: "present",
      raw_sha256: SHA,
      extracting: 0,
      subject: "請求書 synthetic",
      from_name: "Synthetic Shop",
      from_address: "shop@example.invalid",
      to_address: "owner@example.invalid",
      to_others: 1,
      envelope_from: "bounce@example.invalid",
      preview: "Synthetic preview",
      // The signature part is hidden (ADR 0024).
      file_count: 1,
      code_value: "123456",
      code_display: "123 456",
      code_expires_at: 1_800_000_000_000,
      code_lifetime_stated: 1,
      outcome: "notified",
      outcome_by: "rule",
      outcome_rule: "synthetic-rule",
      outcome_category: "security",
      outcome_owner: null,
      outcome_reason: null,
      spam: 0,
      stored_state: "kept",
      note: "Pay it",
      logo_sha256: LOGO,
    });
    await expectCurrent(1);
  });

  it("holds what the list shows of an SMS, and no imported mail", async () => {
    const at = "2026-12-11T04:00:00.000Z";
    const digits = "07".repeat(3);
    const body = `Your verification code is ${digits}`;
    const [sms] = await insertSms(db(), [
      { at, sender: "SyntheticBank", line: "+817000000001", body },
    ]);
    await smsPreviewStatement(
      db(),
      { raw_key: sms!.rawKey, body, received_at: at },
      Date.parse(at),
    ).run();
    await insertOutcome(db(), sms!.rawKey, {
      state: "ignored",
      failureCode: "model_policy_exclusion",
      outcome: "leave",
      spam: 1,
    });
    await insertMail(db(), ID, { sourceKind: "gmail" });
    await expectCurrent(1);
    expect(await item(sms!.rawKey)).toMatchObject({
      source_kind: "sms",
      external_id: sms!.id.slice("sms_".length),
      extracting: 0,
      subject: null,
      from_name: null,
      from_address: "SyntheticBank",
      to_address: "+817000000001",
      to_others: null,
      preview: body,
      code_value: digits,
      code_display: digits,
      code_expires_at: Date.parse(at) + 30 * 60_000,
      code_lifetime_stated: 0,
      file_count: 0,
      outcome: "left",
      outcome_by: "model",
      outcome_reason: "policy_exclusion",
      spam: 1,
      stored_state: null,
    });
    // The line of a stored SMS changes only by hand, and its item follows.
    await db()
      .prepare("UPDATE sms_messages SET line_number=NULL WHERE raw_key=?")
      .bind(sms!.rawKey)
      .run();
    await expectCurrent(1);
    expect(await item(sms!.rawKey)).toMatchObject({ to_address: null });
    await db().exec("UPDATE sms_messages SET sender='SyntheticShop'");
    await expectCurrent(1);
    expect(await item(sms!.rawKey)).toMatchObject({ from_address: "SyntheticShop" });
  });

  it("falls back to the headers and says while the mail is being read", async () => {
    const rawKey = await completeMail();
    await db().prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(rawKey).run();
    await expectCurrent(1);
    expect(await item(rawKey)).toMatchObject({
      subject: "Header subject",
      from_address: "header@example.invalid",
      preview: null,
      code_value: null,
      file_count: 0,
      extracting: 0,
    });
    await db().prepare("DELETE FROM mail_identity WHERE raw_key=?").bind(rawKey).run();
    await expectCurrent(1);
    expect(await item(rawKey)).toMatchObject({ subject: null, extracting: 1 });
    await db()
      .prepare(
        "UPDATE processing_jobs SET state='failed',failure_code='workflow_failed' WHERE raw_key=?",
      )
      .bind(rawKey)
      .run();
    await expectCurrent(1);
    expect(await item(rawKey)).toMatchObject({ extracting: 0 });
  });

  it("keeps text as it was written, and no lone surrogate", async () => {
    const rawKey = await insertMail(db(), ID, {
      metadata: {
        subject: `"quoted" 'single' \\ back\n𠮷 \u0000 zero`,
        from: { name: "half \ud83d", address: "a@example.invalid" },
      },
    });
    await expectCurrent(1);
    expect(await item(rawKey)).toMatchObject({
      subject: `"quoted" 'single' \\ back\n𠮷 \u0000 zero`,
      from_name: "half \ufffd",
    });
  });

  it("never holds a sign-in link", async () => {
    const columns = await db()
      .prepare("SELECT name FROM pragma_table_info('mail_list_items')")
      .all<{ name: string }>();
    expect(columns.results.filter(({ name }) => /url|link|sign_in/.test(name))).toEqual([]);
  });
});

/**
 * Other values for the columns whose value a CHECK or the code limits. Any other column
 * is changed to another text or number, and set to NULL.
 */
const VALUES: Record<string, unknown[]> = {
  "archive_sources.raw_state": ["missing", "invalid"],
  "archive_sources.receipt_state": ["valid", "invalid"],
  "archive_sources.forward_status": ["failed"],
  "archive_sources.receipt_snapshot": [
    JSON.stringify({ envelope: { from: "moved@example.invalid" } }),
    "not JSON",
  ],
  "mail_extractions.status": ["blocked"],
  "mail_extractions.metadata_json": ['{"subject":"Moved"}', "[]"],
  "mail_extractions.attachments_json": ["[]"],
  "mail_identity.identity_version": ["identity-v1"],
  "mail_identity.status": ["blocked"],
  "mail_identity.to_json": ['["moved@example.invalid"]'],
  "mail_states.state": ["done"],
  "mail_smime.result": ["bad_structure"],
  "processing_jobs.state": ["failed", "pending"],
  "routing_dispatch_jobs.state": ["waiting", "ignored", "held", "dead"],
  "routing_dispatch_jobs.failure_code": ["model_moved"],
  "routing_dispatch_jobs.outcome": ["leave", "ignore", "unknown"],
  "routing_dispatch_jobs.spam": [1],
  "routing_dispatch_outbox.state": ["ready", "handled", "dead"],
  "plugin_deliveries.state": ["pending", "not_applicable", "dead"],
  "plugin_deliveries.result_json": ['{"category":"travel","evidenceCode":"model_travel"}'],
};
/** What a CHECK makes a writer change in the same statement. */
const TOGETHER: Record<string, string> = {
  "mail_extractions.status": ",failure_code='invalid_mime'",
  "mail_identity.status": ",failure_code='source_changed',group_id=NULL,group_rule=NULL",
};

/** The rows each change starts from: a column counts only beside some of them. */
const STARTS = {
  complete: "",
  headers: "DELETE FROM mail_extractions",
  unread: "DELETE FROM mail_extractions; DELETE FROM mail_identity",
  owned: "DELETE FROM plugin_deliveries",
  // No notification, so the list shows the job's own outcome: as stored, and, for a job
  // from before that column, from its state.
  ignored: `DELETE FROM routing_dispatch_outbox; DELETE FROM plugin_deliveries;
    UPDATE routing_dispatch_jobs
    SET state='ignored',failure_code='static_rule',rule_id='synthetic-quiet',outcome='ignore'`,
  older: `DELETE FROM routing_dispatch_outbox; DELETE FROM plugin_deliveries;
    UPDATE routing_dispatch_jobs
    SET state='ignored',failure_code='static_rule',rule_id='synthetic-quiet',outcome=NULL`,
};

/** The columns whose change the list shows, by table: each must be in its trigger. */
const SHOWN: Record<string, string[]> = {
  archive_sources: ["received_at", "raw_state", "raw_sha256", "receipt_snapshot"],
  mail_extractions: ["raw_sha256", "status", "metadata_json", "attachments_json", "manifest_key"],
  mail_identity: ["identity_version", "raw_sha256", "status", "from_address", "to_json", "subject"],
  mail_previews: [
    "manifest_key",
    "preview",
    "code_value",
    "code_display",
    "code_expires_at",
    "code_lifetime_stated",
  ],
  mail_states: ["state", "note"],
  mail_bimi: ["logo_sha256"],
  mail_smime: ["result", "signature_sha256"],
  processing_jobs: ["state"],
  routing_dispatch_jobs: ["source_sha256", "state", "failure_code", "rule_id", "outcome", "spam"],
  routing_dispatch_outbox: ["state"],
  plugin_deliveries: ["plugin_id", "state", "result_json"],
};
const TABLES = Object.keys(SHOWN);
/** Every column, not only those of SHOWN: one that the computation starts to read without
 * its trigger fails. */
const COLUMNS = (
  await db()
    .prepare(
      `SELECT t.value AS "table",c.name,c.type FROM json_each(?) t
       JOIN pragma_table_info(t.value) c WHERE c.name<>'raw_key'`,
    )
    .bind(JSON.stringify(TABLES))
    .all<{ table: string; name: string; type: string }>()
).results;

describe("what marks an item as out of date", () => {
  it("names only columns that exist", () => {
    const known = new Set(COLUMNS.map(({ table, name }) => `${table}.${name}`));
    const named = Object.entries(SHOWN).flatMap(([table, names]) =>
      names.map((name) => `${table}.${name}`),
    );
    expect([...named, ...Object.keys(VALUES)].filter((name) => !known.has(name))).toEqual([]);
  });

  // One case for each column: each rebuilds its rows many times, and a slow runner gets
  // through one column well within the time limit of a test.
  it.each(COLUMNS)("any change of $table, column $name, that the list shows", async (column) => {
    const { table, name, type } = column;
    let shown = false;
    for (const value of [
      ...(VALUES[`${table}.${name}`] ?? [type === "INTEGER" ? 7 : "synthetic-moved"]),
      null,
    ])
      for (const start of Object.values(STARTS)) {
        /* oxlint-disable no-await-in-loop -- Each change starts from the same rows. */
        await clearMail(db());
        await db().exec("DELETE FROM mail_states");
        const rawKey = await completeMail();
        if (start !== "") await db().exec(start.replaceAll("\n", " "));
        await repairMailListItems(env);
        const before = await item(rawKey);
        const together = value === null ? "" : (TOGETHER[`${table}.${name}`] ?? "");
        try {
          await db()
            .prepare(`UPDATE ${table} SET ${name}=?${together} WHERE raw_key=?`)
            .bind(value, rawKey)
            .run();
        } catch {
          continue; // A CHECK refuses it.
        }
        const { different } = await compareMailListItems(env, 10);
        expect([value, different]).toEqual([value, []]);
        await repairMailListItems(env);
        const after = await item(rawKey);
        if (JSON.stringify(values(before)) !== JSON.stringify(values(after))) shown = true;
        /* oxlint-enable no-await-in-loop */
      }
    expect(shown).toBe(SHOWN[table]!.includes(name));
  });

  it.each(TABLES.slice(1))("a row of %s that appears or goes", async (table) => {
    const rawKey = await completeMail();
    // So that a job that has not failed counts as well.
    if (table === "processing_jobs") {
      await db().exec("DELETE FROM mail_extractions; DELETE FROM mail_identity;");
      await db().exec("UPDATE processing_jobs SET state='failed',failure_code='workflow_failed'");
    }
    const row = (await db()
      .prepare(`SELECT * FROM ${table} WHERE raw_key=? ORDER BY rowid LIMIT 1`)
      .bind(rawKey)
      .first<Record<string, unknown>>())!;
    await repairMailListItems(env);
    const before = await item(rawKey);
    await db().prepare(`DELETE FROM ${table} WHERE raw_key=?`).bind(rawKey).run();
    expect(await marked()).toEqual([rawKey]);
    await expectCurrent(1);
    const names = Object.keys(row);
    await db()
      .prepare(`INSERT INTO ${table}(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`)
      .bind(...Object.values(row))
      .run();
    expect(await marked()).toEqual([rawKey]);
    await expectCurrent(1);
    if (table !== "routing_dispatch_outbox" && table !== "mail_identity")
      expect(values(await item(rawKey))).toEqual(values(before));
  });

  it("goes with its original", async () => {
    await completeMail();
    await db().exec("DELETE FROM archive_sources");
    expect(await db().prepare("SELECT COUNT(*) AS n FROM mail_list_items").first("n")).toBe(0);
  });

  it("is not a scan or a lease that changes nothing the list shows", async () => {
    const rawKey = await completeMail();
    await repairMailListItems(env);
    await db().batch([
      db().prepare("UPDATE archive_sources SET observed_revision=9,raw_state=raw_state"),
      db().prepare("UPDATE routing_dispatch_jobs SET lease_token='t',lease_until=9,state=state"),
      db().prepare("UPDATE processing_jobs SET state='pending'"),
      db().prepare("UPDATE mail_extractions SET updated_at=9"),
    ]);
    expect(await marked()).toEqual([]);
    expect((await item(rawKey))?.["projection_version"]).toBe(LIST_PROJECTION_VERSION);
  });

  it("is a state set or taken back", async () => {
    await db().exec(
      "INSERT OR REPLACE INTO mail_state_start(id,start_at) VALUES(1,'2026-12-01T00:00:00.000Z')",
    );
    const rawKey = await insertMail(db(), ID);
    await expectCurrent(1);
    const set = (state: "kept" | "done" | "new", note?: string) =>
      setMailStates(env, marker, { ids: [`mail_${ID}`], state, actor: "claude", note });
    for (const [state, note, stored] of [
      ["kept", "Reply", "kept"],
      ["done", undefined, "done"],
      ["new", undefined, null],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- One change after the other.
      expect((await set(state, note)).results[0]).toMatchObject({ changed: true });
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await expectCurrent(1);
      // oxlint-disable-next-line no-await-in-loop -- As above.
      expect(await item(rawKey)).toMatchObject({ stored_state: stored, note: note ?? null });
    }
  });
});

/** An item without its bookkeeping. */
const values = (row: Record<string, unknown> | null) => {
  const { revision: _revision, projection_version: _version, ...rest } = row ?? {};
  return rest;
};

describe("bringing items up to date", () => {
  it("keeps the mark of an item that changed since its values were read", async () => {
    const rawKey = await completeMail();
    let raced = false;
    const racing = {
      MAIL_CATALOG: {
        prepare(sql: string) {
          const statement = db().prepare(sql);
          if (!sql.startsWith("UPDATE mail_list_items") || raced) return statement;
          raced = true;
          return {
            bind: (...bound: unknown[]) => ({
              async run() {
                await db().exec("UPDATE mail_previews SET preview='Newer'");
                return statement.bind(...bound).run();
              },
            }),
          } as unknown as D1PreparedStatement;
        },
      },
    };
    await repairMailListItems(racing, 1);
    expect(raced).toBe(true);
    expect(await marked()).toEqual([rawKey]);
    await expectCurrent(1);
    expect(await item(rawKey)).toMatchObject({ preview: "Newer" });
  });

  it("reads on past an item it cannot compute, and logs no content", async () => {
    await insertManyMail(
      db(),
      "email_routing",
      Array.from({ length: 60 }, (_, index) => ({
        id: `synthetic-${index}`,
        receivedAt: new Date(Date.UTC(2026, 10, 1) + index * 60_000).toISOString(),
      })),
    );
    await completeMail(NEXT);
    // Computed once while its mail was still being read.
    await db().exec("UPDATE mail_list_items SET extracting=1");
    await db()
      .prepare("UPDATE mail_extractions SET attachments_json='secret' WHERE instance_id=?")
      .bind(NEXT)
      .run();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await repairMailListItems(env)).toEqual({ refreshed: 60, failed: 1 });
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({
      event: "mail_list_item",
      status: "not_computed",
      errorName: "SyntaxError",
    });
    expect(String(log.mock.calls[0]![0])).not.toContain("secret");
    log.mockRestore();
    const [failed, ...others] = await marked();
    expect(others).toEqual([]);
    // It is shown with what it has rather than hidden as if it were still being read.
    expect(await item(failed!)).toMatchObject({ extracting: 0, subject: null });
  });

  it("computes an item whose notification facts are no JSON, and those beside it", async () => {
    const broken = await completeMail();
    const other = await completeMail(NEXT);
    await db()
      .prepare("UPDATE plugin_deliveries SET result_json='{bad' WHERE raw_key=?")
      .bind(broken)
      .run();
    expect(await repairMailListItems(env)).toEqual({ refreshed: 2, failed: 0 });
    expect(await item(broken)).toMatchObject({ outcome: "notified", outcome_category: null });
    expect(await item(other)).toMatchObject({ outcome_category: "security" });
  });

  it("writes very long headers in several statements", async () => {
    const long = "長".repeat(4096);
    for (let index = 0; index < 30; index++)
      // oxlint-disable-next-line no-await-in-loop -- One synthetic mail at a time.
      await insertMail(db(), `synthetic-long-${index}`, {
        metadata: {
          subject: long,
          from: { name: long, address: long },
          to: [{ address: long }],
        },
      });
    let writes = 0;
    const counting = {
      MAIL_CATALOG: {
        prepare(sql: string) {
          if (sql.startsWith("UPDATE mail_list_items")) writes++;
          return db().prepare(sql);
        },
      },
    };
    expect(await repairMailListItems(counting)).toEqual({ refreshed: 30, failed: 0 });
    expect(writes).toBe(2);
    await expectCurrent(30);
  });

  it("computes items of an older version again", async () => {
    await completeMail();
    await repairMailListItems(env);
    await db().exec("UPDATE mail_list_items SET projection_version=-1,subject='Old'");
    await expectCurrent(1);
    expect(await db().prepare("SELECT subject FROM mail_list_items").first("subject")).toBe(
      "請求書 synthetic",
    );
  });

  it("finds each item by its key, and the marked ones by their version", async () => {
    await insertManyMail(
      db(),
      "email_routing",
      Array.from({ length: 300 }, (_, index) => ({
        id: `synthetic-${index}`,
        receivedAt: new Date(Date.UTC(2026, 10, 1) + index * 60_000).toISOString(),
      })),
    );
    await repairMailListItems(env);
    await db().exec(
      "UPDATE mail_previews SET preview='Newer' WHERE raw_key='synthetic/synthetic-7'",
    );
    const read: number[] = [];
    const counting = {
      MAIL_CATALOG: {
        prepare: (sql: string) => ({
          bind: (...bound: unknown[]) => {
            const run = async () => {
              const result = await db()
                .prepare(sql)
                .bind(...bound)
                .all();
              read.push(result.meta.rows_read);
              return result;
            };
            return { all: run, run };
          },
        }),
      } as unknown as D1Database,
    };
    expect(await repairMailListItems(counting)).toEqual({ refreshed: 1, failed: 0 });
    // The marked item, its write, and the look that finds no other.
    expect(read).toHaveLength(3);
    for (const rows of read) expect(rows).toBeLessThan(30);
  });

  it("shows in the health report", async () => {
    const rawKey = await completeMail();
    await insertSms(db(), [{ at: "2026-12-11T04:00:00.000Z" }]);
    await insertMail(db(), NEXT, { sourceKind: "gmail" });
    const list = async () => (await getMailHealth(env, marker)).sections.mail_list;
    expect(await list()).toMatchObject({
      window: { records: 0 },
      counts: { items: 2, marked: 2, missing: 0, different: 0 },
    });
    await repairMailListItems(env);
    await db().exec("UPDATE mail_list_items SET subject='Wrong' WHERE source_kind='email_routing'");
    expect(await list()).toMatchObject({
      window: { records: 2, selection: "newest_items" },
      counts: { items: 2, marked: 0, missing: 0, different: 1 },
    });
    await db().prepare("DELETE FROM mail_list_items WHERE raw_key=?").bind(rawKey).run();
    expect(await list()).toMatchObject({ counts: { items: 1, missing: 1, different: 0 } });
  });
});
