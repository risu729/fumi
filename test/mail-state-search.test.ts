import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getMailHealth } from "../src/mail/mail-health.ts";
import { SEARCH_QUERY_LIMITS } from "../src/search/query-parser.ts";
import { setMailStates } from "../src/mail/mail-state.ts";
import { dispatchMailTool } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import {
  clearMail,
  insertMail,
  insertManyMail,
  insertOutcome,
  insertSms,
} from "./synthetic-live-mail.ts";
import { readMessage } from "./read-message.ts";

// Synthetic rows only.
const base = "https://fumi.example.invalid";
const context = () => env as unknown as McpEnvironment;
const reader: MailPrincipal = {
  id: "user:synthetic-reader",
  scopes: ["mail:read", "mail:state"],
  fromAddresses: [],
};
const id = (n: number) => `00000000-0000-4000-8000-00000000b${String(n).padStart(3, "0")}`;
const KEPT = id(1);
const DONE = id(2);
const UNDECIDED = id(3);
const OLD = id(4);
const IMPORTED = id(5);
const COPY = id(6);
const rawKey = (external: string) => `ingest/2026-12-11/${external}/raw.eml`;

async function setStart(at: string | null) {
  await env.MAIL_CATALOG.exec("DELETE FROM mail_state_start");
  if (at !== null)
    await env.MAIL_CATALOG.prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
      .bind(at)
      .run();
}
const mark = (ids: string[], state: "kept" | "done", note?: string) =>
  setMailStates(env, reader, {
    ids: ids.map((external) => `mail_${external}`),
    state,
    actor: "synthetic",
    ...(note === undefined ? {} : { note }),
  });
