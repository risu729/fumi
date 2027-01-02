import { SEARCH_LIMITS } from "../src/search/search-limits.ts";
import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { digest } from "../src/extraction/attachment-conversion-io.ts";
import { IDENTITY_VERSION } from "../src/catalog/mail-identity.ts";
import { repairMailListItems } from "../src/mail/mail-list-items.ts";
import { readMailRows } from "../src/mail/mail-list-rows.ts";
import { readMail } from "../src/mail/mail-read.ts";
import {
  MAIL_PAGE_LIMITS,
  readMailDownload,
  readMailHtml,
  readMailInline,
} from "../src/mail/mail-resources.ts";
import { ruleLabelReader } from "../src/mail/mail-routing.ts";
import { searchMail } from "../src/search/mail-search.ts";
import {
  listItems,
  readMailPage,
  readMailReservations,
  readMailSender,
} from "../src/web/mail-queries.ts";
import { MailReadError } from "../src/shared/mail-read-error.ts";
import { indexMailContent } from "../src/search/content-search.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import type { MailListResult, MailSearchResult } from "../src/web/web-context.ts";
import { mailOutcome } from "../src/mail/mail-outcome.ts";
import { requestTimeZone, splitSearch, WEB_MAIL_LIMITS, webMail } from "../src/web/web-mail.ts";
import { newestFirst } from "../src/web/list-order.ts";
import { receivedTime } from "../web/time.ts";
import { listReads } from "../web/search-query.ts";
import { listFilterSql } from "../src/search/query-parser.ts";
import { SEARCH_OUTCOMES, SEARCH_STATES } from "../src/shared/search-values.ts";
import {
  clearMail,
  insertMail,
  insertManyMail,
  insertOutcome,
  insertSms,
} from "./synthetic-live-mail.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";

const reader: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };
const now = Date.parse("2026-12-11T07:00:00.000Z");
const mail = (principal = reader) => webMail(env, principal, "Asia/Tokyo", () => now);
const ready = (result: MailListResult) => {
  if (result.status !== "ready") throw new Error(result.status);
  return result;
};
/** A position as the list writes one, from any JSON. */
const positionOf = (value: unknown) =>
  btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
