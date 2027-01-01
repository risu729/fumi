import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setMailStates } from "../src/mail/mail-state.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import type { MailListResult, MailPageResult, SmsPageResult } from "../src/web/web-context.ts";
import { splitSearch, webMail } from "../src/web/web-mail.ts";
import { clearMail, insertMail, insertSms } from "./synthetic-live-mail.ts";

// The web client's To do list, row marks and Done/Keep/Reopen buttons
// (docs/mail-state.md#the-web-client).
const reader: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };
const owner: MailPrincipal = { ...reader, scopes: ["mail:read", "mail:state", "sms:read"] };
const now = Date.parse("2026-12-20T07:00:00.000Z");
const mail = (principal = owner) => webMail(env, principal, "Asia/Tokyo", () => now);
const rows = (result: MailListResult) => {
  if (result.status !== "ready") throw new Error(result.status);
  return result.rows.map((row) => [row.id, row.state]);
};
const page = (result: MailPageResult) => {
  if (result.status !== "ready") throw new Error(result.status);
  return result.mail.state;
};
const smsPage = (result: SmsPageResult) => {
  if (result.status !== "ready") throw new Error(result.status);
  return result.sms.state;
};

async function setStart(at: string | null) {
  await env.MAIL_CATALOG.exec("DELETE FROM mail_state_start");
  if (at !== null)
    await env.MAIL_CATALOG.prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
      .bind(at)
      .run();
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await clearMail(env.MAIL_CATALOG);
  await env.MAIL_CATALOG.exec("DELETE FROM mail_states; DELETE FROM mail_state_changes");
  await setStart(null);
});

async function fourMails() {
  await insertMail(env.MAIL_CATALOG, "web-state-old", { receivedAt: "2026-12-18T00:00:00.000Z" });
  await insertMail(env.MAIL_CATALOG, "web-state-kept", { receivedAt: "2026-12-19T01:00:00.000Z" });
  await insertMail(env.MAIL_CATALOG, "web-state-done", { receivedAt: "2026-12-19T02:00:00.000Z" });
  await insertMail(env.MAIL_CATALOG, "web-state-new", { receivedAt: "2026-12-19T03:00:00.000Z" });
  await setMailStates(env, owner, {
    ids: ["mail_web-state-kept"],
    state: "kept",
    actor: "synthetic",
    note: "a reply is owed",
  });
  await setMailStates(env, owner, {
    ids: ["mail_web-state-done"],
    state: "done",
    actor: "synthetic",
  });
}