async function search(query: string, extra: Record<string, unknown> = {}) {
  const result = await dispatchMailTool(
    "search_messages",
    { query, ...extra },
    context(),
    reader,
    base,
  );
  return (result["messages"] as { id: string }[]).map((mail) => mail.id.slice(5));
}
async function linkCopies(group: string, externals: string[]) {
  for (const external of externals)
    // oxlint-disable-next-line no-await-in-loop -- A few synthetic rows.
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO mail_identity(raw_key,identity_version,raw_sha256,status,group_id,group_rule,indexed_at)
       VALUES(?,'identity-v2',?,'complete',?,'message_id_dkim','2026-12-11T00:00:00.000Z')`,
    )
      .bind(rawKey(external), "a".repeat(64), group)
      .run();
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await clearMail(env.MAIL_CATALOG);
  await env.MAIL_CATALOG.exec("DELETE FROM mail_states; DELETE FROM mail_state_changes;");
  await setStart(null);
  const at = (hour: number) => `2026-12-12T${String(hour).padStart(2, "0")}:00:00.000Z`;
  await insertMail(env.MAIL_CATALOG, KEPT, {
    receivedAt: at(1),
    metadata: { subject: "Kept", messageId: "<kept@example.invalid>" },
  });
  await insertMail(env.MAIL_CATALOG, DONE, { receivedAt: at(2) });
  await insertMail(env.MAIL_CATALOG, UNDECIDED, { receivedAt: at(3) });
  await insertMail(env.MAIL_CATALOG, OLD, { receivedAt: "2026-12-01T00:00:00.000Z" });
  await insertMail(env.MAIL_CATALOG, IMPORTED, {
    sourceKind: "gmail",
    receivedAt: at(4),
    metadata: { subject: "Imported", messageId: "<kept@example.invalid>" },
  });
  await mark([KEPT], "kept", "owner must reply");
  await mark([DONE], "done");
});

describe("searching by mail state", () => {
  it("selects kept, done, new and to-do live mail", async () => {
    expect(await search("is:kept")).toEqual([KEPT]);
    expect(await search("is:done")).toEqual([DONE]);
    // No start time yet: nothing is new, and to do is only kept mail.
    expect(await search("is:new")).toEqual([]);
    expect(await search("is:todo")).toEqual([KEPT]);
    await setStart("2026-12-12T00:00:00.000Z");
    expect(await search("is:new")).toEqual([UNDECIDED]);
    expect(await search("IS:TODO".toLowerCase())).toEqual([UNDECIDED, KEPT]);
    expect(await search("is:todo after:2026-12-12 subject:Kept")).toEqual([KEPT]);
    // The same filters from the ID search and the archive-only search.
    const ids = await dispatchMailTool(
      "search_messages",
      { query: "is:todo", format: "ids" },
      context(),
      reader,
      base,
    );
    expect(ids["message_ids"]).toEqual([`mail_${UNDECIDED}`, `mail_${KEPT}`]);
    expect(await search("is:todo", { archive_source: "gmail" })).toEqual([]);
  });

  it("combines selected live states without applying the new-only time bound to older mail", async () => {
    expect(await search("is:unmarked")).toEqual([UNDECIDED, OLD]);
    await setStart("2026-12-12T00:00:00.000Z");
    expect(await search("is:unmarked")).toEqual([OLD]);
    expect(await search("is:unmarked", { archive_source: "gmail" })).toEqual([]);
    expect(await search("is:new,unmarked")).toEqual([UNDECIDED, OLD]);
    expect(await search('is:"Done,KEPT"')).toEqual([DONE, KEPT]);
    expect(await search("is:kept,new")).toEqual(await search("is:todo"));
    expect(await search("is:new,done is:todo")).toEqual([UNDECIDED]);
    expect(await search("is:new is:done")).toEqual([]);
    expect(await search("is:new,kept,done,unmarked")).toEqual([UNDECIDED, DONE, KEPT, OLD]);
    expect(await search("")).toContain(IMPORTED);
    await mark([OLD], "done");
    expect(await search("is:new,done")).toEqual([UNDECIDED, DONE, OLD]);
  });

  it("keeps multi-select filters within the D1 query limits", async () => {
    const all = "is:new,kept,done,unmarked";
    const query = Array.from({ length: SEARCH_QUERY_LIMITS.filters }, () => all).join(" ");
    expect(await search(query)).toEqual([UNDECIDED, DONE, KEPT, OLD]);
    await expect(search(`${query} ${all}`)).rejects.toMatchObject({ code: "query_too_long" });
  });

  it.each([
    "is:new,",
    "is:done,spam",
    "is:new,done,new",
    "is:todo,unmarked",
    "outcome:left,unknownp",
    "outcome:left,,owner",
    "outcome:left,x'y",
    "-outcome:failed,failed",
  ])("rejects the entire invalid list %s", async (query) => {
    await expect(search(query)).rejects.toMatchObject({ code: "unsupported_query" });
  });

  it("refuses other is: values", async () => {
    await expect(search("is:unread")).rejects.toMatchObject({ code: "unsupported_query" });
    await expect(search("rfc822msgid:<a b>")).rejects.toMatchObject({
      code: "unsupported_query",
    });
  });

  it("lists a message as to do while any live copy is, and the to-do copy", async () => {
    await insertMail(env.MAIL_CATALOG, COPY, { receivedAt: "2026-12-12T02:00:00.000Z" });
    await linkCopies("b".repeat(64), [DONE, COPY]);
    await setStart("2026-12-12T00:00:00.000Z");
    // COPY is new, so the message is to do and not done.
    expect(await search("is:done")).toEqual([]);
    expect(await search("is:done,kept")).toEqual([KEPT]);
    expect(await search("is:todo")).toEqual([UNDECIDED, COPY, KEPT]);
    await mark([COPY], "done");
    expect(await search("is:done")).toEqual([DONE]);
    // Both arrived at 02:00; the newer ID comes first.
    expect(await search("is:done", { expand_copies: true })).toEqual([COPY, DONE]);
    const mail = await readMessage(context(), reader, `mail_${DONE}`, "metadata");
    expect(mail["mail_state"]).toMatchObject({
      value: "done",
      copies: [{ id: `mail_${COPY}`, value: "done" }],
      copies_truncated: false,
    });
  });

  it("links only copies that collapsed reads link", async () => {
    await insertMail(env.MAIL_CATALOG, COPY, { receivedAt: "2026-12-12T02:00:00.000Z" });
    await linkCopies("b".repeat(64), [DONE, COPY]);
    // COPY's identity row was written for other bytes, so it is not a copy of DONE.
    await env.MAIL_CATALOG.prepare("UPDATE mail_identity SET raw_sha256=? WHERE raw_key=?")
      .bind("c".repeat(64), rawKey(COPY))
      .run();
    await setStart("2026-12-12T00:00:00.000Z");
    expect(await search("is:done")).toEqual([DONE]);
    expect(await search("is:todo")).toEqual([UNDECIDED, COPY, KEPT]);
    const mail = await readMessage(context(), reader, `mail_${DONE}`, "metadata");
    expect(mail["mail_state"]).toMatchObject({ copies: [] });
  });

  it("pages past many newer originals that do not match", async () => {
    await insertManyMail(
      env.MAIL_CATALOG,
      "email_routing",
      Array.from({ length: 120 }, (_, n) => ({
        id: `newer-${String(n).padStart(3, "0")}`,
        receivedAt: `2026-12-13T00:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`,
      })),
    );
    await insertManyMail(
      env.MAIL_CATALOG,
      "gmail",
      Array.from({ length: 50 }, (_, n) => ({
        id: `gmail-${String(n).padStart(3, "0")}`,
        receivedAt: "2026-12-14T00:00:00.000Z",
      })),
    );
    expect(await search("is:todo", { max_results: 1 })).toEqual([KEPT]);
    expect(await search("is:done", { max_results: 1 })).toEqual([DONE]);
    expect(await search("is:kept")).toEqual([KEPT]);
    await setStart("2026-12-13T00:01:55.000Z");
    expect(await search("is:new")).toEqual([
      "newer-119",
      "newer-118",
      "newer-117",
      "newer-116",
      "newer-115",
    ]);
  });

  it("finds mail by Message-ID with or without angle brackets", async () => {
    expect(await search("rfc822msgid:<kept@example.invalid>")).toEqual([IMPORTED, KEPT]);
    expect(await search("rfc822msgid:kept@example.invalid", { expand_copies: true })).toEqual([
      IMPORTED,
      KEPT,
    ]);
    expect(await search("rfc822msgid:kept@example.invalid is:kept")).toEqual([KEPT]);
    expect(await search("rfc822msgid:other@example.invalid")).toEqual([]);
  });

  it("filters SMS by state", async () => {
    const [newer, older] = await insertSms(env.MAIL_CATALOG, [
      { at: "2026-12-12T05:00:00.000Z" },
      { at: "2026-12-12T04:00:00.000Z" },
    ]);
    await setStart("2026-12-12T00:00:00.000Z");
    await setMailStates(env, reader, { ids: [older!.id], state: "done", actor: "synthetic" });
    const listed = async (state: string) =>
      (
        await dispatchMailTool(
          "search_messages",
          { query: `channel:sms is:${state}`, format: "ids" },
          context(),
          reader,
          base,
        )
      )["message_ids"];
    expect(await listed("new")).toEqual([newer!.id]);
    expect(await listed("todo")).toEqual([newer!.id]);
    expect(await listed("done")).toEqual([older!.id]);
    expect(await listed("kept")).toEqual([]);
    // Without a channel the mail and the SMS come in one order of time.
    const both = await dispatchMailTool(
      "search_messages",
      { query: "is:todo", format: "ids" },
      context(),
      reader,
      base,
    );
    expect(both["message_ids"]).toEqual([newer!.id, `mail_${UNDECIDED}`, `mail_${KEPT}`]);
  });

  it("counts new and kept items in mail health", async () => {
    const now = Date.parse("2026-12-20T00:00:00.000Z");
    const keptAt = (at: string) =>
      env.MAIL_CATALOG.prepare("UPDATE mail_states SET changed_at=? WHERE state='kept'")
        .bind(Date.parse(at))
        .run();
    await keptAt("2026-12-19T00:00:00.000Z");
    const before = await getMailHealth(env, reader, now);
    expect(before.sections.mail_state).toMatchObject({
      status: "observed",
      window: { selection: "state_rows", truncated: false },
      counts: { start_set: 0, new: 0, new_over_1_day: 0, kept: 1, kept_over_7_days: 0 },
    });
    await setStart("2026-12-12T00:00:00.000Z");
    await insertSms(env.MAIL_CATALOG, [{ at: "2026-12-19T12:00:00.000Z" }]);
    await keptAt("2026-12-01T00:00:00.000Z");
    const after = await getMailHealth(env, reader, now);
    expect(after.sections.mail_state).toMatchObject({
      counts: { start_set: 1, new: 2, new_over_1_day: 1, kept: 1, kept_over_7_days: 1 },
    });
  });
});

describe("searching by routing outcome", () => {
  beforeEach(async () => {
    await env.MAIL_CATALOG.exec(
      "DELETE FROM routing_dispatch_outbox; DELETE FROM routing_dispatch_jobs;",
    );
  });

  it("selects live mail by the result its outcome line shows", async () => {
    await insertOutcome(env.MAIL_CATALOG, rawKey(KEPT), {
      state: "complete",
      notification: { state: "handled", evidence: "static_rule" },
    });
    await insertOutcome(env.MAIL_CATALOG, rawKey(DONE), {
      state: "ignored",
      failureCode: "static_rule",
      ruleId: "synthetic-drop",
      outcome: "ignore",
    });
    await insertOutcome(env.MAIL_CATALOG, rawKey(UNDECIDED), {
      state: "ignored",
      failureCode: "model_policy_exclusion",
      outcome: "leave",
    });
    await insertOutcome(env.MAIL_CATALOG, rawKey(OLD), {
      state: "held",
      failureCode: "body_not_supported",
    });
    expect(await search("outcome:notified")).toEqual([KEPT]);
    expect(await search("outcome:ignored")).toEqual([DONE]);
    expect(await search("outcome:Left")).toEqual([UNDECIDED]);
    expect(await search("outcome:unknown")).toEqual([OLD]);
    expect(await search("outcome:owner")).toEqual([]);
    // With the other filters, and never an imported mail or a sent record.
    expect(await search("outcome:ignored is:done")).toEqual([DONE]);
    expect(await search("outcome:ignored is:kept")).toEqual([]);
    expect(await search("outcome:notified", { archive_source: "gmail" })).toEqual([]);
    await expect(search("outcome:review")).rejects.toMatchObject({ code: "unsupported_query" });
    // -outcome: is every other live mail, mail with no routing record included, and never
    // an imported mail or a sent record (owner, 2026-12-18 15:30 UTC).
    const notNotified = await search("-outcome:notified");
    expect(notNotified).toEqual(expect.arrayContaining([DONE, UNDECIDED, OLD]));
    expect(notNotified).not.toContain(KEPT);
    expect(notNotified).not.toContain(IMPORTED);
    expect(await search("-outcome:Notified")).toEqual(notNotified);
    expect(await search('-outcome:"notified"')).toEqual(notNotified);
    expect(await search("-outcome:notified outcome:ignored")).toEqual([DONE]);
    expect(await search("-outcome:ignored is:done")).toEqual([]);
    expect(await search("-outcome:notified", { archive_source: "gmail" })).toEqual([]);
    expect(await search("in:sent -outcome:notified")).toEqual([]);
    await expect(search("-outcome:review")).rejects.toMatchObject({ code: "unsupported_query" });
    await expect(search("-OUTCOME:left")).rejects.toMatchObject({ code: "unsupported_query" });
  });

  it("separates a missing routing record from undecided and combines it with selected outcomes", async () => {
    await setStart("2026-12-12T00:00:00.000Z");
    await insertOutcome(env.MAIL_CATALOG, rawKey(OLD), {
      state: "ignored",
      failureCode: "static_rule",
      outcome: "ignore",
    });
    await insertOutcome(env.MAIL_CATALOG, rawKey(KEPT), {
      state: "held",
      failureCode: "body_not_supported",
    });
    expect(await search("outcome:ignored is:unmarked")).toEqual([OLD]);
    expect(await search("outcome:none")).toEqual([UNDECIDED, DONE]);
    expect(await search("outcome:ignored,none")).toEqual([UNDECIDED, DONE, OLD]);
    expect(await search("outcome:ignored,UNKNOWN")).toEqual([KEPT, OLD]);
    expect(await search("-outcome:ignored,unknown")).toEqual([UNDECIDED, DONE]);
    expect(await search("outcome:ignored outcome:unknown")).toEqual([]);
    expect(await search("outcome:none", { archive_source: "gmail" })).toEqual([]);
  });

  it("counts an owner's mail as not notified", async () => {
    await insertOutcome(env.MAIL_CATALOG, rawKey(KEPT), {
      state: "complete",
      owner: { id: "synthetic-owner", state: "handled" },
    });
    expect(await search("outcome:owner")).toEqual([KEPT]);
    // The other live mail has no routing record here: not notified either.
    const notNotified = await search("-outcome:notified");
    expect(notNotified).toEqual(expect.arrayContaining([KEPT, DONE, UNDECIDED, OLD]));
    expect(notNotified).not.toContain(IMPORTED);
    expect(await search("-outcome:owner")).toEqual(expect.arrayContaining([DONE, UNDECIDED, OLD]));
    expect(await search("-outcome:owner")).not.toContain(KEPT);
  });

  it("selects mail marked as spam, and the rest with -is:spam (ADR 0021 decision 4)", async () => {
    await insertOutcome(env.MAIL_CATALOG, rawKey(DONE), {
      state: "ignored",
      failureCode: "model_spam",
      outcome: "ignore",
      spam: 1,
    });
    await insertOutcome(env.MAIL_CATALOG, rawKey(UNDECIDED), {
      state: "ignored",
      failureCode: "model_policy_exclusion",
      outcome: "leave",
      spam: 0,
    });
    // A flag decided for other bytes says nothing about the current ones.
    await insertOutcome(env.MAIL_CATALOG, rawKey(OLD), {
      state: "ignored",
      failureCode: "model_spam",
      outcome: "leave",
      spam: 1,
      sourceSha256: "b".repeat(64),
    });
    expect(await search("is:spam")).toEqual([DONE]);
    expect(await search("is:SPAM outcome:ignored")).toEqual([DONE]);
    const rest = await search("-is:spam");
    expect(rest).not.toContain(DONE);
    expect(rest).toEqual(expect.arrayContaining([KEPT, UNDECIDED, OLD, IMPORTED]));
    expect(await search("-is:Spam", { archive_source: "gmail" })).toEqual([IMPORTED]);
    expect(await search('-is:"spam"')).toEqual(rest);
    expect(await search("in:sent is:spam")).toEqual([]);
    await expect(search("-is:done")).rejects.toMatchObject({ code: "unsupported_query" });
    await expect(search("-IS:spam")).rejects.toMatchObject({ code: "unsupported_query" });
  });
});