/** The IDs of every page from the newest on, and the number of pages. */
async function everyPage() {
  const ids: string[] = [];
  let pages = 0;
  let page: string | null = null;
  do {
    // oxlint-disable-next-line no-await-in-loop -- Pages follow one another.
    const result = ready(await mail().list(page));
    ids.push(...result.rows.map((row) => row.id));
    pages += 1;
    page = result.older;
  } while (page !== null);
  return { ids, pages };
}
/** The catalog with a count of the rows D1 reads. */
function countingEnvironment() {
  const counter = { rowsRead: 0 };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, property) {
        if (property === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        if (property === "all")
          return async () => {
            const result = await target.all();
            counter.rowsRead += result.meta.rows_read;
            return result;
          };
        if (property === "first")
          return async (column?: string) => {
            const result = await target.all();
            counter.rowsRead += result.meta.rows_read;
            const row = result.results[0] as Record<string, unknown> | undefined;
            if (!row) return null;
            return column === undefined ? row : (row[column] ?? null);
          };
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const catalog = { prepare: (sql: string) => wrap(env.MAIL_CATALOG.prepare(sql)) };
  const environment = {
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    MAIL_CATALOG: { ...catalog, withSession: () => catalog },
  } as unknown as typeof env;
  return { counter, environment };
}
const minutesBefore = (newest: string, index: number) =>
  new Date(Date.parse(newest) - index * 60_000).toISOString();
const numbered = (prefix: string, count: number, newest: string) =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${String(index).padStart(4, "0")}`,
    receivedAt: minutesBefore(newest, index),
  }));

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await clearMail(env.MAIL_CATALOG);
});

describe("web mail list", () => {
  it("reads in the browser the queries the server's list reads, and no others", () => {
    const queries = [
      "",
      "is:todo",
      "is:TODO",
      'is:"todo"',
      "is:new is:kept",
      "is:spam",
      'is:"spam"',
      "-is:spam",
      "-is:todo",
      "IS:todo",
      "outcome:left",
      'outcome:"Left"',
      "-outcome:notified",
      "-outcome:left",
      "-outcome:notified -outcome:owner",
      "outcome:nope",
      "outcome:x'y",
      "is:todo outcome:failed is:spam",
      'is:todo "',
      'is:"todo',
      "is:todo word",
      "from:bob",
      "has:attachment is:todo",
      "subject:x",
      "in:inbox",
      "is:new,done",
      'is:"kept,unmarked"',
      "is:spam,done",
      "is:todo,done",
      "is:done,",
      "outcome:left,notified",
      '-outcome:"ignored,None"',
      "outcome:left,left",
      "outcome:unknown,other",
      "outcome:unknown,failed'",
      ...SEARCH_STATES.map((state) => `is:${state}`),
      ...SEARCH_OUTCOMES.flatMap((result) => [`outcome:${result}`, `-outcome:${result}`]),
    ];
    for (const query of queries)
      expect([query, listReads(query)]).toEqual([query, listFilterSql(query) !== null]);
    expect(listReads("-outcome:left")).toBe(true);
    expect(listReads('is:todo "')).toBe(false);
  });

  it("lists live mail newest first with sender, recipient, subject, preview and code", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-older", {
      receivedAt: "2026-12-10T22:00:00.000Z",
      metadata: {
        subject: "Older",
        from: { name: "Synthetic Sender", address: "sender@example.invalid" },
        to: [
          { name: "", address: "first@example.invalid" },
          { name: "", address: "second@example.invalid" },
        ],
      },
      preview: "Your sign-in code is L-236213.",
      // A stated lifetime, not yet past.
      code: {
        value: "236213",
        display: "L-236213",
        expiresAt: Date.parse("2026-12-11T07:10:00.000Z"),
      },
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-newer", {
      receivedAt: "2026-12-11T06:30:00.000Z",
      metadata: { subject: "Newer", from: { name: "", address: "plain@example.invalid" } },
    });
    // More than 12 hours past its expiry: the row shows no code any more.
    await insertMail(env.MAIL_CATALOG, "synthetic-oldest", {
      receivedAt: "2026-12-10T18:00:00.000Z",
      metadata: { subject: "Oldest", from: { name: "", address: "plain@example.invalid" } },
      preview: "Your code is 111222.",
      code: {
        value: "111222",
        display: "111222",
        expiresAt: Date.parse("2026-12-10T18:05:00.000Z"),
      },
    });
    // Imported mail is not live mail.
    await insertMail(env.MAIL_CATALOG, "synthetic-import", {
      sourceKind: "gmail",
      receivedAt: "2026-12-11T06:45:00.000Z",
    });
    expect(await mail().list(null)).toEqual({
      status: "ready",
      now,
      timeZone: "Asia/Tokyo",
      older: null,
      newer: null,
      // No swipes without mail:state.
      stateChange: null,
      processingCount: 0,
      rows: [
        {
          id: "mail_synthetic-newer",
          receivedAt: "2026-12-11T06:30:00.000Z",
          from: "plain@example.invalid",
          to: null,
          subject: "Newer",
          preview: null,
          code: null,
          signInLink: null,
          outcome: null,
          files: 0,
          sms: null,
          state: null,
          note: null,
          logo: null,
        },
        {
          id: "mail_synthetic-older",
          receivedAt: "2026-12-10T22:00:00.000Z",
          from: "Synthetic Sender",
          to: { address: "first@example.invalid", others: 1 },
          subject: "Older",
          preview: "Your sign-in code is L-236213.",
          code: {
            value: "236213",
            display: "L-236213",
            expiresAt: "2026-12-11T07:10:00.000Z",
            stated: true,
            expired: false,
          },
          signInLink: null,
          outcome: null,
          files: 0,
          sms: null,
          state: null,
          note: null,
          logo: null,
        },
        {
          id: "mail_synthetic-oldest",
          receivedAt: "2026-12-10T18:00:00.000Z",
          from: "plain@example.invalid",
          to: null,
          subject: "Oldest",
          preview: "Your code is 111222.",
          code: null,
          signInLink: null,
          outcome: null,
          files: 0,
          sms: null,
          state: null,
          note: null,
          logo: null,
        },
      ],
    });
  });

  it("shows a preview and a code only from the current extraction", async () => {
    const code = { value: "482913", display: "482913" };
    await insertMail(env.MAIL_CATALOG, "synthetic-stale", {
      preview: "Built from an extraction that was replaced.",
      code,
      previewManifest: "synthetic/manifest/replaced",
    });
    const gone = await insertMail(env.MAIL_CATALOG, "synthetic-gone", {
      receivedAt: "2026-12-11T02:00:00.000Z",
      preview: "Its original is no longer present.",
      code,
    });
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_state='missing' WHERE raw_key=?")
      .bind(gone)
      .run();
    const staleOrGone = ready(await mail().list(null));
    expect(staleOrGone.processingCount).toBe(0);
    expect(staleOrGone.rows.map((row) => [row.id, row.preview, row.code])).toEqual([
      ["mail_synthetic-stale", null, null],
      ["mail_synthetic-gone", null, null],
    ]);
  });

  it("takes preview and code only from the live original, not from an import sharing its ID", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-shared");
    await insertMail(env.MAIL_CATALOG, "synthetic-shared", {
      sourceKind: "gmail",
      rawKey: "gmail/synthetic/synthetic-shared/raw.eml",
      preview: "The preview of another original.",
      code: { value: "482913", display: "482913" },
    });
    expect(
      ready(await mail().list(null)).rows.map((row) => [row.id, row.preview, row.code]),
    ).toEqual([["mail_synthetic-shared", null, null]]);
  });

  it("shows the header fields of a mail whose extraction is missing", async () => {
    const key = await insertMail(env.MAIL_CATALOG, "synthetic-headers", {
      preview: "Built from an extraction that is gone.",
    });
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(key),
      env.MAIL_CATALOG.prepare(
        `INSERT INTO mail_identity(raw_key,identity_version,raw_sha256,status,from_address,to_json,subject,group_id,group_rule,indexed_at)
         VALUES(?,?,?,'complete','sender@example.invalid','["first@example.invalid","second@example.invalid"]',
           '=?UTF-8?B?SGVhZGVyIHN1YmplY3Q=?=','synthetic-single','single','2026-12-11T03:00:00.000Z')`,
      ).bind(key, IDENTITY_VERSION, "a".repeat(64)),
    ]);
    const headerOnly = ready(await mail().list(null));
    expect(headerOnly.processingCount).toBe(0);
    expect(headerOnly.rows).toEqual([
      {
        id: "mail_synthetic-headers",
        receivedAt: "2026-12-11T03:00:00.000Z",
        from: "sender@example.invalid",
        to: { address: "first@example.invalid", others: 1 },
        subject: "Header subject",
        preview: null,
        code: null,
        signInLink: null,
        outcome: null,
        files: 0,
        sms: null,
        state: null,
        note: null,
        logo: null,
      },
    ]);
  });

  it("hides unextracted live mail behind processingCount, keeps terminal failures visible, and falls back to envelope_from", async () => {
    const pendingKey = await insertMail(env.MAIL_CATALOG, "synthetic-pending", {
      receivedAt: "2026-12-11T06:55:00.000Z",
    });
    const runningKey = await insertMail(env.MAIL_CATALOG, "synthetic-running", {
      receivedAt: "2026-12-11T06:50:00.000Z",
    });
    const failedKey = await insertMail(env.MAIL_CATALOG, "synthetic-failed", {
      receivedAt: "2026-12-11T06:40:00.000Z",
    });
    const blockedKey = await insertMail(env.MAIL_CATALOG, "synthetic-blocked", {
      receivedAt: "2026-12-11T06:30:00.000Z",
    });
    const noFromKey = await insertMail(env.MAIL_CATALOG, "synthetic-no-from", {
      receivedAt: "2026-12-11T06:20:00.000Z",
      metadata: { subject: "No MIME From", from: null },
    });
    const longFromKey = await insertMail(env.MAIL_CATALOG, "synthetic-long-from", {
      receivedAt: "2026-12-11T06:15:00.000Z",
      metadata: { subject: "Long Envelope From", from: null },
    });
    const blankFromKey = await insertMail(env.MAIL_CATALOG, "synthetic-blank-from", {
      receivedAt: "2026-12-11T06:12:00.000Z",
      metadata: { subject: "Blank Envelope From", from: null },
    });
    const bounceKey = await insertMail(env.MAIL_CATALOG, "synthetic-bounce", {
      receivedAt: "2026-12-11T06:10:00.000Z",
      metadata: { subject: "Bounce", from: null },
    });
    const longEnvelope = `${"a".repeat(340)}@example.invalid`;
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions WHERE raw_key IN (?, ?, ?)").bind(
        pendingKey,
        runningKey,
        failedKey,
      ),
      env.MAIL_CATALOG.prepare(
        `INSERT INTO processing_jobs(raw_key,pipeline_version,attempt,instance_id,state,created_at,updated_at,next_check_at,completed_at,failure_code)
         VALUES(?,'mime-v1',1,'inst-running','running',1,1,0,NULL,NULL)`,
      ).bind(runningKey),
      env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET receipt_snapshot=?,forward_status='forwarded' WHERE raw_key=?",
      ).bind(JSON.stringify({ envelope: { from: "envelope-failed@example.invalid" } }), failedKey),
      env.MAIL_CATALOG.prepare(
        `INSERT INTO processing_jobs(raw_key,pipeline_version,attempt,instance_id,state,created_at,updated_at,next_check_at,completed_at,failure_code)
         VALUES(?,'mime-v1',1,'inst-failed','failed',1,1,0,NULL,'workflow_failed')`,
      ).bind(failedKey),
      env.MAIL_CATALOG.prepare(
        "UPDATE mail_extractions SET status='blocked',failure_code='invalid_mime',metadata_json=NULL WHERE raw_key=?",
      ).bind(blockedKey),
      env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET receipt_snapshot=?,forward_status='forwarded' WHERE raw_key=?",
      ).bind(
        JSON.stringify({ envelope: { from: "envelope-blocked@example.invalid" } }),
        blockedKey,
      ),
      env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET receipt_snapshot=?,forward_status='forwarded' WHERE raw_key=?",
      ).bind(JSON.stringify({ envelope: { from: "envelope-only@example.invalid" } }), noFromKey),
      env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET receipt_snapshot=?,forward_status='forwarded' WHERE raw_key=?",
      ).bind(JSON.stringify({ envelope: { from: longEnvelope } }), longFromKey),
      env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET receipt_snapshot=?,forward_status='forwarded' WHERE raw_key=?",
      ).bind(JSON.stringify({ envelope: { from: "   " } }), blankFromKey),
      env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET receipt_snapshot=?,forward_status='forwarded' WHERE raw_key=?",
      ).bind(JSON.stringify({ envelope: { from: "<>" } }), bounceKey),
    ]);

    const listed = ready(await mail().list(null));
    expect(listed.processingCount).toBe(2);
    expect(listed.rows.map((row) => [row.id, row.from])).toEqual([
      ["mail_synthetic-failed", "envelope-failed@example.invalid"],
      ["mail_synthetic-blocked", "envelope-blocked@example.invalid"],
      ["mail_synthetic-no-from", "envelope-only@example.invalid"],
      ["mail_synthetic-long-from", longEnvelope.slice(0, 320)],
      ["mail_synthetic-blank-from", null],
      ["mail_synthetic-bounce", null],
    ]);

    // Compatible filters keep processingCount; incompatible filters, SMS-only, and older pages report 0.
    for (const q of ["is:new", "is:todo", "-outcome:notified"]) {
      // oxlint-disable-next-line no-await-in-loop -- Small list of query variants.
      expect(ready(await mail().list(null, q)).processingCount).toBe(2);
    }
    for (const q of ["is:kept", "is:done", "is:spam", "outcome:notified", "-outcome:none"]) {
      // oxlint-disable-next-line no-await-in-loop -- Small list of query variants.
      expect(ready(await mail().list(null, q)).processingCount).toBe(0);
    }
    expect(ready(await mail().list(null, "", "older", "sms")).processingCount).toBe(0);
    expect(
      ready(await mail().list(positionOf(["2026-12-11T06:40:00.000Z", "mail_synthetic-failed"])))
        .processingCount,
    ).toBe(0);

    // Once extraction finishes for both pending and running mail, both appear and processingCount drops to 0.
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(
        `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,body_json_key,body_text_key,manifest_key,updated_at)
         VALUES(?,'mime-v1',?,100,'inst-done-1','complete',?,'[]','k/b1','k/t1','k/m1',1)`,
      ).bind(
        pendingKey,
        "a".repeat(64),
        JSON.stringify({
          subject: "Extracted 1",
          from: { name: "Real Sender", address: "real@example.invalid" },
        }),
      ),
      env.MAIL_CATALOG.prepare(
        `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,body_json_key,body_text_key,manifest_key,updated_at)
         VALUES(?,'mime-v1',?,100,'inst-done-2','complete',?,'[]','k/b2','k/t2','k/m2',1)`,
      ).bind(
        runningKey,
        "a".repeat(64),
        JSON.stringify({
          subject: "Extracted 2",
          from: { name: "Second Sender", address: "second@example.invalid" },
        }),
      ),
    ]);
    const after = ready(await mail().list(null));
    expect(after.processingCount).toBe(0);
    expect(after.rows.slice(0, 2)).toMatchObject([
      { id: "mail_synthetic-pending", from: "Real Sender", subject: "Extracted 1" },
      { id: "mail_synthetic-running", from: "Second Sender", subject: "Extracted 2" },
    ]);
  });

  it("shows what fumi did with each mail's notification", async () => {
    const none = {
      by: null,
      rule: null,
      label: null,
      category: null,
      owner: null,
      reason: null,
      spam: false,
    };
    const cases: [string, Parameters<typeof insertOutcome>[2] | null, unknown][] = [
      [
        "notified-rule",
        {
          state: "complete",
          // A notification's rule is the one on its delivery.
          ruleId: "synthetic-other",
          notification: {
            state: "handled",
            ruleId: "synthetic-alerts",
            category: "security",
            evidence: "static_rule",
          },
        },
        { ...none, result: "notified", by: "rule", rule: "synthetic-alerts", category: "security" },
      ],
      [
        "notified-model",
        {
          state: "complete",
          failureCode: "prior_routing_outcome",
          notification: {
            state: "handled",
            category: "schedule",
            evidence: "model_action_required",
          },
        },
        {
          ...none,
          result: "notified",
          by: "model",
          category: "schedule",
          reason: "action_required",
        },
      ],
      // A failure notification: its category repeats the evidence code.
      [
        "notified-failure",
        {
          state: "complete",
          notification: { state: "handled", category: "owner_failed", evidence: "owner_failed" },
        },
        { ...none, result: "notified", reason: "owner_failed" },
      ],
      // The lane is settled before the job is restated.
      [
        "notified-early",
        {
          state: "waiting",
          failureCode: "notification_pending",
          notification: {
            state: "handled",
            category: "security",
            evidence: "model_security_alert",
          },
        },
        {
          ...none,
          result: "notified",
          by: "model",
          category: "security",
          reason: "security_alert",
        },
      ],
      [
        "owner",
        { state: "complete", owner: { id: "synthetic-owner", state: "handled" } },
        { ...none, result: "owner", owner: "synthetic-owner" },
      ],
      [
        "owner-early",
        {
          state: "waiting",
          failureCode: "owner_uncertain",
          owner: { id: "synthetic-owner", state: "handled" },
        },
        { ...none, result: "owner", owner: "synthetic-owner" },
      ],
      [
        "declined",
        {
          state: "ignored",
          failureCode: "model_policy_exclusion",
          owner: { id: "synthetic-owner", state: "not_applicable" },
        },
        // A classifier's ignore that no sender note allowed closed nothing: it is left.
        { ...none, result: "left", by: "model", reason: "policy_exclusion" },
      ],
      // A classifier ignore a sender note allowed names the note's reason (ADR 0017 item 12).
      [
        "ignored-model",
        { state: "ignored", failureCode: "model_note_no_value_notice", outcome: "ignore" },
        { ...none, result: "ignored", by: "model", reason: "no_value_notice" },
      ],
      [
        "ignored-rule",
        { state: "ignored", failureCode: "static_rule", ruleId: "synthetic-drop" },
        { ...none, result: "ignored", by: "rule", rule: "synthetic-drop" },
      ],
      [
        "left-rule",
        {
          state: "ignored",
          failureCode: "static_rule",
          ruleId: "synthetic-later",
          outcome: "leave",
        },
        { ...none, result: "left", by: "rule", rule: "synthetic-later" },
      ],
      [
        "left-cutoff",
        { state: "ignored", failureCode: "received_before_cutoff", outcome: "leave" },
        { ...none, result: "left", reason: "received_before_cutoff" },
      ],
      // The configuration's default, or a job written before the rule was kept.
      [
        "ignored-default",
        { state: "ignored", failureCode: "static_rule" },
        { ...none, result: "ignored", by: "rule" },
      ],
      [
        "ignored-gate",
        {
          state: "ignored",
          failureCode: "source_already_notified",
          notification: {
            state: "not_applicable",
            ruleId: "synthetic-alerts",
            category: "security",
          },
        },
        { ...none, result: "left", reason: "source_already_notified" },
      ],
      [
        "held",
        { state: "held", failureCode: "body_not_supported" },
        { ...none, result: "unknown", reason: "body_not_supported" },
      ],
      [
        "held-model",
        { state: "held", failureCode: "model_uncertain" },
        { ...none, result: "unknown", by: "model", reason: "uncertain" },
      ],
      // A later pass found the notification still on its way.
      [
        "pending-held",
        {
          state: "held",
          failureCode: "prior_routing_outcome",
          outcome: "notify",
          notification: { state: "pending" },
        },
        { ...none, result: "pending", reason: "notification_pending" },
      ],
      [
        "pending",
        {
          state: "waiting",
          failureCode: "notification_pending",
          notification: { state: "pending" },
        },
        { ...none, result: "pending", reason: "notification_pending" },
      ],
      [
        "pending-owner",
        {
          state: "waiting",
          failureCode: "owner_pending",
          owner: { id: "synthetic-owner", state: "retry" },
        },
        { ...none, result: "pending", reason: "owner_pending" },
      ],
      [
        "failed",
        { state: "complete", notification: { state: "dead" } },
        { ...none, result: "failed" },
      ],
      [
        "failed-owner",
        { state: "dead", failureCode: "owner_failed" },
        { ...none, result: "failed", reason: "owner_failed" },
      ],
      // The classifier's words, and any ID, are shown only when they are symbols.
      [
        "hostile",
        {
          state: "complete",
          notification: {
            state: "handled",
            ruleId: "<b>Rule</b>",
            category: "<b>Category</b>",
            evidence: "model_<script>",
          },
        },
        { ...none, result: "notified", by: "model" },
      ],
      // The decision marked it as spam (ADR 0021 decision 4), whatever the result.
      [
        "spam-rule",
        {
          state: "ignored",
          failureCode: "static_rule",
          ruleId: "synthetic-spam",
          outcome: "ignore",
          spam: 1,
        },
        { ...none, result: "ignored", by: "rule", rule: "synthetic-spam", spam: true },
      ],
      [
        "spam-model-left",
        { state: "ignored", failureCode: "model_spam", outcome: "leave", spam: 1 },
        { ...none, result: "left", by: "model", reason: "spam", spam: true },
      ],
      [
        "hostile-rule",
        { state: "ignored", failureCode: "static_rule", ruleId: "<b>Rule</b>" },
        { ...none, result: "ignored", by: "rule" },
      ],
      [
        "hostile-owner",
        { state: "complete", owner: { id: "<b>Owner</b>", state: "handled" } },
        null,
      ],
      // Decided for other bytes than the catalog holds now.
      [
        "stale",
        { state: "complete", sourceSha256: "b".repeat(64), notification: { state: "handled" } },
        null,
      ],
      // Complete without a notification or an owner that took it says nothing.
      ["bare", { state: "complete" }, null],
      [
        "bare-declined",
        { state: "complete", owner: { id: "synthetic-owner", state: "not_applicable" } },
        null,
      ],
      ["none", null, null],
    ];
    for (const [index, [name, outcome]] of cases.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- A handful of rows in a fixed order.
      const key = await insertMail(env.MAIL_CATALOG, `synthetic-${name}`, {
        receivedAt: new Date(now - index * 60_000).toISOString(),
      });
      // oxlint-disable-next-line no-await-in-loop -- As above.
      if (outcome) await insertOutcome(env.MAIL_CATALOG, key, outcome);
    }
    // An import that shares a live mail's ID has its own job.
    await insertOutcome(
      env.MAIL_CATALOG,
      await insertMail(env.MAIL_CATALOG, "synthetic-none", {
        sourceKind: "gmail",
        rawKey: "gmail/synthetic/synthetic-none/raw.eml",
      }),
      { state: "held", failureCode: "body_not_supported" },
    );
    const result = ready(await mail().list(null));
    expect(result.rows.map((row) => [row.id, row.outcome])).toEqual(
      cases.map(([name, , outcome]) => [`mail_synthetic-${name}`, outcome]),
    );
    // Nothing a notification granted of the mail comes with its classification.
    expect(JSON.stringify(result)).not.toContain("granted");
    // The outcome: operator of the list and of the search selects by the same result.
    for (const value of SEARCH_OUTCOMES) {
      const ids = cases.flatMap(([name, , outcome]) =>
        ((outcome as { result?: string } | null)?.result ?? "none") === value
          ? [`mail_synthetic-${name}`]
          : [],
      );
      // oxlint-disable-next-line no-await-in-loop -- A handful of results in turn.
      const listed = ready(await mail().list(null, `outcome:${value}`));
      expect([value, listed.rows.map((row) => row.id)]).toEqual([value, ids]);
      // oxlint-disable-next-line no-await-in-loop -- As above.
      const searched = await searchMail(env, reader, { query: `outcome:${value}` });
      expect([value, searched.emails.map((row) => row.id)]).toEqual([value, ids]);
    }
    // A state this code does not know says nothing.
    expect(
      mailOutcome({
        state: "synthetic",
        job_failure_code: null,
        job_rule_id: null,
        job_outcome: null,
        job_spam: null,
        notification_state: null,
        notification_failure_code: null,
        notification_rule_id: null,
        notification_category: null,
        notification_evidence: null,
        owner: null,
      }),
    ).toBeNull();
  });

  it("names the deciding rule by the label the active rules give it", async () => {
    const config = {
      schemaVersion: 1,
      adoptions: [],
      rules: [
        {
          id: "synthetic-sign-in",
          priority: 10,
          match: 'subject.contains("code")',
          outcome: "notify",
          category: "security",
          label: "Sign-in code",
        },
        { id: "synthetic-quiet", priority: 20, match: "true", outcome: "ignore" },
      ],
      fallback: "unresolved",
    };
    const artifact = (configJson: string) =>
      JSON.stringify({
        revision: 1,
        generation: 1,
        enabled: true,
        routing: { configJson, manifests: [] },
      });
    await storeRuleSet(artifact(JSON.stringify(config)));
    try {
      const cases = [
        ["labelled", "synthetic-sign-in", "Sign-in code"],
        // No label, and a rule no longer among the active ones: the screens use the ID.
        ["unlabelled", "synthetic-quiet", null],
        ["removed", "synthetic-removed", null],
      ] as const;
      for (const [index, [name, ruleId]] of cases.entries()) {
        // oxlint-disable-next-line no-await-in-loop -- Three rows in a fixed order.
        const key = await insertMail(env.MAIL_CATALOG, `synthetic-${name}`, {
          receivedAt: new Date(now - index * 60_000).toISOString(),
        });
        // oxlint-disable-next-line no-await-in-loop -- As above.
        await insertOutcome(env.MAIL_CATALOG, key, {
          state: "ignored",
          failureCode: "static_rule",
          ruleId,
        });
      }
      expect(
        ready(await mail().list(null)).rows.map((row) => [row.outcome?.rule, row.outcome?.label]),
      ).toEqual(cases.map(([, ruleId, label]) => [ruleId, label]));
      expect(await mail().read("mail_synthetic-labelled")).toMatchObject({
        mail: { outcome: { rule: "synthetic-sign-in", label: "Sign-in code" } },
      });
      const searched = await mail().search("subject:synthetic-labelled", null);
      if (searched.status !== "ready") throw new Error(searched.status);
      expect(searched.rows.map((row) => row.outcome?.label)).toEqual(["Sign-in code"]);
      // The MCP read says the same in full and metadata, to `mail:read` alone.
      const outcome = {
        result: "ignored",
        by: "rule",
        rule: "synthetic-sign-in",
        label: "Sign-in code",
        category: null,
        owner: null,
        reason: null,
        spam: false,
      };
      await env.MAIL_ARCHIVE.put(
        "synthetic/body-json",
        JSON.stringify({ text: "Body.", html: null }),
      );
      for (const format of ["full", "metadata"] as const)
        // oxlint-disable-next-line no-await-in-loop -- Two formats of one mail.
        expect(await readMail(env, reader, "mail_synthetic-labelled", format)).toMatchObject({
          routing_outcome: outcome,
        });
      for (const format of ["minimal", "raw"] as const)
        expect(
          // oxlint-disable-next-line no-await-in-loop -- Two formats of one mail.
          await readMail(env, reader, "mail_synthetic-labelled", format),
        ).not.toHaveProperty("routing_outcome");
      // One request reads the rules' labels once, whatever number of mail it reads.
      let reads = 0;
      const counted = (database: D1Database | D1DatabaseSession): D1Database =>
        new Proxy(database, {
          get(inner, key) {
            const member = Reflect.get(inner, key, inner) as unknown;
            if (key === "withSession")
              return (constraint?: string) =>
                counted((inner as D1Database).withSession(constraint as never));
            if (key === "prepare")
              return (query: string) => {
                if (query.includes("label FROM routing_rule_versions")) reads += 1;
                return inner.prepare(query);
              };
            return typeof member === "function" ? member.bind(inner) : member;
          },
        }) as D1Database;
      const labels = ruleLabelReader({ MAIL_CATALOG: counted(env.MAIL_CATALOG) });
      for (const id of ["mail_synthetic-labelled", "mail_synthetic-removed"])
        // oxlint-disable-next-line no-await-in-loop -- Two mail of one request.
        await readMail(env, reader, id, "metadata", undefined, labels);
      expect(reads).toBe(1);
      // Imported mail has none, whatever its key's records say.
      const imported = await insertMail(env.MAIL_CATALOG, "synthetic-imported", {
        sourceKind: "gmail",
        receivedAt: new Date(now - 3_600_000).toISOString(),
      });
      await insertOutcome(env.MAIL_CATALOG, imported, {
        state: "ignored",
        failureCode: "static_rule",
        ruleId: "synthetic-sign-in",
      });
      expect(await readMail(env, reader, "mail_synthetic-imported", "metadata")).toMatchObject({
        routing_outcome: null,
      });
      expect(await readMail(env, reader, "mail_synthetic-removed", "metadata")).toMatchObject({
        routing_outcome: { rule: "synthetic-removed", label: null },
      });
      // A label the pattern refuses is not shown; the list still shows.
      await env.MAIL_CATALOG.prepare(
        "UPDATE routing_rule_versions SET label='bad\u202elabel'",
      ).run();
      expect(ready(await mail().list(null)).rows.map((row) => row.outcome?.label ?? null)).toEqual([
        null,
        null,
        null,
      ]);
      // Mail the routing has not decided on yet has none.
      await insertMail(env.MAIL_CATALOG, "synthetic-undecided", {
        receivedAt: new Date(now).toISOString(),
      });
      expect(await readMail(env, reader, "mail_synthetic-undecided", "metadata")).toMatchObject({
        routing_outcome: null,
      });
    } finally {
      await env.MAIL_ARCHIVE.delete("synthetic/body-json");
      await clearRoutingConfiguration();
    }
  });

  it("narrows the list to mail that was not notified, an owner's included (-outcome:notified)", async () => {
    const outcomes: [string, Parameters<typeof insertOutcome>[2] | null][] = [
      ["notified", { state: "complete", notification: { state: "handled" } }],
      ["handled", { state: "complete", notification: { state: "handled" } }],
      ["notified-early", { state: "waiting", notification: { state: "handled" } }],
      ["owner", { state: "complete", owner: { id: "synthetic-owner", state: "handled" } }],
      ["ignored", { state: "ignored", failureCode: "model_policy_exclusion" }],
      ["declined", { state: "ignored", owner: { id: "synthetic-owner", state: "not_applicable" } }],
      ["gated", { state: "ignored", notification: { state: "not_applicable" } }],
      ["held", { state: "held", failureCode: "body_not_supported" }],
      ["pending", { state: "complete", notification: { state: "pending" } }],
      ["failed", { state: "complete", notification: { state: "dead" } }],
      // A notification of other bytes than the catalog holds now does not count.
      [
        "stale",
        { state: "complete", sourceSha256: "b".repeat(64), notification: { state: "handled" } },
      ],
      [
        "stale-owner",
        {
          state: "complete",
          sourceSha256: "b".repeat(64),
          owner: { id: "synthetic-owner", state: "handled" },
        },
      ],
      ["unrouted", null],
    ];
    for (const [index, [name, outcome]] of outcomes.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- A handful of rows in a fixed order.
      const key = await insertMail(env.MAIL_CATALOG, `synthetic-${name}`, {
        receivedAt: new Date(now - index * 60_000).toISOString(),
      });
      // oxlint-disable-next-line no-await-in-loop -- As above.
      if (outcome) await insertOutcome(env.MAIL_CATALOG, key, outcome);
    }
    const shown = async (show?: string) =>
      ready(await mail().list(null, show)).rows.map((row) =>
        row.id.slice("mail_synthetic-".length),
      );
    expect(await shown()).toHaveLength(outcomes.length);
    expect(await shown("")).toHaveLength(outcomes.length);
    const narrowed = ready(await mail().list(null, "-outcome:notified"));
    expect(await shown("-outcome:notified")).toEqual([
      "owner",
      "ignored",
      "declined",
      "gated",
      "held",
      "pending",
      "failed",
      "stale",
      "stale-owner",
      "unrouted",
    ]);
    // The filter and the outcome line agree: no row left in says it was notified.
    expect(narrowed.rows.map((row) => row.outcome?.result ?? null)).not.toContain("notified");
    // The other live operators narrow it the same way the search tools read them.
    expect(await shown("outcome:owner")).toEqual(["owner"]);
    expect(await shown("outcome:Failed")).toEqual(["failed"]);
    expect(await shown("outcome:failed,owner")).toEqual(["owner", "failed"]);
    expect(await shown("outcome:none")).toEqual(["stale", "stale-owner", "unrouted"]);
    expect(await shown("-outcome:notified,owner")).toEqual(
      await shown("-outcome:notified -outcome:owner"),
    );
    expect(await shown("-outcome:notified -outcome:owner")).not.toContain("owner");
    // Words and operators the list does not read itself are the search's.
    for (const query of ["invoice", "from:bob", "-is:spam", "has:attachment is:todo", "is:starred"])
      // oxlint-disable-next-line no-await-in-loop -- A few queries in turn.
      expect(await mail().list(null, query)).toEqual({ status: "invalid", reason: "operator" });
  });

  it("pages through the narrowed list without skipping or repeating mail", async () => {
    const newest = "2026-12-01T01:00:00.000Z";
    // Every original here has an accepted notification.
    await insertManyMail(
      env.MAIL_CATALOG,
      "email_routing",
      numbered("synthetic-sent", 120, newest),
    );
    // Between them, mail whose job has neither lane, more than one page of it.
    const quiet = Array.from({ length: 53 }, (_, index) => ({
      id: `synthetic-quiet-${String(index).padStart(4, "0")}`,
      receivedAt: minutesBefore(newest, index * 2),
    }));
    await insertManyMail(env.MAIL_CATALOG, "email_routing", quiet);
    await env.MAIL_CATALOG.exec(
      "DELETE FROM plugin_deliveries WHERE raw_key LIKE 'synthetic/synthetic-quiet-%'",
    );
    const ids: string[] = [];
    let page: string | null = null;
    let pages = 0;
    do {
      // oxlint-disable-next-line no-await-in-loop -- Pages follow one another.
      const result = ready(await mail().list(page, "-outcome:notified"));
      ids.push(...result.rows.map((row) => row.id));
      page = result.older;
      pages += 1;
    } while (page !== null);
    expect(pages).toBe(2);
    expect(ids).toEqual(quiet.map((row) => `mail_${row.id}`));
    // The walk passes the notified mail between the rows it keeps. A page that fills
    // stops at its end: older and imported mail adds nothing to it.
    const cost = async (from: string | null = null) => {
      const { counter, environment } = countingEnvironment();
      const result = ready(
        await webMail(environment, reader, "UTC").list(from, "-outcome:notified"),
      );
      return { rowsRead: counter.rowsRead, older: result.older };
    };
    await repairMailListItems(env, Infinity);
    const { rowsRead: before, older: second } = await cost();
    const last = (await cost(second)).rowsRead;
    await insertManyMail(
      env.MAIL_CATALOG,
      "email_routing",
      numbered("synthetic-older", 400, "2026-11-01T00:00:00.000Z"),
    );
    await insertManyMail(env.MAIL_CATALOG, "gmail", numbered("synthetic-import", 300, newest));
    await repairMailListItems(env, Infinity);
    expect((await cost()).rowsRead).toBe(before);
    // A page that does not fill reads on to the oldest live mail: the 400 older
    // notified ones here, one row each.
    const longer = (await cost(second)).rowsRead;
    expect(longer).toBeGreaterThan(last);
    expect(longer - last).toBeLessThan(400 * 1.5);
    // About 180: 51 rows kept and the 100 notified ones between them.
    expect(before).toBeLessThan(250);
  });

  it("keeps one row per original, also for two deliveries of one message", async () => {
    const keys = await Promise.all(
      ["synthetic-copy-a", "synthetic-copy-b"].map((id) => insertMail(env.MAIL_CATALOG, id)),
    );
    // The same message twice: the MCP search would show one representative.
    await env.MAIL_CATALOG.batch(
      keys.map((key) =>
        env.MAIL_CATALOG.prepare(
          `INSERT INTO mail_identity(raw_key,identity_version,raw_sha256,status,group_id,group_rule,indexed_at)
           VALUES(?,?,?,'complete','synthetic-group','message_id_dkim','2026-12-11T03:00:00.000Z')`,
        ).bind(key, IDENTITY_VERSION, "a".repeat(64)),
      ),
    );
    const collapsed = await searchMail(env, reader, { archive_source: "email_routing" });
    expect(collapsed.emails).toHaveLength(1);
    expect(ready(await mail().list(null)).rows).toHaveLength(2);
  });

  it("reads untrusted metadata of any shape as missing fields", async () => {
    const shapes: unknown[] = [
      null,
      "text",
      [],
      { subject: 7, from: "sender", to: "recipient" },
      { subject: { nested: true }, from: { name: 1, address: ["x"] }, to: [null, 3, {}] },
      { subject: "Kept", from: { name: "", address: "" }, to: [{ address: "" }] },
    ];
    for (const [index, metadata] of shapes.entries())
      // oxlint-disable-next-line no-await-in-loop -- A handful of rows in a fixed order.
      await insertMail(env.MAIL_CATALOG, `synthetic-shape-${index}`, {
        receivedAt: `2026-12-11T03:00:0${index}.000Z`,
        metadata,
      });
    const { rows } = ready(await mail().list(null));
    expect(rows.map((row) => [row.subject, row.from, row.to])).toEqual([
      ["Kept", null, null],
      ...Array.from({ length: 5 }, () => [null, null, null]),
    ]);
  });

  it("continues through older pages and refuses what is not a position", async () => {
    expect(WEB_MAIL_LIMITS.rows).toBe(50);
    const newest = "2026-12-01T01:00:00.000Z";
    await insertManyMail(env.MAIL_CATALOG, "email_routing", numbered("synthetic", 53, newest));
    const first = ready(await mail().list(null));
    expect(first.rows).toHaveLength(50);
    expect(first.rows[0]!.id).toBe("mail_synthetic-0000");
    expect(first.older).toBe(positionOf([minutesBefore(newest, 49), "mail_synthetic-0049"]));
    const second = ready(await mail().list(first.older));
    expect(second.rows.map((row) => row.id)).toEqual([
      "mail_synthetic-0050",
      "mail_synthetic-0051",
      "mail_synthetic-0052",
    ]);
    expect(second.older).toBeNull();
    // Exactly one page of mail has no older page.
    expect(
      ready(await mail().list(positionOf([minutesBefore(newest, 2), "mail_synthetic-0002"]))).older,
    ).toBeNull();

    const standard = btoa(JSON.stringify([newest, "mail_synthetic-0002"]));
    expect(standard).toMatch(/=$/);
    for (const page of [
      "",
      "not a position",
      "x".repeat(WEB_MAIL_LIMITS.pageCharacters + 1),
      // A page token of the MCP search.
      btoa(JSON.stringify({ query: "[]", after: ["", ""] })),
      positionOf({ time: newest, id: "mail_synthetic-0002" }),
      positionOf([newest]),
      positionOf([newest, "mail_synthetic-0002", "more"]),
      positionOf([7, "mail_synthetic-0002"]),
      positionOf([newest, "synthetic-0002"]),
      positionOf([newest, "mail_' OR 1=1 --"]),
      positionOf(["9".repeat(65), "mail_synthetic-0002"]),
      positionOf(null),
      // A position in base64 that is not base64url, and one longer than the limit.
      standard,
      positionOf(JSON.stringify([newest, "mail_synthetic-0002"]).padEnd(360)),
      // Bytes that are not UTF-8, and text that is not JSON.
      "_w",
      positionOf("text").slice(0, -2),
    ])
      // oxlint-disable-next-line no-await-in-loop -- A few short calls.
      expect([page, await mail().list(page)]).toEqual([page, { status: "page_gone" }]);
  });

  it("reads upwards from any page to the newest without skipping or repeating mail", async () => {
    const newest = "2026-12-01T01:00:00.000Z";
    // Two equal times across a page boundary, and mail without a time at the bottom.
    await insertManyMail(env.MAIL_CATALOG, "email_routing", [
      ...numbered("synthetic", 120, newest).map((row, index) =>
        index === 49 || index === 50 ? { ...row, receivedAt: minutesBefore(newest, 49) } : row,
      ),
      { id: "synthetic-none", receivedAt: null },
    ]);
    const { ids } = await everyPage();
    expect(ids).toHaveLength(121);
    // The newest page has nothing above it; a page further down has.
    const first = ready(await mail().list(null));
    expect(first.newer).toBeNull();
    const second = ready(await mail().list(first.older));
    expect(second.newer).toBe(positionOf([second.rows[0]!.receivedAt, second.rows[0]!.id]));
    // From the last page, upwards page by page.
    let page = ready(await mail().list(second.older));
    expect(page.older).toBeNull();
    const upwards = [...page.rows.map((row) => row.id)];
    let newer = page.newer;
    let pages = 0;
    while (newer !== null) {
      // oxlint-disable-next-line no-await-in-loop -- Pages follow one another.
      page = ready(await mail().list(newer, "", "newer"));
      upwards.unshift(...page.rows.map((row) => row.id));
      expect(page.rows.length).toBeLessThanOrEqual(WEB_MAIL_LIMITS.rows);
      // Downwards from any of them continues below them.
      expect(page.older).not.toBeNull();
      newer = page.newer;
      pages += 1;
    }
    expect(pages).toBeGreaterThan(1);
    expect(upwards).toEqual(ids);
    // Above the newest row there is nothing, and the page says where older mail goes on.
    const top = ready(await mail().list(positionOf([newest, "mail_synthetic-0000"]), "", "newer"));
    expect(top).toMatchObject({
      rows: [],
      newer: null,
      older: positionOf([newest, "mail_synthetic-0000"]),
    });
    // Below the last row there is nothing, yet the mail above it is still there to read.
    const bottom = positionOf(["", "mail_synthetic-none"]);
    expect(ready(await mail().list(bottom))).toMatchObject({
      rows: [],
      older: null,
      newer: bottom,
    });
    // The narrowed list reads upwards too, and a position is checked as downwards.
    const narrowed = ready(await mail().list(second.older, "-outcome:notified", "newer"));
    expect(narrowed.rows).toEqual([]);
    expect(await mail().list("not a position", "", "newer")).toEqual({ status: "page_gone" });
  });

  it("counts a mail's attachments as files, not its body parts or the images its HTML shows", async () => {
    const part = (fields: Record<string, unknown>) => ({
      index: 0,
      key: "synthetic/part",
      size: 1,
      sha256: "a".repeat(64),
      filename: null,
      mimeType: "application/octet-stream",
      ...fields,
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-files", {
      attachments: [
        part({ filename: "report.pdf", mimeType: "application/pdf" }),
        // A picture attached with a name, even one the HTML could show.
        part({
          filename: "photo.jpg",
          mimeType: "image/jpeg",
          contentId: "<photo@example.invalid>",
        }),
        // The logo the HTML shows, and a body text part too large for the body.
        part({ mimeType: "image/png", contentId: "<logo@example.invalid>" }),
        part({ mimeType: "text/plain", representation: "mime-body-text-part" }),
        // A nameless part that is no image is still a file.
        part({ mimeType: "application/zip" }),
      ],
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-no-files", {
      receivedAt: "2026-12-11T02:00:00.000Z",
    });
    expect(ready(await mail().list(null)).rows.map((row) => [row.id, row.files])).toEqual([
      ["mail_synthetic-files", 3],
      ["mail_synthetic-no-files", 0],
    ]);
  });

  it("neither skips nor repeats mail whose times are equal or missing", async () => {
    const newest = "2026-12-01T01:00:00.000Z";
    const tied = minutesBefore(newest, 48);
    await insertManyMail(env.MAIL_CATALOG, "email_routing", [
      ...numbered("synthetic-a", 48, newest),
      // The first page ends between mails of one time.
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `synthetic-b-${index}`,
        receivedAt: tied,
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        id: `synthetic-c-${index}`,
        receivedAt: null,
      })),
    ]);
    expect(await everyPage()).toEqual({
      pages: 2,
      ids: [
        ...numbered("mail_synthetic-a", 48, newest).map((row) => row.id),
        ...[4, 3, 2, 1, 0].map((index) => `mail_synthetic-b-${index}`),
        ...[3, 2, 1, 0].map((index) => `mail_synthetic-c-${index}`),
      ],
    });

    await clearMail(env.MAIL_CATALOG);
    // Every page ends between mails without a time.
    const untimed = Array.from({ length: 103 }, (_, index) => ({
      id: `synthetic-${String(index).padStart(4, "0")}`,
      receivedAt: null,
    }));
    await insertManyMail(env.MAIL_CATALOG, "email_routing", untimed);
    expect(await everyPage()).toEqual({
      pages: 3,
      ids: untimed.map((row) => `mail_${row.id}`).toReversed(),
    });
  });

  it("reads a number of catalog rows that does not grow with the catalog", async () => {
    const newest = "2026-12-01T01:00:00.000Z";
    await insertManyMail(
      env.MAIL_CATALOG,
      "email_routing",
      numbered("synthetic-live", 120, newest),
    );
    await insertManyMail(env.MAIL_CATALOG, "gmail", numbered("synthetic-import", 300, newest));
    const cost = async (page: string | null) => {
      const { counter, environment } = countingEnvironment();
      const result = ready(await webMail(environment, reader, "UTC").list(page));
      return { rowsRead: counter.rowsRead, older: result.older };
    };
    // Marked items are brought up to date once; the reads below measure the list alone.
    await repairMailListItems(env, Infinity);
    const first = await cost(null);
    const second = await cost(first.older);
    await insertManyMail(
      env.MAIL_CATALOG,
      "email_routing",
      numbered("synthetic-older", 400, "2026-11-01T00:00:00.000Z"),
    );
    await insertManyMail(
      env.MAIL_CATALOG,
      "gmail",
      numbered("synthetic-more", 400, "2026-12-02T00:00:00.000Z"),
    );
    // Newer live mail pushes the second page down the list.
    await insertManyMail(
      env.MAIL_CATALOG,
      "email_routing",
      numbered("synthetic-newer", 400, "2026-12-03T00:00:00.000Z"),
    );
    await repairMailListItems(env, Infinity);
    expect((await cost(null)).rowsRead).toBe(first.rowsRead);
    expect((await cost(first.older)).rowsRead).toBe(second.rowsRead);
    // About 75: 51 items, and the few reads beside them.
    expect(Math.max(first.rowsRead, second.rowsRead)).toBeLessThan(120);
  });

  it("says of a mail whether it answers another one", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-answer", {
      metadata: { inReplyTo: "<asked@example.invalid>" },
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-no-answer", { metadata: { inReplyTo: " " } });
    const answers = async (id: string) => {
      const read = await mail().read(id);
      return read.status === "ready" ? read.mail.answers : read.status;
    };
    expect(await answers("mail_synthetic-answer")).toBe(true);
    expect(await answers("mail_synthetic-no-answer")).toBe(false);
  });

  it("reads one mail for its page: headers, code, outcome, text and attachment names", async () => {
    await env.MAIL_ARCHIVE.put("synthetic/page/text", "Hello.\n\nYour sign-in code is L-236213.\n");
    const key = await insertMail(env.MAIL_CATALOG, "synthetic-page", {
      receivedAt: "2026-12-11T06:30:00.000Z",
      metadata: {
        subject: "Your sign-in code",
        from: { name: "Synthetic Sender", address: "sender@example.invalid" },
        to: [
          { name: "", address: "first@example.invalid" },
          { name: "", address: "second@example.invalid" },
        ],
        cc: [{ name: "", address: "copy@example.invalid" }],
      },
      preview: "Hello. Your sign-in code is L-236213.",
      code: { value: "236213", display: "L-236213" },
      bodyTextKey: "synthetic/page/text",
      // An HTML part beside a text part is not read.
      bodyHtmlKey: "synthetic/page/absent",
      attachments: [
        {
          index: 0,
          filename: "statement.pdf",
          mimeType: "application/pdf",
          key: "synthetic/page/attachment",
          size: 48_213,
          sha256: "b".repeat(64),
        },
        { index: 1, filename: null, mimeType: 7, key: "synthetic/page/other", size: "large" },
        // Written without an index: shown, not downloaded. A direction mark is no part of
        // the name shown.
        {
          filename: `invoice${String.fromCodePoint(0x202e)}fdp.exe`,
          mimeType: "application/pdf",
          key: "x",
          size: 1,
        },
        ...(
          [
            [3, "photo.jpg", "image/jpeg", 2048],
            [4, "scan.PNG", "application/octet-stream", 2048],
            [5, "logo.svg", "image/svg+xml", 2048],
            [6, "notes.txt", "application/octet-stream", 2048],
            [7, "huge.jpg", "image/jpeg", MAIL_PAGE_LIMITS.inlineBytes + 1],
          ] as const
        ).map(([index, filename, mimeType, size]) => ({
          index,
          filename,
          mimeType,
          key: `synthetic/page/part-${index}`,
          size,
          sha256: "c".repeat(64),
        })),
      ],
    });
    await insertOutcome(env.MAIL_CATALOG, key, {
      state: "complete",
      notification: {
        state: "handled",
        ruleId: "synthetic-sign-in",
        category: "security",
        evidence: "static_rule",
      },
    });
    expect(await mail().read("mail_synthetic-page")).toEqual({
      status: "ready",
      now,
      timeZone: "Asia/Tokyo",
      mail: {
        id: "mail_synthetic-page",
        receivedAt: "2026-12-11T06:30:00.000Z",
        from: { name: "Synthetic Sender", address: "sender@example.invalid" },
        to: ["first@example.invalid", "second@example.invalid"],
        cc: ["copy@example.invalid"],
        // A received mail seldom has a Bcc; this one has none.
        bcc: [],
        // Inserted without its receipt: no envelope.
        deliveredTo: null,
        subject: "Your sign-in code",
        code: {
          value: "236213",
          display: "L-236213",
          expiresAt: "2026-12-11T07:00:00.000Z",
          stated: false,
          expired: true,
        },
        signIn: null,
        reservations: [],
        state: null,
        logo: null,
        outcome: {
          result: "notified",
          by: "rule",
          rule: "synthetic-sign-in",
          // No active rules here name it (see "names the deciding rule…").
          label: null,
          category: "security",
          owner: null,
          reason: null,
          spam: false,
        },
        body: {
          text: "Hello.\n\nYour sign-in code is L-236213.\n",
          from: "text",
          truncated: false,
          omitted: 0,
        },
        // The page shows the HTML part in its frame (src/mail/mail-html.ts), not here.
        html: true,
        answers: false,
        // Not treated as spam: its remote images load by themselves (ADR 0019).
        remoteImagesHeld: false,
        attachments: [
          {
            name: "statement.pdf",
            type: "application/pdf",
            size: 48_213,
            download: "/api/web/mail/mail_synthetic-page/attachment/0",
            image: null,
            // Drawn as a PDF in the page.
            pdf: "/api/web/mail/mail_synthetic-page/pdf/0",
          },
          // Stored values of another type read as unknown.
          {
            name: null,
            type: "application/octet-stream",
            size: 0,
            download: "/api/web/mail/mail_synthetic-page/attachment/1",
            image: null,
            pdf: null,
          },
          {
            name: "invoice fdp.exe",
            type: "application/pdf",
            size: 1,
            download: null,
            image: null,
            pdf: null,
          },
          // Shown as an image: declared as one, or a file of no type named as one.
          {
            name: "photo.jpg",
            type: "image/jpeg",
            size: 2048,
            download: "/api/web/mail/mail_synthetic-page/attachment/3",
            image: "/api/web/mail/mail_synthetic-page/inline/3",
            pdf: null,
          },
          {
            name: "scan.PNG",
            type: "application/octet-stream",
            size: 2048,
            download: "/api/web/mail/mail_synthetic-page/attachment/4",
            image: "/api/web/mail/mail_synthetic-page/inline/4",
            pdf: null,
          },
          // Not shown: an SVG, a file of no type with another name, one recorded too large.
          {
            name: "logo.svg",
            type: "image/svg+xml",
            size: 2048,
            download: "/api/web/mail/mail_synthetic-page/attachment/5",
            image: null,
            pdf: null,
          },
          {
            name: "notes.txt",
            type: "application/octet-stream",
            size: 2048,
            download: "/api/web/mail/mail_synthetic-page/attachment/6",
            image: null,
            pdf: null,
          },
          {
            name: "huge.jpg",
            type: "image/jpeg",
            size: MAIL_PAGE_LIMITS.inlineBytes + 1,
            download: "/api/web/mail/mail_synthetic-page/attachment/7",
            image: null,
            pdf: null,
          },
        ],
      },
    });
    // The details a tap opens are read apart from the page.
    expect(await mail().details("mail_synthetic-page")).toEqual({
      status: "ready",
      now,
      timeZone: "Asia/Tokyo",
      sender: {
        from: { name: "Synthetic Sender", address: "sender@example.invalid" },
        replyTo: [],
        live: true,
        // A mail inserted without its receipt (test/mail-auth.test.ts reads one).
        envelopeFrom: null,
        envelopeTo: null,
        relayed: false,
        // A live mail whose original is not stored here (test/mail-auth.test.ts).
        auth: null,
        // Not checked (test/bimi-view.test.ts).
        bimi: null,
        // No signature (test/smime-view.test.ts).
        smime: null,
      },
      // The handling needs mail:routing (test/mail-handling.test.ts).
      handling: null,
    });
    expect(await mail().details("mail_synthetic-none")).toEqual({ status: "not_found" });
    expect(await mail().details("not-a-mail-id")).toEqual({ status: "not_found" });
  });

  it("shows the envelope recipient beside the headers only when they do not name it", async () => {
    const key = await insertMail(env.MAIL_CATALOG, "synthetic-envelope", {
      metadata: {
        subject: "Release notes",
        from: { name: "", address: "list@example.invalid" },
        to: [{ name: "", address: "Team@Example.invalid" }],
      },
    });
    const receipt = (to: string, reason?: string) =>
      env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET receipt_snapshot=?,forward_status='skipped' WHERE raw_key=?",
      )
        .bind(
          JSON.stringify({
            schemaVersion: 4,
            envelope: { from: "bounce@example.invalid", to },
            ...(reason ? { forward: { status: "skipped", reason } } : {}),
          }),
          key,
        )
        .run();
    const page = async () => {
      const result = await mail().read("mail_synthetic-envelope");
      return result.status === "ready" ? result.mail.deliveredTo : result.status;
    };
    // An empty To, a list or a Bcc: the headers do not say where it arrived.
    await receipt("me@example.invalid");
    expect(await page()).toBe("me@example.invalid");
    const details = await mail().details("mail_synthetic-envelope");
    expect(details.status === "ready" && details.sender?.envelopeTo).toBe("me@example.invalid");
    // Named in the To, whatever its letter case: no extra line.
    await receipt("team@example.invalid");
    expect(await page()).toBeNull();
    // Gmail forwarded it to fumi's own address: nothing to show beside the headers.
    await receipt("me@example.invalid", "gmail_relay");
    expect(await page()).toBeNull();
  });

  it("reads an HTML-only mail as text, and no more of a long body than its limit", async () => {
    await env.MAIL_ARCHIVE.put(
      "synthetic/page/html",
      "<html><body><p>Your order <b>shipped</b>.</p><script>synthetic()</script><p>Thank you.</p></body></html>",
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-html", { bodyHtmlKey: "synthetic/page/html" });
    const html = await mail().read("mail_synthetic-html");
    if (html.status !== "ready") throw new Error(html.status);
    expect(html.mail.body).toMatchObject({ from: "html", truncated: false });
    expect(html.mail.body!.text).toContain("Your order shipped.");
    expect(html.mail.body!.text).toContain("Thank you.");
    expect(html.mail.body!.text).not.toContain("synthetic()");
    expect(html.mail.body!.text).not.toContain("<");

    // A long text part: the first bytes only, without the character the cut split.
    const long = `${"a".repeat(MAIL_PAGE_LIMITS.textBytes - 1)}あ${"b".repeat(100)}`;
    await env.MAIL_ARCHIVE.put("synthetic/page/long", long);
    await insertMail(env.MAIL_CATALOG, "synthetic-long", { bodyTextKey: "synthetic/page/long" });
    const cut = await mail().read("mail_synthetic-long");
    if (cut.status !== "ready") throw new Error(cut.status);
    expect(cut.mail.body).toEqual({
      text: "a".repeat(MAIL_PAGE_LIMITS.textBytes - 1),
      from: "text",
      truncated: true,
      omitted: 0,
    });
    // A long HTML part: cut at its own, larger limit.
    await env.MAIL_ARCHIVE.put(
      "synthetic/page/long-html",
      `<p>${"c".repeat(MAIL_PAGE_LIMITS.htmlBytes)}</p><p>Never read.</p>`,
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-long-html", {
      bodyHtmlKey: "synthetic/page/long-html",
    });
    const cutHtml = await mail().read("mail_synthetic-long-html");
    if (cutHtml.status !== "ready") throw new Error(cutHtml.status);
    expect(cutHtml.mail.body).toMatchObject({ from: "html", truncated: true, omitted: 0 });
    expect(cutHtml.mail.body!.text).toBe("c".repeat(MAIL_PAGE_LIMITS.htmlBytes - 3));

    // A text part beyond the extractor's budget is kept beside the attachments: the page
    // counts it and does not list it as an attachment.
    await insertMail(env.MAIL_CATALOG, "synthetic-text-part", {
      attachments: [
        {
          index: 0,
          filename: null,
          mimeType: "text/plain",
          key: "synthetic/page/text-part",
          size: 3_000_000,
          sha256: "c".repeat(64),
          representation: "mime-body-text-part",
          charset: "utf-8",
        },
        {
          index: 1,
          filename: "notes.txt",
          mimeType: "text/plain",
          key: "synthetic/page/notes",
          size: 12,
          sha256: "d".repeat(64),
          representation: "mime-decoded-attachment",
        },
      ],
    });
    expect(await mail().read("mail_synthetic-text-part")).toMatchObject({
      status: "ready",
      mail: {
        body: { text: "", from: "text", truncated: false, omitted: 1 },
        attachments: [
          {
            name: "notes.txt",
            type: "text/plain",
            size: 12,
            download: "/api/web/mail/mail_synthetic-text-part/attachment/1",
          },
        ],
      },
    });

    // Neither part: a mail without a body. An empty part: an empty body.
    await insertMail(env.MAIL_CATALOG, "synthetic-bare");
    await env.MAIL_ARCHIVE.put("synthetic/page/empty", "");
    await insertMail(env.MAIL_CATALOG, "synthetic-empty", { bodyTextKey: "synthetic/page/empty" });
    for (const id of ["mail_synthetic-bare", "mail_synthetic-empty"])
      // oxlint-disable-next-line no-await-in-loop -- Two reads in a fixed order.
      expect(await mail().read(id)).toMatchObject({
        status: "ready",
        mail: { body: { text: "", from: "text", truncated: false, omitted: 0 }, html: false },
      });
  });

  it("reads a mail's HTML for its frame, and the text for when it cannot be cleaned", async () => {
    await env.MAIL_ARCHIVE.put("synthetic/frame/html", "<p>Your <b>order</b> shipped.</p>");
    await env.MAIL_ARCHIVE.put("synthetic/frame/text", "Your order shipped, as text.");
    await insertMail(env.MAIL_CATALOG, "synthetic-both", {
      bodyHtmlKey: "synthetic/frame/html",
      bodyTextKey: "synthetic/frame/text",
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-html-only", {
      bodyHtmlKey: "synthetic/frame/html",
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-text-only", {
      bodyTextKey: "synthetic/frame/text",
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-html-lost", {
      bodyHtmlKey: "synthetic/frame/lost",
    });
    const both = await readMailHtml(env, reader, "mail_synthetic-both");
    expect(both?.html).toBe("<p>Your <b>order</b> shipped.</p>");
    expect(await both?.text()).toBe("Your order shipped, as text.");
    const htmlOnly = await readMailHtml(env, reader, "mail_synthetic-html-only");
    expect(await htmlOnly?.text()).toBe("Your order shipped.");
    expect(await readMailHtml(env, reader, "mail_synthetic-text-only")).toBeNull();
    expect(await readMailHtml(env, reader, "mail_synthetic-html-lost")).toBeNull();
    // No more than the extractor keeps of a body part.
    await env.MAIL_ARCHIVE.put(
      "synthetic/frame/long",
      `${"d".repeat(MAIL_PAGE_LIMITS.frameBytes)}never read`,
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-html-long", {
      bodyHtmlKey: "synthetic/frame/long",
    });
    const long = await readMailHtml(env, reader, "mail_synthetic-html-long");
    expect(long?.html).toBe("d".repeat(MAIL_PAGE_LIMITS.frameBytes));
    await expect(readMailHtml(env, reader, "mail_synthetic-absent")).rejects.toMatchObject({
      code: "message_not_found",
    });
    const importer: MailPrincipal = { ...reader, scopes: ["mail:import"] };
    await expect(readMailHtml(env, importer, "mail_synthetic-both")).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("reads an attachment to download, only from the current extraction", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.4 synthetic");
    await env.MAIL_ARCHIVE.put("synthetic/download/pdf", pdf);
    const part = (index: number, entry: Record<string, unknown>) => ({
      index,
      filename: "statement.pdf",
      mimeType: "application/pdf",
      key: "synthetic/download/pdf",
      size: pdf.byteLength,
      sha256: "a".repeat(64),
      representation: "mime-decoded-attachment",
      ...entry,
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-download", {
      attachments: [
        part(0, {}),
        // A body text part, an object of another size than recorded, a missing object.
        part(1, { representation: "mime-body-text-part" }),
        part(2, { size: pdf.byteLength + 1 }),
        part(3, { key: "synthetic/download/absent" }),
      ],
    });
    const read = (index: number, head = false) =>
      readMailDownload(env, reader, "mail_synthetic-download", index, head);
    const file = await read(0);
    expect([file?.filename, file?.size]).toEqual(["statement.pdf", pdf.byteLength]);
    expect(new Uint8Array(await new Response(file!.body).arrayBuffer())).toEqual(pdf);
    expect(await read(0, true)).toEqual({
      filename: "statement.pdf",
      size: pdf.byteLength,
      body: null,
    });
    for (const [index, head] of [
      [1, false],
      [2, false],
      [2, true],
      [3, false],
      [3, true],
      [4, false],
    ] as const)
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      expect(await read(index, head), `${index} ${head}`).toBeNull();
    await expect(
      readMailDownload(
        env,
        { ...reader, scopes: ["mail:import"] },
        "mail_synthetic-download",
        0,
        false,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      readMailDownload(env, reader, "mail_synthetic-absent", 0, false),
    ).rejects.toMatchObject({ code: "message_not_found" });
    // Not from an extraction that is no longer current, and the page offers no download.
    await env.MAIL_CATALOG.prepare(
      "UPDATE archive_sources SET raw_state='missing' WHERE external_id='synthetic-download'",
    ).run();
    expect(await read(0)).toBeNull();
    expect(await mail().read("mail_synthetic-download")).toMatchObject({
      status: "ready",
      mail: {
        attachments: [
          { name: "statement.pdf", download: null },
          { download: null },
          { download: null },
        ],
      },
    });
  });

  it("reads the image parts a mail's HTML can show (cid:)", async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await env.MAIL_ARCHIVE.put(
      "synthetic/inline/html",
      `<img src="c&#105;d:logo@example.invalid"><table><tr><td background=cid:PART-9@example.invalid>Cell</td></tr></table><a href="cid:part-7@example.invalid">Link</a><img src="cid:part-2@example.invalid"><!-- <img src="cid:part-5@example.invalid"> --><div data-src="cid:part-6@example.invalid"></div>`,
    );
    await env.MAIL_ARCHIVE.put("synthetic/inline/logo", png);
    await env.MAIL_ARCHIVE.put(
      "synthetic/inline/large",
      new Uint8Array(MAIL_PAGE_LIMITS.inlineBytes + 1),
    );
    const hash = await digest(png);
    const part = (index: number, entry: Record<string, unknown>) => ({
      index,
      filename: null,
      mimeType: "image/png",
      key: "synthetic/inline/logo",
      size: png.byteLength,
      sha256: hash,
      contentId: `<part-${index}@example.invalid>`,
      representation: "mime-decoded-attachment",
      ...entry,
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-inline", {
      bodyHtmlKey: "synthetic/inline/html",
      attachments: [
        part(0, { contentId: "<logo@example.invalid>", mimeType: "IMAGE/PNG" }),
        // Not shown in the mail: no Content-ID (served as an attachment's picture), not an
        // image fumi serves, a text part.
        part(1, { contentId: null }),
        part(2, { mimeType: "image/svg+xml" }),
        part(3, { representation: "mime-body-text-part" }),
        // Too large, as recorded or as stored; its object is missing; its stored bytes
        // are not the ones recorded.
        part(4, { size: MAIL_PAGE_LIMITS.inlineBytes + 1 }),
        part(5, { key: "synthetic/inline/large" }),
        part(6, { key: "synthetic/inline/absent" }),
        part(7, { sha256: "a".repeat(64) }),
        // A second part with the logo's Content-ID: the first one is shown.
        part(8, { contentId: "<logo@example.invalid>" }),
        // A name mail uses for JPEG.
        part(9, { mimeType: "image/jpg" }),
        // A Content-ID names its first part, here the SVG one: nothing is shown for it.
        part(10, { contentId: "<part-2@example.invalid>" }),
        // index 11 is none; files of no declared type, named as an image or not.
        part(12, { contentId: null, mimeType: "application/octet-stream", filename: "a.PNG" }),
        part(13, { contentId: null, mimeType: "application/octet-stream", filename: "a.bin" }),
      ],
    });
    const html = await readMailHtml(env, reader, "mail_synthetic-inline");
    expect(html?.inline).toEqual(
      new Map([
        ["logo@example.invalid", 0],
        ["part-5@example.invalid", 5],
        ["part-6@example.invalid", 6],
        ["part-7@example.invalid", 7],
        ["part-9@example.invalid", 9],
      ]),
    );
    // The images the frame shows (an image, a cell's background) are not listed again as
    // attachments; a link to a part, an image fumi does not serve, one in a comment and
    // an attribute the frame drops leave it listed.
    const page = await mail().read("mail_synthetic-inline");
    expect(
      page.status === "ready" &&
        page.mail.attachments.map((entry) => Number(entry.download?.split("/").at(-1))),
    ).toEqual([1, 2, 4, 5, 6, 7, 8, 10, 12, 13]);
    expect(await readMailInline(env, reader, "mail_synthetic-inline", 0)).toEqual({ bytes: png });
    expect(await readMailInline(env, reader, "mail_synthetic-inline", 9)).toEqual({ bytes: png });
    // An attachment's picture needs no Content-ID, and a file of no type named as an image
    // is read too; one with another name is not.
    expect(await readMailInline(env, reader, "mail_synthetic-inline", 1)).toEqual({ bytes: png });
    expect(await readMailInline(env, reader, "mail_synthetic-inline", 12)).toEqual({ bytes: png });
    const refused = [2, 3, 4, 5, 6, 7, 11, 13];
    expect(
      await Promise.all(
        refused.map((index) => readMailInline(env, reader, "mail_synthetic-inline", index)),
      ),
    ).toEqual(refused.map(() => null));
    await expect(
      readMailInline(env, { ...reader, scopes: ["mail:import"] }, "mail_synthetic-inline", 0),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(readMailInline(env, reader, "mail_synthetic-absent", 0)).rejects.toMatchObject({
      code: "message_not_found",
    });
    // Not from an extraction that is no longer current.
    await env.MAIL_CATALOG.prepare(
      "UPDATE archive_sources SET raw_state='missing' WHERE external_id='synthetic-inline'",
    ).run();
    expect(await readMailInline(env, reader, "mail_synthetic-inline", 0)).toBeNull();
  });

  it("shows no body that is not the current extraction's, and says when a mail does not exist", async () => {
    await env.MAIL_ARCHIVE.put("synthetic/page/replaced", "Text of an original that is gone.");
    await env.MAIL_ARCHIVE.put("synthetic/page/replaced-html", "<p>An original that is gone.</p>");
    const gone = await insertMail(env.MAIL_CATALOG, "synthetic-gone", {
      bodyTextKey: "synthetic/page/replaced",
      bodyHtmlKey: "synthetic/page/replaced-html",
      preview: "Text of an original that is gone.",
      code: { value: "482913", display: "482913" },
    });
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_state='missing' WHERE raw_key=?")
      .bind(gone)
      .run();
    // The stored part's object is missing.
    await insertMail(env.MAIL_CATALOG, "synthetic-lost", { bodyTextKey: "synthetic/page/lost" });
    for (const id of ["mail_synthetic-gone", "mail_synthetic-lost"])
      // oxlint-disable-next-line no-await-in-loop -- Two reads in a fixed order.
      expect(await mail().read(id)).toMatchObject({
        status: "ready",
        mail: { body: null, code: null, html: false },
      });
    // Nor is the HTML of an original that is gone shown in a frame.
    expect(await readMailHtml(env, reader, "mail_synthetic-gone")).toBeNull();
    // Imported mail has a page too, without a routing outcome.
    await env.MAIL_ARCHIVE.put("synthetic/page/import", "An imported mail.");
    await insertMail(env.MAIL_CATALOG, "synthetic-import", {
      sourceKind: "gmail",
      bodyTextKey: "synthetic/page/import",
    });
    expect(await mail().read("mail_synthetic-import")).toMatchObject({
      status: "ready",
      mail: { body: { text: "An imported mail." }, outcome: null, code: null },
    });
    for (const id of [
      "mail_synthetic-absent",
      "synthetic-page",
      "mail_",
      "",
      "mail_a/../b",
      "x".repeat(500),
    ])
      // oxlint-disable-next-line no-await-in-loop -- A handful of reads in a fixed order.
      expect(await mail().read(id)).toEqual({ status: "not_found" });
    // Two sources sharing one ID: neither is picked.
    await insertMail(env.MAIL_CATALOG, "synthetic-shared");
    await insertMail(env.MAIL_CATALOG, "synthetic-shared", {
      sourceKind: "gmail",
      rawKey: "gmail/synthetic/synthetic-shared/raw.eml",
    });
    expect(await mail().read("mail_synthetic-shared")).toEqual({ status: "not_found" });
  });

  it("needs the scope that reads mail, and reads nothing without it", async () => {
    const failing = {
      MAIL_ARCHIVE: env.MAIL_ARCHIVE,
      MAIL_CATALOG: {
        prepare() {
          throw new Error("D1 must not be read");
        },
      },
    } as unknown as typeof env;
    const limited: MailPrincipal = { id: reader.id, scopes: ["mail:import"], fromAddresses: [] };
    expect(await webMail(failing, limited, "UTC").list(null)).toEqual({ status: "not_allowed" });
    expect(await webMail(failing, limited, "UTC").read("mail_synthetic")).toEqual({
      status: "not_allowed",
    });
    expect(await webMail(failing, limited, "UTC").search("invoice", null)).toEqual({
      status: "not_allowed",
    });
    expect(await webMail(failing, limited, "UTC").details("mail_synthetic")).toEqual({
      status: "not_allowed",
    });
    expect(await webMail(failing, limited, "UTC").correspondents("from")).toEqual({
      status: "not_allowed",
    });
    await expect(readMailRows(failing, limited, ["mail_synthetic"])).rejects.toEqual(
      new MailReadError("forbidden"),
    );
    await expect(listItems(failing, limited, { limit: 1 })).rejects.toEqual(
      new MailReadError("forbidden"),
    );
    await expect(readMailPage(failing, limited, "mail_synthetic")).rejects.toEqual(
      new MailReadError("forbidden"),
    );
    await expect(readMailSender(failing, limited, "mail_synthetic")).rejects.toEqual(
      new MailReadError("forbidden"),
    );
    await expect(readMailReservations(failing, limited, "mail_synthetic", "UTC")).rejects.toEqual(
      new MailReadError("forbidden"),
    );
    // With the scope the catalog is read, and its failure is a state of the screen.
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await webMail(failing, reader, "UTC").list(null)).toEqual({ status: "unavailable" });
    expect(await webMail(failing, reader, "UTC").read("mail_synthetic")).toEqual({
      status: "unavailable",
    });
    expect(await webMail(failing, reader, "UTC").search("subject:invoice", null)).toEqual({
      status: "unavailable",
    });
    expect(await webMail(failing, reader, "UTC").details("mail_synthetic")).toEqual({
      status: "unavailable",
    });
    expect(await webMail(failing, reader, "UTC").correspondents("to")).toEqual({
      status: "unavailable",
    });
    // The rules' labels are read from the catalog too (ADR 0020); without them the
    // screens name rules by their IDs.
    const labels = [JSON.stringify({ event: "rule_labels_read_failed", error: "TypeError" })];
    expect(logged.mock.calls).toEqual([
      // The list goes on without bringing its items up to date, and then fails itself.
      [expect.stringContaining('{"event":"mail_list_item","status":"refresh_failed"')],
      labels,
      [JSON.stringify({ event: "web_mail_list_failed", error: "Error" })],
      labels,
      // The mail would have opened without its reservations; without its row it does not.
      [JSON.stringify({ event: "mail_reservations_read_failed", error: "Error" })],
      [JSON.stringify({ event: "web_mail_read_failed", error: "Error" })],
      [JSON.stringify({ event: "web_mail_search_failed", error: "Error" })],
      [JSON.stringify({ event: "web_mail_details_failed", error: "Error" })],
      [JSON.stringify({ event: "web_mail_correspondents_failed", error: "Error" })],
    ]);
    // The suggestions are the stored addresses, most mails first.
    await env.MAIL_CATALOG.exec(
      "DELETE FROM mail_correspondents; INSERT INTO mail_correspondents(raw_key,field,address,name) VALUES('a','from','one@example.invalid','One'),('b','from','two@example.invalid',NULL),('c','from','two@example.invalid',NULL);",
    );
    expect(await mail().correspondents("from")).toEqual({
      status: "ready",
      rows: [
        { address: "two@example.invalid", name: null, mails: 2 },
        { address: "one@example.invalid", name: "One", mails: 1 },
      ],
    });
    logged.mockRestore();
  });
});

describe("reservations on the mail page", () => {
  const verdict = (dmarc: string) =>
    [
      "Received: from mta.tickets.example (192.0.2.7) by cloudflare-email.net (cloudflare) id synthetic",
      "Received-SPF: pass",
      `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=tickets.example; dmarc=${dmarc} header.from=tickets.example policy.dmarc=reject`,
      "X-CF-SpamH-Score: 1",
      "From: Tickets <orders@tickets.example>",
      "",
      "Body",
    ].join("\r\n");
  const html = `<script type="application/ld+json">${JSON.stringify({
    "@type": "EventReservation",
    reservationNumber: "TK-1",
    reservationFor: { "@type": "Event", name: "Synthetic concert", startDate: "2027-03-05T10:00Z" },
  })}</script><p>Your ticket</p>`;
  const page = async (
    id: string,
    { dmarc = "pass", ...source }: { dmarc?: string } & Parameters<typeof insertMail>[2] = {},
    outcome?: Parameters<typeof insertOutcome>[2],
  ) => {
    await env.MAIL_ARCHIVE.put(`synthetic/${id}/html`, html);
    const key = await insertMail(env.MAIL_CATALOG, id, {
      bodyHtmlKey: `synthetic/${id}/html`,
      ...source,
    });
    await env.MAIL_ARCHIVE.put(key, verdict(dmarc));
    if (outcome) {
      await insertOutcome(env.MAIL_CATALOG, key, outcome);
      await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET notify_events=1 WHERE raw_key=?")
        .bind(key)
        .run();
    }
    const result = await mail().read(`mail_${id}`);
    if (result.status !== "ready") throw new Error(result.status);
    return result.mail.reservations;
  };

  it("gives them for live mail whose sender is authenticated, in the reader's zone", async () => {
    expect(await page("synthetic-event")).toEqual([
      {
        kind: "event",
        references: ["TK-1"],
        more: false,
        status: null,
        name: "Synthetic concert",
        starts: { local: "2027-03-05T19:00", zone: "GMT+9" },
        ends: null,
        venue: null,
        address: null,
      },
    ]);
  });

  it("gives none for a sender not authenticated, imported mail and spam", async () => {
    expect(await page("synthetic-event-fail", { dmarc: "fail" })).toEqual([]);
    expect(await page("synthetic-event-import", { sourceKind: "gmail" })).toEqual([]);
    const left = { state: "complete", outcome: "leave" } as const;
    expect(await page("synthetic-event-left", {}, { ...left, spam: 0 })).toHaveLength(1);
    expect(await page("synthetic-event-spam", {}, { ...left, spam: 1 })).toEqual([]);
  });

  it("opens the mail without them when they cannot be read", async () => {
    await page("synthetic-event-broken");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = {
      ...env,
      MAIL_ARCHIVE: {
        get: async (key: string, options?: R2GetOptions) => {
          if (key.endsWith("/raw.eml")) throw new TypeError("synthetic");
          return env.MAIL_ARCHIVE.get(key, options ?? {});
        },
        head: (key: string) => env.MAIL_ARCHIVE.head(key),
      },
    } as unknown as typeof env;
    const result = await webMail(failing, reader, "UTC", () => now).read(
      "mail_synthetic-event-broken",
    );
    expect(result).toMatchObject({ status: "ready", mail: { reservations: [] } });
    expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown)).toContainEqual({
      event: "mail_reservations_read_failed",
      error: "TypeError",
    });
    errors.mockRestore();
  });
});

describe("web mail list with SMS", () => {
  /** Every page from the newest down, then from the bottom up, for this sign-in. */
  async function bothWays(show = "", kind: "all" | "mail" | "sms" = "all") {
    const down: string[] = [];
    let page: string | null = null;
    let last: MailListResult & { status: "ready" };
    do {
      // oxlint-disable-next-line no-await-in-loop -- Pages follow one another.
      last = ready(await mail().list(page, show, "older", kind));
      down.push(...last.rows.map((row) => row.id));
      page = last.older;
    } while (page !== null);
    const up = last.rows.map((row) => row.id);
    let newer = last.newer;
    while (newer !== null) {
      // oxlint-disable-next-line no-await-in-loop -- As above.
      const above = ready(await mail().list(newer, show, "newer", kind));
      up.unshift(...above.rows.map((row) => row.id));
      newer = above.newer;
    }
    return { down, up };
  }

  it("shows SMS among the mail by time", async () => {
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    await insertMail(env.MAIL_CATALOG, "synthetic-newest", { receivedAt: at(0) });
    await insertMail(env.MAIL_CATALOG, "synthetic-same", { receivedAt: at(2) });
    await insertMail(env.MAIL_CATALOG, "synthetic-oldest", { receivedAt: at(4) });
    const [code, same, plain] = await insertSms(env.MAIL_CATALOG, [
      {
        at: at(1),
        sender: "SyntheticBank",
        body: "Your verification code is 482913.\nDo not share it.",
        line: "+817000000000",
      },
      // A mail and an SMS of one time: the mail first.
      { at: at(2), body: "Synthetic   same\ttime" },
      { at: at(3) },
    ]);
    await insertOutcome(env.MAIL_CATALOG, code!.rawKey, {
      state: "complete",
      notification: { state: "handled", evidence: "model_security", category: "security" },
    });
    const rows = ready(await mail().list(null)).rows;
    expect(rows.map((row) => row.id)).toEqual([
      "mail_synthetic-newest",
      code!.id,
      "mail_synthetic-same",
      same!.id,
      plain!.id,
      "mail_synthetic-oldest",
    ]);
    expect(rows[1]).toEqual({
      id: code!.id,
      receivedAt: at(1),
      from: "SyntheticBank",
      to: null,
      subject: null,
      preview: "Your verification code is 482913. Do not share it.",
      code: {
        value: "482913",
        display: "482913",
        expiresAt: "2026-12-11T07:29:00.000Z",
        stated: false,
        expired: false,
      },
      signInLink: null,
      outcome: expect.objectContaining({ result: "notified", by: "model", reason: "security" }),
      files: 0,
      sms: { line: "+817000000000" },
      state: null,
      note: null,
      logo: null,
    });
    expect(rows[3]).toMatchObject({ preview: "Synthetic same time", code: null, outcome: null });
    expect(rows[3]!.sms).toEqual({ line: null });
    expect(rows[0]!.sms).toBeNull();
    // The narrowed list leaves out the notified SMS as it does notified mail.
    expect(ready(await mail().list(null, "-outcome:notified")).rows.map((row) => row.id)).toEqual([
      "mail_synthetic-newest",
      "mail_synthetic-same",
      same!.id,
      plain!.id,
      "mail_synthetic-oldest",
    ]);
    // Either kind alone, also narrowed.
    const ids = async (...args: Parameters<ReturnType<typeof mail>["list"]>) =>
      ready(await mail().list(...args)).rows.map((row) => row.id);
    expect(await ids(null, "", "older", "mail")).toEqual([
      "mail_synthetic-newest",
      "mail_synthetic-same",
      "mail_synthetic-oldest",
    ]);
    expect(await ids(null, "", "older", "sms")).toEqual([code!.id, same!.id, plain!.id]);
    expect(await ids(null, "-outcome:notified", "older", "sms")).toEqual([same!.id, plain!.id]);
  });

  it("pages both ways through mail and SMS without skipping or repeating either", async () => {
    const newest = "2026-12-01T01:00:00.000Z";
    // Mail every minute and SMS every 3 minutes, so that some share a time, across the
    // pages' edges, and mail without a time at the bottom.
    await insertManyMail(env.MAIL_CATALOG, "email_routing", [
      ...numbered("synthetic", 90, newest),
      { id: "synthetic-none", receivedAt: null },
    ]);
    const sms = await insertSms(
      env.MAIL_CATALOG,
      Array.from({ length: 40 }, (_, index) => ({ at: minutesBefore(newest, index * 3) })),
    );
    // And ten SMS that share their time with another SMS (and a mail).
    await insertSms(
      env.MAIL_CATALOG,
      Array.from({ length: 10 }, (_, index) => ({ at: minutesBefore(newest, index * 3) })),
    );
    const { down, up } = await bothWays();
    expect(down).toHaveLength(90 + 1 + 50);
    expect(new Set(down).size).toBe(down.length);
    expect(up).toEqual(down);
    // The browser merges a fresh page into its rows by the same order.
    const times = new Map(
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT (CASE source_kind WHEN 'sms' THEN 'sms_' ELSE 'mail_' END)||external_id AS id,received_at AS time FROM mail_list_items",
        ).all<{ id: string; time: string | null }>()
      ).results.map((row) => [row.id, row]),
    );
    expect([...times.values()].toSorted(newestFirst).map((row) => row.id)).toEqual(down);
    // Where a mail and an SMS share a time, the mail comes first.
    const order = (id: string) => down.indexOf(id);
    expect(order("mail_synthetic-0003")).toBeLessThan(order(sms[1]!.id));
    expect(order(sms[1]!.id)).toBeLessThan(order("mail_synthetic-0004"));
    expect(down.at(-1)).toBe("mail_synthetic-none");
    // A position at an SMS reads on from it, and an SMS ID is checked like a mail's.
    const fromSms = ready(await mail().list(positionOf([minutesBefore(newest, 3), sms[1]!.id])));
    expect(fromSms.rows[0]!.id).toBe(down[down.indexOf(sms[1]!.id) + 1]);
    expect(await mail().list(positionOf([newest, "sms_not-a-uuid"]))).toEqual({
      status: "page_gone",
    });
    // Every mail here was notified, so the narrowed list is the SMS alone, in that order.
    const narrowed = await bothWays("-outcome:notified");
    expect(narrowed.down).toEqual(down.filter((id) => id.startsWith("sms_")));
    expect(narrowed.up).toEqual(narrowed.down);
    // Each kind alone pages both ways through its own rows, in the same order.
    for (const kind of ["mail", "sms"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- One kind after the other.
      const alone = await bothWays("", kind);
      expect(alone.down).toEqual(down.filter((id) => id.startsWith(`${kind}_`)));
      expect(alone.up).toEqual(alone.down);
    }
    // A position at a mail reads on in the SMS alone, from that time (SMS of that time
    // follow the mail).
    const fromMail = ready(
      await mail().list(
        positionOf([minutesBefore(newest, 3), "mail_synthetic-0003"]),
        "",
        "older",
        "sms",
      ),
    );
    expect(fromMail.rows[0]!.id).toBe(
      down.slice(order("mail_synthetic-0003")).find((id) => id.startsWith("sms_")),
    );
    // And upwards, from an SMS, the mail alone takes every mail of that time.
    const aboveSms = ready(
      await mail().list(positionOf([minutesBefore(newest, 3), sms[1]!.id]), "", "newer", "mail"),
    );
    expect(aboveSms.rows.map((row) => row.id)).toEqual(
      down.slice(0, order(sms[1]!.id)).filter((id) => id.startsWith("mail_")),
    );
  });

  it("reads a page of mail and SMS with one statement over the list table", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-one");
    await insertSms(env.MAIL_CATALOG, [{ at: "2026-12-11T01:00:00.000Z" }]);
    const first = ready(await mail().list(null));
    expect(first.rows).toHaveLength(2);
    const read: string[] = [];
    const prepare = (sql: string) => {
      read.push(sql);
      return env.MAIL_CATALOG.prepare(sql);
    };
    const counted = {
      ...env,
      MAIL_CATALOG: { prepare, withSession: () => ({ prepare }) },
    } as unknown as typeof env;
    const { time, id } = { time: first.rows[0]!.receivedAt!, id: first.rows[0]!.id };
    const page = ready(await webMail(counted, reader, "UTC").list(positionOf([time, id])));
    expect(page.rows.map((row) => row.id)).toEqual([first.rows[1]!.id]);
    // Beside the refresh of marked items, which found none.
    const lists = read.filter(
      (sql) =>
        /mail_list_items|sms_messages|archive_sources/.test(sql) &&
        !/projection_version<\?/.test(sql),
    );
    expect(lists).toHaveLength(1);
    expect(lists[0]).not.toMatch(/sms_messages|archive_sources|UNION/);
  });

  it("reads one SMS for its page, only with mail:read", async () => {
    const [sms] = await insertSms(env.MAIL_CATALOG, [
      {
        at: "2026-12-11T06:30:00.000Z",
        sender: "SyntheticBank",
        body: "Your verification code is 482913.\n\nDo not share it.",
        line: "+817000000000",
      },
    ]);
    await insertOutcome(env.MAIL_CATALOG, sms!.rawKey, {
      state: "ignored",
      failureCode: "model_policy_exclusion",
    });
    expect(await mail().readSms(sms!.id)).toEqual({
      status: "ready",
      sms: {
        id: sms!.id,
        sender: "SyntheticBank",
        line: "+817000000000",
        receivedAt: "2026-12-11T06:30:00.000Z",
        // The whole text, as it came.
        text: "Your verification code is 482913.\n\nDo not share it.",
        code: {
          value: "482913",
          display: "482913",
          expiresAt: "2026-12-11T07:00:00.000Z",
          stated: false,
          expired: true,
        },
        outcome: expect.objectContaining({ result: "left", reason: "policy_exclusion" }),
        state: null,
      },
      now,
      timeZone: "Asia/Tokyo",
    });
    expect(await mail({ ...reader, scopes: ["mail:routing"] }).readSms(sms!.id)).toEqual({
      status: "not_allowed",
    });
    expect(await mail().readSms(`sms_${crypto.randomUUID()}`)).toEqual({
      status: "not_found",
    });
    expect(await mail().readSms("mail_synthetic")).toEqual({ status: "not_found" });
  });
});

describe("web mail search", () => {
  const found = (result: MailSearchResult) => {
    if (result.status !== "ready") throw new Error(JSON.stringify(result));
    return result;
  };
  /** A mail whose body (and text attachment) the content search has indexed. */
  async function indexed(
    id: string,
    body: string,
    fields: Parameters<typeof insertMail>[2] = {},
    attachment?: string,
  ) {
    const put = async (text: string) => {
      const bytes = new TextEncoder().encode(text);
      const sha256 = await digest(bytes);
      const key = `synthetic/search/${sha256}`;
      await env.MAIL_ARCHIVE.put(key, bytes, { sha256 });
      return { key, sha256, size: bytes.length };
    };
    const text = await put(body);
    const parts = attachment
      ? [{ index: 1, mimeType: "text/plain", filename: "notes.txt", ...(await put(attachment)) }]
      : [];
    const rawKey = await insertMail(env.MAIL_CATALOG, id, {
      ...fields,
      bodyTextKey: text.key,
      attachments: parts,
    });
    expect(
      await indexMailContent(env, {
        raw_key: rawKey,
        received_at: fields.receivedAt ?? "2026-12-11T03:00:00.000Z",
        manifest_key: `synthetic/manifest/${rawKey}`,
        body_text_key: text.key,
        body_html_key: null,
        attachments_json: JSON.stringify(parts),
      }),
    ).toBe(true);
    return rawKey;
  }
  beforeEach(async () => {
    await env.MAIL_CATALOG.exec(
      "DELETE FROM mail_search_chunks; DELETE FROM mail_search_documents; DELETE FROM outbound_operations;",
    );
  });

  it("splits words from the operators that narrow them", () => {
    expect(splitSearch('  invoice 4821  from:shop subject:"monthly report" ')).toEqual({
      words: "invoice 4821",
      operators: 'from:shop subject:"monthly report"',
    });
    // A quoted operator is a phrase to find.
    expect(splitSearch('"subject:monthly report"')).toEqual({
      words: "subject:monthly report",
      operators: "",
    });
    expect(splitSearch('"order number" subject:"your order" after:2026-12-01')).toEqual({
      words: "order number",
      operators: 'subject:"your order" after:2026-12-01',
    });
    // Space inside quotes is one space; quotes around space alone are no words.
    expect(splitSearch('"order   number" " "')).toEqual({ words: "order number", operators: "" });
    // A word that only looks like an operator is a word; quotes only group.
    expect(splitSearch('https://example.invalid/x from: "" 確認コード')).toEqual({
      words: "https://example.invalid/x from: 確認コード",
      operators: "",
    });
  });

  it("finds words in bodies and text attachments of live and imported mail, one row per mail", async () => {
    const live = await indexed(
      "synthetic-live",
      "Thank you. Your invoice 4821 is attached.",
      {
        receivedAt: "2026-12-11T05:00:00.000Z",
        metadata: { subject: "Invoice", from: { name: "Shop", address: "shop@example.invalid" } },
        preview: "Thank you.",
        code: { value: "4821", display: "4821" },
      },
      "Invoice 4821, details.",
    );
    await indexed("synthetic-import", "Copy of INVOICE 4821 for your records.", {
      sourceKind: "gmail",
      receivedAt: "2026-11-01T00:00:00.000Z",
      metadata: { subject: "Records", from: { name: "", address: "records@example.invalid" } },
    });
    await indexed("synthetic-other", "Nothing to see here.");
    await insertOutcome(env.MAIL_CATALOG, live, {
      state: "complete",
      notification: { state: "handled", ruleId: "synthetic-rule", evidence: "static_rule" },
    });
    const result = found(await mail().search("invoice 4821", null));
    expect(result).toMatchObject({
      words: "invoice 4821",
      older: null,
      now,
      timeZone: "Asia/Tokyo",
    });
    // Newest mail first, as the content search orders them; the live mail matched in
    // its body and its attachment and shows once, with its first match.
    expect(result.rows).toEqual([
      {
        id: "mail_synthetic-live",
        receivedAt: "2026-12-11T05:00:00.000Z",
        from: "Shop",
        to: null,
        subject: "Invoice",
        preview: "Thank you.",
        code: {
          value: "4821",
          display: "4821",
          expiresAt: "2026-12-11T05:30:00.000Z",
          stated: false,
          expired: true,
        },
        signInLink: null,
        outcome: expect.objectContaining({ result: "notified", by: "rule" }),
        files: 1,
        sms: null,
        state: null,
        note: null,
        logo: null,
        excerpt: "Invoice 4821, details.",
        imported: false,
        fileNames: ["notes.txt"],
      },
      {
        id: "mail_synthetic-import",
        receivedAt: "2026-11-01T00:00:00.000Z",
        from: "records@example.invalid",
        to: null,
        subject: "Records",
        preview: null,
        code: null,
        signInLink: null,
        outcome: null,
        files: 0,
        sms: null,
        state: null,
        note: null,
        logo: null,
        excerpt: "Copy of INVOICE 4821 for your records.",
        imported: true,
        fileNames: [],
      },
    ]);
    // Operators narrow the words.
    expect(
      found(await mail().search("invoice 4821 from:shop", null)).rows.map((row) => row.id),
    ).toEqual(["mail_synthetic-live"]);
    expect(
      found(await mail().search("invoice 4821 before:2026-12-01", null)).rows.map((row) => row.id),
    ).toEqual(["mail_synthetic-import"]);
    expect(found(await mail().search("not in any mail", null)).rows).toEqual([]);
  });

  it("shows the live copy of a message whose copies all match, once", async () => {
    const live = await indexed("synthetic-copy-live", "Shipping notice 77120 for your order.", {
      receivedAt: "2026-12-11T05:00:00.000Z",
      code: { value: "77120", display: "77120" },
      preview: "Shipping notice",
    });
    // The Gmail copy, imported later, is indexed after the live one.
    const imported = await indexed(
      "synthetic-copy-gmail",
      "Shipping notice 77120 for your order.",
      {
        sourceKind: "gmail",
        rawKey: "gmail/synthetic/synthetic-copy-gmail/raw.eml",
        receivedAt: "2026-12-11T05:00:01.000Z",
      },
    );
    await env.MAIL_CATALOG.batch(
      [live, imported].map((key) =>
        env.MAIL_CATALOG.prepare(
          `INSERT INTO mail_identity(raw_key,identity_version,raw_sha256,status,group_id,group_rule,indexed_at)
           VALUES(?,?,?,'complete','synthetic-copies','message_id_dkim','2026-12-11T05:00:00.000Z')`,
        ).bind(key, IDENTITY_VERSION, "a".repeat(64)),
      ),
    );
    const result = found(await mail().search("notice 77120", null));
    expect(result.rows).toEqual([
      expect.objectContaining({
        id: "mail_synthetic-copy-live",
        imported: false,
        code: {
          value: "77120",
          display: "77120",
          expiresAt: "2026-12-11T05:30:00.000Z",
          stated: false,
          expired: true,
        },
        excerpt: "Shipping notice 77120 for your order.",
      }),
    ]);
  });

  it("searches the headers when only operators are given, and pages through them", async () => {
    await insertManyMail(
      env.MAIL_CATALOG,
      "email_routing",
      numbered("synthetic-report", WEB_MAIL_LIMITS.searchRows + 2, "2026-12-11T06:00:00.000Z"),
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-elsewhere", {
      sourceKind: "gmail",
      receivedAt: "2026-12-11T06:30:00.000Z",
      metadata: { subject: "Elsewhere", from: { name: "", address: "other@example.invalid" } },
    });
    // Mail fumi sent has no page here: a page is full without it.
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO outbound_operations(operation_id,principal_id,idempotency_key,input_hash,from_address,input_key,receipt_key,state,created_at,updated_at,subject,attachment_count)
       VALUES('synthetic-sent',?,'synthetic-sent',?,'owner@example.invalid','outbound/sent/synthetic-sent/input.json','outbound/sent/synthetic-sent/receipt.json','accepted',?,?,'synthetic-report-sent',0)`,
    )
      .bind(reader.id, "a".repeat(64), now, now)
      .run();
    const first = found(await mail().search("subject:synthetic-report", null));
    expect(first.words).toBeNull();
    expect(first.rows).toHaveLength(WEB_MAIL_LIMITS.searchRows);
    expect(first.rows[0]).toMatchObject({
      id: "mail_synthetic-report-0000",
      subject: "synthetic-report-0000",
      excerpt: null,
      imported: false,
    });
    const second = found(await mail().search("subject:synthetic-report", first.older));
    expect(second.rows.map((row) => row.id)).toEqual([
      `mail_synthetic-report-00${WEB_MAIL_LIMITS.searchRows}`,
      `mail_synthetic-report-00${WEB_MAIL_LIMITS.searchRows + 1}`,
    ]);
    expect(second.older).toBeNull();
    expect(
      found(await mail().search("from:other in:inbox", null)).rows.map((row) => [
        row.id,
        row.imported,
      ]),
    ).toEqual([]);
    expect(
      found(await mail().search("from:other", null)).rows.map((row) => [row.id, row.imported]),
    ).toEqual([["mail_synthetic-elsewhere", true]]);
  });

  it("says why a search cannot run, and refuses positions it did not give out", async () => {
    const reasons = await Promise.all(
      [
        "ab",
        "  ",
        '""',
        "in:trash",
        "has:link",
        "after:2026-13-01",
        "x".repeat(201),
        `ab${String.fromCodePoint(1)}cd`,
      ].map(async (query) => mail().search(query, null)),
    );
    expect(reasons).toEqual(
      ["short", "empty", "empty", "operator", "operator", "date", "long", "characters"].map(
        (reason) => ({ status: "invalid", reason }),
      ),
    );
    expect(await mail().search("x".repeat(SEARCH_LIMITS.queryCharacters + 1), null)).toEqual({
      status: "invalid",
      reason: "long",
    });
    // Neither a page of another search nor anything else continues a search.
    await insertManyMail(
      env.MAIL_CATALOG,
      "email_routing",
      numbered("synthetic-page", WEB_MAIL_LIMITS.searchRows + 1, "2026-12-11T06:00:00.000Z"),
    );
    const page = found(await mail().search("subject:synthetic-page", null)).older;
    expect(page).not.toBeNull();
    for (const [query, position] of [
      ["subject:synthetic-other", page],
      ["synthetic", page],
      ["subject:synthetic-page", "not a position"],
      ["subject:synthetic-page", "A".repeat(WEB_MAIL_LIMITS.searchPageCharacters + 1)],
    ] as const)
      // oxlint-disable-next-line no-await-in-loop -- One search at a time.
      expect(await mail().search(query, position)).toEqual({ status: "page_gone" });
  });

  it("reads the rows of the mails found in one read, leaving out IDs that name no mail", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-one");
    await insertMail(env.MAIL_CATALOG, "synthetic-two", { sourceKind: "gmail" });
    // Two sources that share an ID name no one mail.
    await insertMail(env.MAIL_CATALOG, "synthetic-shared");
    await insertMail(env.MAIL_CATALOG, "synthetic-shared", {
      sourceKind: "gmail",
      rawKey: "ingest/2026-12-11/synthetic-shared/copy.eml",
    });
    const { counter, environment } = countingEnvironment();
    const rows = await readMailRows(environment, reader, [
      "mail_synthetic-two",
      "mail_synthetic-one",
      "mail_synthetic-shared",
      "mail_synthetic-missing",
    ]);
    expect([...rows.keys()].sort()).toEqual(["mail_synthetic-one", "mail_synthetic-two"]);
    expect(rows.get("mail_synthetic-two")?.provenance.source_kind).toBe("gmail");
    expect(counter.rowsRead).toBeLessThan(40);
    expect(await readMailRows(environment, reader, [])).toEqual(new Map());
    await expect(
      readMailRows(
        environment,
        reader,
        Array.from({ length: 51 }, (_, index) => `mail_synthetic-${index}`),
      ),
    ).rejects.toEqual(new MailReadError("invalid_limit"));
  });
});