describe("web mail state", () => {
  it("marks rows with their state and keeps new and kept mail in the To do list", async () => {
    await fourMails();
    // Before the start time, an unmarked mail has no state.
    expect(rows(await mail().list(null))).toEqual([
      ["mail_web-state-new", null],
      ["mail_web-state-done", "done"],
      ["mail_web-state-kept", "kept"],
      ["mail_web-state-old", null],
    ]);
    expect(rows(await mail().list(null, "is:todo"))).toEqual([["mail_web-state-kept", "kept"]]);

    await setStart("2026-12-19T00:00:00.000Z");
    expect(rows(await mail().list(null))).toEqual([
      ["mail_web-state-new", "new"],
      ["mail_web-state-done", "done"],
      ["mail_web-state-kept", "kept"],
      ["mail_web-state-old", null],
    ]);
    expect(rows(await mail().list(null, "is:todo"))).toEqual([
      ["mail_web-state-new", "new"],
      ["mail_web-state-kept", "kept"],
    ]);
  });

  it("keeps new and kept SMS in the To do list beside mail", async () => {
    await setStart("2026-12-19T00:00:00.000Z");
    const [early, late] = await insertSms(env.MAIL_CATALOG, [
      { at: "2026-12-18T05:00:00.000Z" },
      { at: "2026-12-19T05:00:00.000Z" },
    ]);
    await insertMail(env.MAIL_CATALOG, "web-state-mail", {
      receivedAt: "2026-12-19T04:00:00.000Z",
    });
    expect(rows(await mail().list(null))).toEqual([
      [late!.id, "new"],
      ["mail_web-state-mail", "new"],
      [early!.id, null],
    ]);
    await setMailStates(env, owner, { ids: [late!.id], state: "done", actor: "synthetic" });
    expect(rows(await mail().list(null, "is:todo"))).toEqual([["mail_web-state-mail", "new"]]);
    expect(rows(await mail().list(null, "is:unmarked"))).toEqual([[early!.id, null]]);
    expect(rows(await mail().list(null, "is:new,done outcome:none,ignored"))).toEqual([
      [late!.id, "done"],
      ["mail_web-state-mail", "new"],
    ]);
    expect(rows(await mail().list(null, "is:new,unmarked", "older", "sms"))).toEqual([
      [early!.id, null],
    ]);
    // To do goes with the type.
    expect(rows(await mail().list(null, "is:todo", "older", "sms"))).toEqual([]);
    expect(rows(await mail().list(null, "is:todo", "older", "mail"))).toEqual([
      ["mail_web-state-mail", "new"],
    ]);
    expect(smsPage(await mail().readSms(late!.id))).toMatchObject({
      value: "done",
      actor: "synthetic",
      canChange: true,
    });
  });

  it("shows the state on the page, with buttons only to a sign-in with mail:state", async () => {
    await fourMails();
    expect(page(await mail().read("mail_web-state-kept"))).toEqual({
      value: "kept",
      at: expect.any(String),
      actor: "synthetic",
      note: "a reply is owed",
      changes: [
        {
          at: expect.any(String),
          from: null,
          to: "kept",
          actor: "synthetic",
          note: "a reply is owed",
        },
      ],
      canChange: true,
      // With no start time it would have no state once taken back.
      canReopen: false,
    });
    await setStart("2026-12-19T00:00:00.000Z");
    expect(page(await mail().read("mail_web-state-kept"))).toMatchObject({ canReopen: true });
    // The list and the search say whether rows may be swiped, with the start time.
    expect(await mail().list(null)).toMatchObject({
      stateChange: { start: "2026-12-19T00:00:00.000Z" },
    });
    expect(await mail().search("is:kept", null)).toMatchObject({
      stateChange: { start: "2026-12-19T00:00:00.000Z" },
    });
    expect(await mail(reader).list(null)).toMatchObject({ stateChange: null });
    expect(page(await mail(reader).read("mail_web-state-kept"))).toMatchObject({
      value: "kept",
      canChange: false,
    });
    // The SMS page's buttons need mail:read too, as setting a state does.
    const [sms] = await insertSms(env.MAIL_CATALOG, [{ at: "2026-12-19T05:00:00.000Z" }]);
    await setMailStates(env, owner, { ids: [sms!.id], state: "done", actor: "synthetic" });
    const smsOnly = { ...owner, scopes: ["sms:read", "mail:state"] };
    expect(smsPage(await mail(smsOnly).readSms(sms!.id))).toMatchObject({
      value: "done",
      canChange: false,
    });
    // No state before the start time, so no panel.
    expect(page(await mail().read("mail_web-state-old"))).toBeNull();
    // Once decided it has a panel, but Back to To do is refused for mail received before the start time.
    await setMailStates(env, owner, {
      ids: ["mail_web-state-old"],
      state: "done",
      actor: "synthetic",
    });
    expect(page(await mail().read("mail_web-state-old"))).toMatchObject({ canReopen: false });
    expect(await mail().setState("mail_web-state-old", "new", "done", null)).toEqual({
      status: "invalid",
    });
  });

  it("records Done, Keep and To do with the actor web", async () => {
    await fourMails();
    await setStart("2026-12-19T00:00:00.000Z");
    expect(await mail(reader).setState("mail_web-state-new", "done", "new", null)).toEqual({
      status: "not_allowed",
    });
    // Keep needs no note (a swipe gives none), and To do takes it back.
    expect(await mail().setState("mail_web-state-new", "kept", "new", null)).toEqual({
      status: "changed",
      state: "kept",
    });
    expect(await mail().setState("mail_web-state-new", "new", "kept", null)).toEqual({
      status: "changed",
      state: "new",
    });
    expect(await mail().setState("mail_web-state-new", "kept", "new", "call back")).toEqual({
      status: "changed",
      state: "kept",
    });
    // The page showed new; someone kept it since.
    expect(await mail().setState("mail_web-state-new", "done", "new", null)).toEqual({
      status: "mismatch",
    });
    expect(await mail().setState("mail_web-state-new", "done", "kept", null)).toEqual({
      status: "changed",
      state: "done",
    });
    // Reopen: kept again, with what is still owed.
    expect(await mail().setState("mail_web-state-new", "kept", "done", "not paid yet")).toEqual({
      status: "changed",
      state: "kept",
    });
    expect(page(await mail().read("mail_web-state-new"))).toMatchObject({
      value: "kept",
      actor: "web",
      note: "not paid yet",
      changes: [
        { from: "done", to: "kept", actor: "web" },
        { from: "kept", to: "done", actor: "web" },
        { from: null, to: "kept", actor: "web", note: "call back" },
        { from: "kept", to: "new", actor: "web" },
        { from: null, to: "kept", actor: "web", note: null },
      ],
    });
    // Imported mail and unknown IDs.
    await insertMail(env.MAIL_CATALOG, "web-state-import", { sourceKind: "gmail" });
    expect(await mail().setState("mail_web-state-import", "done", "new", null)).toEqual({
      status: "not_found",
    });
    expect(await mail().setState("sent_x", "done", "new", null)).toEqual({
      status: "not_found",
    });
    // An SMS also needs sms:read.
    const [sms] = await insertSms(env.MAIL_CATALOG, [{ at: "2026-12-19T05:00:00.000Z" }]);
    const noSms = { ...owner, scopes: ["mail:read", "mail:state"] };
    expect(await mail(noSms).setState(sms!.id, "done", "new", null)).toEqual({
      status: "not_allowed",
    });
    expect(await mail().setState(sms!.id, "done", "new", null)).toEqual({
      status: "changed",
      state: "done",
    });
  });

  it("sets several at once, each with its own answer", async () => {
    await fourMails();
    await insertMail(env.MAIL_CATALOG, "web-state-import", { sourceKind: "gmail" });
    await setStart("2026-12-19T00:00:00.000Z");
    const ask = (
      name: string,
      state: "new" | "kept" | "done",
      expected: typeof state,
      note = "",
    ) => ({
      id: `mail_web-state-${name}`,
      state,
      expected,
      note: note || null,
    });
    const done = [
      ask("new", "done", "new"),
      ask("kept", "done", "kept"),
      // Its row still showed it as new.
      ask("done", "done", "new"),
      ask("import", "done", "new"),
    ];
    expect(await mail(reader).setStates(done)).toEqual(done.map(() => ({ status: "not_allowed" })));
    expect(await mail().setStates(done)).toEqual([
      { status: "changed", state: "done" },
      { status: "changed", state: "done" },
      { status: "mismatch" },
      { status: "not_found" },
    ]);
    // Undo gives each the state and the note it had.
    expect(
      await mail().setStates([
        ask("new", "new", "done"),
        ask("kept", "kept", "done", "a reply is owed"),
      ]),
    ).toEqual([
      { status: "changed", state: "new" },
      { status: "changed", state: "kept" },
    ]);
    expect(page(await mail().read("mail_web-state-new"))).toMatchObject({ value: "new" });
    expect(page(await mail().read("mail_web-state-kept"))).toMatchObject({
      value: "kept",
      actor: "web",
      note: "a reply is owed",
    });
    expect(await mail().setStates([])).toEqual([]);
    // One that cannot be written says nothing of the others.
    await env.MAIL_CATALOG.exec(
      "CREATE TRIGGER synthetic_refusal BEFORE INSERT ON mail_states WHEN NEW.raw_key LIKE '%web-state-old%' BEGIN SELECT RAISE(ABORT,'synthetic'); END",
    );
    try {
      expect(
        await mail().setStates([
          ask("new", "done", "new"),
          ask("old", "done", "new"),
          ask("kept", "done", "kept"),
        ]),
      ).toEqual([
        { status: "changed", state: "done" },
        { status: "unavailable" },
        { status: "changed", state: "done" },
      ]);
    } finally {
      await env.MAIL_CATALOG.exec("DROP TRIGGER synthetic_refusal");
    }
    // More than set_mail_state takes: none of them.
    const many = Array.from({ length: 51 }, (_, index) => ask(`many-${index}`, "done", "new"));
    expect(new Set((await mail().setStates(many)).map(({ status }) => status))).toEqual(
      new Set(["invalid"]),
    );
  });

  it("reads is: and rfc822msgid: as operators of the search", () => {
    expect(splitSearch("invoice is:todo rfc822msgid:<a@b.invalid>")).toEqual({
      words: "invoice",
      operators: "is:todo rfc822msgid:<a@b.invalid>",
    });
  });

  it("reads outcome: as an operator of the search", () => {
    expect(splitSearch("invoice outcome:left is:done")).toEqual({
      words: "invoice",
      operators: "outcome:left is:done",
    });
  });

  it("reads -outcome: as an operator of the search", () => {
    expect(splitSearch("invoice -outcome:notified")).toEqual({
      words: "invoice",
      operators: "-outcome:notified",
    });
  });

  it("reads is:spam and -is:spam as operators, other negated words as words", () => {
    expect(splitSearch("invoice -is:Spam is:spam -is:done")).toEqual({
      words: "invoice -is:done",
      operators: "-is:Spam is:spam",
    });
  });
});