describe("web mail times", () => {
  it("takes the request's time zone only when it names one", () => {
    const zone = (timezone: unknown) => requestTimeZone({ cf: { timezone } } as unknown as Request);
    expect(zone("Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(zone("Not/AZone")).toBe("UTC");
    expect(zone('"><script>')).toBe("UTC");
    expect(zone(7)).toBe("UTC");
    expect(requestTimeZone(new Request("https://mail.example.invalid/"))).toBe("UTC");
  });

  it("writes today's mail as a time, this year's as a day, older mail with its year", () => {
    const at = (iso: string | null) => receivedTime(iso, now, "Asia/Tokyo");
    // 16:00 on 11 December in Tokyo.
    expect(at("2026-12-11T06:30:00.000Z")).toEqual({ short: "15:30", full: "11 Dec 2026, 15:30" });
    // The day before in UTC, the same day in Tokyo.
    expect(at("2026-12-10T15:05:00.000Z")?.short).toBe("00:05");
    expect(at("2026-12-10T14:59:00.000Z")?.short).toBe("10 Dec");
    expect(at("2025-12-31T15:00:00.000Z")?.short).toBe("1 Jan");
    expect(at("2025-12-31T14:59:00.000Z")?.short).toBe("31 Dec 2025");
    expect(receivedTime("2026-12-11T06:30:00.000Z", now, "UTC")?.short).toBe("06:30");
    // A zone this engine does not know is written as UTC.
    expect(receivedTime("2026-12-11T06:30:00.000Z", now, "Not/AZone")?.short).toBe("06:30");
    expect(at(null)).toBeNull();
    expect(at("not a time")).toBeNull();
  });
});
