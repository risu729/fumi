import { SCHEDULE_LIMITS } from "../src/outbound/outbound-limits.ts";
import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDraft, getDraft, updateDraft } from "../src/outbound/outbound-drafts.ts";
import { sendMail } from "../src/outbound/outbound-submission.ts";
import { dispatchScheduledSends, scheduleSend } from "../src/outbound/outbound-schedule.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import type { WriteOpening, WriteSource, Written } from "../src/web/web-context.ts";
import { newDraft } from "../web/draft-keeper.ts";
import { webMail } from "../src/web/web-mail.ts";
import { webWrite, type WebWriteEnvironment } from "../src/web/web-write.ts";

const owner: MailPrincipal = {
  id: "user:synthetic",
  scopes: ["mail:read", "mail:draft", "mail:send"],
  fromAddresses: ["owner@example.invalid"],
  fromDomains: ["own.example"],
};
const send = vi.fn(async (_message: EmailMessage | EmailMessageBuilder) => ({
  messageId: "<synthetic@fumi.invalid>",
}));
const { id: ownerId, ...grant } = owner;
/** When the alarm of the scheduled sends was asked for. */
let armed: number[] = [];
const environment = {
  ...env,
  EMAIL: { send },
  OUTBOUND_SCHEDULER: { getByName: () => ({ arm: async (at: number) => void armed.push(at) }) },
  MAIL_GRANTS: JSON.stringify({ [ownerId]: grant }),
} as unknown as WebWriteEnvironment;
const write = (principal = owner) => webWrite(environment, principal, "UTC");
/** The alarm once the seconds to take a send back have passed. */
const secondsPass = () =>
  dispatchScheduledSends(environment, () => Date.now() + SCHEDULE_LIMITS.undoSeconds * 1000);
const ready = async (source: WriteSource, principal = owner) => {
  const opening = await write(principal).open(source);
  if (opening.status !== "ready") throw new Error(opening.status);
  return opening as Extract<WriteOpening, { status: "ready" }>;
};
const empty: Written = {
  from: "owner@example.invalid",
  to: [],
  cc: [],
  bcc: [],
  subject: "",
  text: "",
  html: null,
  files: [],
  about: null,
  quote: true,
  originals: false,
  replyTo: null,
};
const saved = async (written: Partial<Written>) => {
  const answer = await write().save(newDraft(), { ...empty, ...written });
  if (answer.status !== "saved") throw new Error(JSON.stringify(answer));
  return answer.draft;
};

const people = (...addresses: string[]) => addresses.map((address) => ({ name: "", address }));
/** A received mail with its body and one file. */
async function received(id: string, metadata: Record<string, unknown> = {}) {
  const rawKey = `ingest/2026-12-11/${id}/raw.eml`;
  const digest = async (value: string) =>
    [
      ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
    ].reduce((hex, byte) => hex + byte.toString(16).padStart(2, "0"), "");
  const body = JSON.stringify({ text: "What was asked.", html: null });
  const bodyKey = `synthetic/${id}/${await digest(body)}`;
  await env.MAIL_ARCHIVE.put(bodyKey, body);
  await env.MAIL_ARCHIVE.put(`synthetic/${id}/file`, "A file");
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(
      `INSERT INTO archive_sources (source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
       VALUES ('email_routing','ingress-v1',?,?,?,'2026-12-11T07:00:00.000Z','present','missing',?,0,0)`,
    ).bind(id, rawKey, `${rawKey}.receipt`, "a".repeat(64)),
    env.MAIL_CATALOG.prepare(
      `INSERT INTO mail_extractions (raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,manifest_key,updated_at)
       VALUES (?,'mime-v1',?,1,?,'complete',?,?,1,?,'synthetic/manifest',0)`,
    ).bind(
      rawKey,
      "a".repeat(64),
      id,
      JSON.stringify({
        subject: "A question",
        from: { name: "Jane Doe", address: "jane@two.example" },
        to: people("Owner@example.invalid", "bob@two.example"),
        cc: people("carol@two.example", "me@own.example"),
        messageId: `<${id}@two.example>`,
        ...metadata,
      }),
      JSON.stringify([
        {
          index: 0,
          filename: "plan.txt",
          mimeType: "text/plain",
          key: `synthetic/${id}/file`,
          size: 6,
          sha256: await digest("A file"),
          related: false,
        },
        {
          index: 1,
          filename: "logo.png",
          mimeType: "image/png",
          key: `synthetic/${id}/logo`,
          size: 4,
          sha256: await digest("Logo"),
          related: true,
        },
      ]),
      bodyKey,
    ),
  ]);
  return `mail_${id}`;
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  armed = [];
  send.mockClear();
  await env.MAIL_CATALOG.batch(
    [
      "outbound_recipients",
      "outbound_operations",
      "outbound_schedules",
      "outbound_drafts",
      "outbound_attachments",
      "mail_extractions",
      "archive_sources",
    ].map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
});

describe("what writing starts with", () => {
  it("answers who wrote the mail, from the address that it came to", async () => {
    const id = await received("one");
    const { draft, written, about } = await ready({ kind: "reply", id });
    expect(draft).toBeNull();
    expect(written).toEqual({
      ...empty,
      // As the grant has it.
      from: "owner@example.invalid",
      to: ["jane@two.example"],
      subject: "Re: A question",
      about: { how: "reply", id },
    });
    expect(about).toEqual({
      who: "Jane Doe",
      files: [
        { name: "plan.txt", size: 6 },
        // Shown in the mail's HTML and not among its files, but sent along.
        { name: "logo.png", size: 4 },
      ],
    });
  });

  it("answers the Reply-To address, and everyone else but the owner", async () => {
    const id = await received("list", { replyTo: people("list@two.example") });
    const { written } = await ready({ kind: "replyAll", id });
    expect(written.to).toEqual(["list@two.example"]);
    expect(written.cc).toEqual(["bob@two.example", "carol@two.example"]);
  });

  it("answers a mail of the owner's to whom that went", async () => {
    const id = await received("own", {
      from: { name: "", address: "me@own.example" },
      to: people("jane@two.example"),
      cc: [],
    });
    const { written } = await ready({ kind: "reply", id });
    expect([written.from, written.to]).toEqual(["me@own.example", ["jane@two.example"]]);
  });

  it("forwards with the files, to nobody yet", async () => {
    const id = await received("one");
    const { written } = await ready({ kind: "forward", id });
    expect(written).toMatchObject({
      to: [],
      subject: "Fwd: A question",
      about: { how: "forward", id },
      originals: true,
    });
  });

  it("refuses a mail that nothing can answer, one there is not, and a lesser sign-in", async () => {
    const id = await received("bare", { messageId: null });
    expect(await write().open({ kind: "reply", id })).toEqual({ status: "not_found" });
    expect(await write().open({ kind: "reply", id: "mail_none" })).toEqual({
      status: "not_found",
    });
    expect(await write().open({ kind: "draft", id: "draft_none" })).toEqual({
      status: "not_found",
    });
    const reader = { ...owner, scopes: ["mail:read"] };
    expect(await write(reader).open({ kind: "new" })).toEqual({ status: "not_allowed" });
    expect(await write(reader).drafts()).toEqual({ status: "not_allowed" });
  });

  it("goes on with the answer that was begun, and with Reply to all's when it is one", async () => {
    const id = await received("one");
    const { written } = await ready({ kind: "reply", id });
    const draft = await saved({ ...written, text: "Begun" });
    const again = await ready({ kind: "reply", id });
    expect(again.draft).toEqual(draft);
    expect(again.written).toEqual({ ...written, text: "Begun" });
    // It goes to one person: everybody is another answer.
    const all = await ready({ kind: "replyAll", id });
    expect(all.draft).toBeNull();
    const toAll = await saved({ ...all.written, text: "To all" });
    expect((await ready({ kind: "replyAll", id })).draft).toEqual(toAll);
    // The forward of it is no answer.
    expect((await ready({ kind: "forward", id })).draft).toBeNull();
  });
});

describe("keeping what is written", () => {
  it("keeps a mail that is not finished, and its next text", async () => {
    const draft = await saved({ text: "a" });
    const next = await write().save(draft, { ...empty, text: "ab", to: ["jane@two.example"] });
    expect(next).toEqual({ status: "saved", draft: { id: draft.id, revision: 2 } });
    const opened = await ready({ kind: "draft", id: draft.id });
    expect(opened.written).toEqual({ ...empty, text: "ab", to: ["jane@two.example"] });
  });

  it("takes the save whose answer was lost for done, and refuses a real conflict", async () => {
    const draft = await saved({ text: "a" });
    const written = { ...empty, text: "ab" };
    await write().save(draft, written);
    expect(await write().save(draft, written)).toEqual({
      status: "saved",
      draft: { id: draft.id, revision: 2 },
    });
    expect(await write().save(draft, { ...empty, text: "abc" })).toEqual({ status: "conflict" });
    expect(await write().discard(draft.id)).toBe(true);
    expect(await write().discard(draft.id)).toBe(true);
    expect(await write().save(draft, written)).toEqual({ status: "conflict" });
  });

  it("keeps a first save whose answer was lost only once, and no one else's ID", async () => {
    const draft = newDraft();
    await write().save(draft, { ...empty, text: "a" });
    expect(await write().save(draft, { ...empty, text: "ab" })).toEqual({
      status: "saved",
      draft: { id: draft.id, revision: 2 },
    });
    const stranger = { ...owner, id: "user:other" };
    expect(await write(stranger).save(draft, { ...empty, text: "b" })).toEqual({
      status: "conflict",
    });
    expect(await write().save({ id: "draft_mine", revision: 0 }, empty)).toEqual({
      status: "conflict",
    });
    // Two more answers were lost, the first of saves that did reach fumi.
    const held = { ...empty, text: "ab" };
    const more = { ...empty, text: "abc" };
    expect(await write().save(draft, more, [held])).toEqual({
      status: "saved",
      draft: { id: draft.id, revision: 3 },
    });
    expect(await write().save(draft, { ...empty, text: "abcd" }, [held])).toEqual({
      status: "conflict",
    });
    expect((await ready({ kind: "draft", id: draft.id })).written.text).toBe("abc");
  });

  it("tells a storage that fails from a mail it does not take", async () => {
    const draft = await saved({ to: ["jane@two.example"], text: "Text" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const prepare = () => {
      throw new Error("synthetic D1 failure");
    };
    const failing = webWrite(
      {
        ...environment,
        MAIL_CATALOG: { prepare, batch: prepare, withSession: () => ({ prepare, batch: prepare }) },
      } as unknown as WebWriteEnvironment,
      owner,
      "UTC",
    );
    expect(await failing.save(draft, empty)).toEqual({ status: "unavailable" });
    expect(await failing.send("attempt-1", draft)).toEqual({ status: "unavailable" });
    expect(await failing.open({ kind: "draft", id: draft.id })).toEqual({ status: "unavailable" });
    expect(await failing.takeBack("send_synthetic")).toBe("unavailable");
    expect(await failing.outcome("send_synthetic")).toBe("unavailable");
    expect(await failing.discard(draft.id)).toBe(false);
    expect(await failing.drafts()).toEqual({ status: "unavailable" });
    expect(log).toHaveBeenCalledTimes(7);
    expect(log.mock.calls.flat().join()).not.toMatch(/synthetic D1|jane|Text/);
    log.mockRestore();
  });

  it("says why it does not take one", async () => {
    expect(await write().save(newDraft(), { ...empty, from: "me@two.example" })).toEqual({
      status: "refused",
      code: "sender_forbidden",
    });
  });

  it("stores a file under a name that a mail can carry", async () => {
    const stored = await write().attach(
      new File(["Notes"], "a/b\u0007.txt", { type: "text/plain" }),
    );
    if (stored.status !== "stored") throw new Error(stored.status);
    expect(stored.file).toMatchObject({ name: "a_b_.txt", size: 5 });
    const draft = await saved({ files: [stored.file] });
    expect((await ready({ kind: "draft", id: draft.id })).written.files).toEqual([stored.file]);
    expect(await write().attach(new File([], "empty.txt"))).toEqual({
      status: "refused",
      code: "attachment_limit",
    });
  });
});

describe("sending what is written", () => {
  const mail = { to: ["jane@two.example"], subject: "Hello", text: "Text" };

  it("waits, and is taken back once", async () => {
    const draft = await saved(mail);
    const answer = await write().send("attempt-1", draft);
    if (answer.status !== "waiting") throw new Error(answer.status);
    expect(answer.seconds).toBe(10);
    expect(await write().outcome(answer.operation)).toBe("waiting");
    // Asked again after an answer that was lost, it is the same send.
    expect(await write().send("attempt-1", draft)).toMatchObject({ operation: answer.operation });
    expect(await listed()).toEqual([]);
    expect(await write().takeBack(answer.operation)).toBe("taken");
    expect(await write().outcome(answer.operation)).toBe("failed");
    expect(await listed()).toEqual([draft.id]);
    expect(await write().takeBack("send_none")).toBe("gone");
    expect(send).not.toHaveBeenCalled();
  });

  it("goes out once its seconds are over", async () => {
    const draft = await saved(mail);
    const asked = Date.now();
    const answer = await write().send("attempt-1", draft);
    if (answer.status !== "waiting") throw new Error(answer.status);
    expect(armed).toHaveLength(1);
    expect(armed[0]).toBeGreaterThanOrEqual(asked + SCHEDULE_LIMITS.undoSeconds * 1000);
    expect(armed[0]).toBeLessThanOrEqual(Date.now() + SCHEDULE_LIMITS.undoSeconds * 1000);
    await secondsPass();
    expect(await write().outcome(answer.operation)).toBe("sent");
    expect(send).toHaveBeenCalledOnce();
    expect(await write().takeBack(answer.operation)).toBe("gone");
    expect(await write().send("attempt-1", draft)).toEqual({ status: "sent" });
    // Its draft is done with, until it is written on.
    expect(await listed()).toEqual([]);
  });

  it("refuses one without a recipient, and one changed elsewhere", async () => {
    const draft = await saved({ text: "Text" });
    expect(await write().send("attempt-1", draft)).toEqual({
      status: "refused",
      code: "invalid_recipients",
    });
    await write().save(draft, { ...empty, ...mail });
    expect(await write().send("attempt-2", draft)).toEqual({ status: "conflict" });
  });

  const listed = async () => {
    const list = await write().drafts();
    if (list.status !== "ready") throw new Error(list.status);
    return list.rows.map(({ id }) => id);
  };

  it("lists the drafts, whoever wrote them, the last changed first", async () => {
    const id = await received("one");
    const first = await saved({ ...mail, cc: ["bob@two.example"], text: "  A\n\n text " });
    const answer = await saved({ about: { how: "reply", id }, text: "Yes" });
    const theirs = await createDraft(
      environment,
      { ...owner, id: "service:agent" },
      {
        from_address: "owner@example.invalid",
        to: [],
        subject: "",
        payload: { text: "Another's" },
      },
    );
    await env.MAIL_CATALOG.batch(
      [answer.id, theirs.draft_id].map((draft, index) =>
        env.MAIL_CATALOG.prepare("UPDATE outbound_drafts SET updated_at=? WHERE draft_id=?").bind(
          index + 1,
          draft,
        ),
      ),
    );
    const list = await write().drafts();
    if (list.status !== "ready") throw new Error(list.status);
    expect(list.more).toBe(false);
    expect(list.rows).toMatchObject([
      {
        id: first.id,
        to: { address: "jane@two.example", others: 1 },
        subject: "Hello",
        preview: "A text",
        how: null,
      },
      { id: theirs.draft_id, preview: "Another's" },
      { id: answer.id, updatedAt: "1970-01-01T00:00:00.001Z", to: null, how: "reply" },
    ]);
  });

  it("opens an agent's draft, whose HTML goes as text once it is changed", async () => {
    const { draft_id: id } = await createDraft(environment, owner, {
      from_address: "owner@example.invalid",
      to: ["jane@two.example"],
      subject: "Hello",
      // What most recipients would see is what the owner sees.
      payload: { text: "Something else", html: "<p>From an <b>agent</b></p>" },
      reply_to: "answers@example.invalid",
    });
    const opened = await ready({ kind: "draft", id });
    expect(opened.written).toMatchObject({
      text: "From an agent",
      html: "<p>From an <b>agent</b></p>",
      replyTo: "answers@example.invalid",
    });
    await write().save(opened.draft!, { ...opened.written, text: "Mine", html: null });
    const { written } = await ready({ kind: "draft", id });
    expect(written).toMatchObject({ text: "Mine", html: null, replyTo: "answers@example.invalid" });
    await updateDraft(environment, owner, id, 2, {
      from_address: "owner@example.invalid",
      to: [],
      subject: "",
      payload: { text: "Agent again" },
    });
    expect(await write().save({ id, revision: 2 }, written)).toEqual({ status: "conflict" });
  });
});

const HOUR = 3_600_000;
const inAnHour = () => new Date(Date.now() + HOUR).toISOString();
/** The page of a send, and the drafts and what waits by their IDs. */
const page = async (operation: string, principal = owner) =>
  webMail(environment, principal, "UTC").readSent(`sent_${operation}`);
const waitingRows = async () => {
  const list = await write().waiting();
  if (list.status !== "ready") throw new Error(list.status);
  return list.rows;
};
const reached = (operation: string, address: string, state: string) =>
  env.MAIL_CATALOG.prepare(
    "UPDATE outbound_recipients SET state=? WHERE operation_id=? AND address=?",
  )
    .bind(state, operation, address)
    .run();

describe("sending at a set time", () => {
  it("waits in its own list and on its page, and is a draft again when it is taken back", async () => {
    const draft = await saved({ to: ["jane@two.example"], subject: "Hello", text: "Some  text" });
    const at = inAnHour();
    const answer = await write().send("later", draft, at);
    if (answer.status !== "scheduled") throw new Error(answer.status);
    expect(armed).toEqual([Date.parse(at)]);
    // The same attempt once more is the same send.
    expect(await write().send("later", draft, at)).toEqual(answer);
    expect(await waitingRows()).toEqual([
      {
        id: `sent_${answer.operation}`,
        at,
        held: null,
        to: { address: "jane@two.example", others: 0 },
        subject: "Hello",
        preview: "Some text",
      },
    ]);
    expect(await page(answer.operation)).toMatchObject({
      status: "ready",
      mail: { sentAt: at, notSent: { state: "scheduled", why: null }, followUp: false },
    });
    // It names whom the owner writes to.
    expect(await page(answer.operation, { ...owner, scopes: ["mail:read"] })).toEqual({
      status: "not_found",
    });
    expect(await page(answer.operation, { ...owner, id: "user:other" })).toMatchObject({
      status: "ready",
    });
    expect(await write().revise(`sent_${answer.operation}`, true)).toEqual({
      status: "draft",
      id: draft.id,
    });
    expect(await waitingRows()).toEqual([]);
    expect(await page(answer.operation)).toEqual({ status: "not_found" });
  });

  it("refuses a time that is over", async () => {
    const draft = await saved({ to: ["jane@two.example"], text: "Text" });
    expect(await write().send("over", draft, "2026-01-01T00:00:00.000Z")).toEqual({
      status: "refused",
      code: "invalid_send_at",
    });
  });

  it("lists first what was held, whose text is kept to send it again", async () => {
    const mail = {
      from_address: "owner@example.invalid",
      to: ["jane@two.example"],
      cc: ["bob@two.example"],
      subject: "An agent's",
      payload: { text: "Its text" },
    };
    // An agent's, without a draft.
    const held = await scheduleSend(environment, owner, "held", inAnHour(), {
      mail: {},
      resolve: async () => mail,
    });
    await dispatchScheduledSends(environment, () => Date.now() + 2 * HOUR);
    await dispatchScheduledSends(environment, () => Date.now() + 3 * HOUR);
    const draft = await saved({ to: ["jane@two.example"], text: "Text" });
    await write().send("later", draft, inAnHour());
    const rows = await waitingRows();
    expect(rows.map(({ held: why, subject }) => [why, subject])).toEqual([
      ["Its time passed before fumi could send it.", "An agent's"],
      [null, ""],
    ]);
    expect(await page(held.operation_id)).toMatchObject({
      mail: { notSent: { state: "held", why: "Its time passed before fumi could send it." } },
    });
    const id = `sent_${held.operation_id}`;
    const answer = await write().revise(id, true);
    if (answer.status !== "draft") throw new Error(answer.status);
    const { written } = await ready({ kind: "draft", id: answer.id });
    expect(written).toMatchObject({ to: mail.to, cc: mail.cc, text: "Its text" });
    expect(await waitingRows()).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("removes the text of what was held after thirty days", async () => {
    const draft = await saved({ to: ["jane@two.example"], text: "Text" });
    const answer = await write().send("later", draft, inAnHour());
    if (answer.status !== "scheduled") throw new Error(answer.status);
    const key = `outbound/sent/${answer.operation}/input.json`;
    await dispatchScheduledSends(environment, () => Date.now() + 2 * HOUR);
    await dispatchScheduledSends(environment, () => Date.now() + 29 * 24 * HOUR);
    expect(await env.MAIL_ARCHIVE.head(key)).not.toBeNull();
    await dispatchScheduledSends(environment, () => Date.now() + 31 * 24 * HOUR);
    expect(await env.MAIL_ARCHIVE.head(key)).toBeNull();
    // Nothing is left to do with it but its draft, which stays in Drafts.
    expect(await waitingRows()).toEqual([]);
    expect(await page(answer.operation)).toEqual({ status: "content_unavailable" });
    expect((await ready({ kind: "draft", id: draft.id })).written.text).toBe("Text");
  });
});

describe("a send that is not what its page showed any more", () => {
  const scheduled = async (key: string) => {
    const draft = await saved({ to: ["jane@two.example"], text: "Text" });
    const answer = await write().send(key, draft, inAnHour());
    if (answer.status !== "scheduled") throw new Error(answer.status);
    return { draft, operation: answer.operation, id: `sent_${answer.operation}` };
  };

  it("has gone since, or was taken back elsewhere", async () => {
    const gone = await scheduled("gone");
    await dispatchScheduledSends(environment, () => Date.now() + HOUR + 60_000);
    expect(send).toHaveBeenCalledOnce();
    // Also when it did not arrive: the owner asked to take it back, not to send it again.
    await reached(gone.operation, "jane@two.example", "bounced");
    expect(await write().revise(gone.id, true)).toEqual({ status: "gone" });
    const cancelled = await scheduled("cancelled");
    expect(await write().takeBack(cancelled.operation)).toBe("taken");
    expect(await write().revise(cancelled.id, true)).toEqual({ status: "gone" });
  });

  it("is over once its draft was sent", async () => {
    const held = await scheduled("held");
    await dispatchScheduledSends(environment, () => Date.now() + 2 * HOUR);
    expect(await waitingRows()).toHaveLength(1);
    const again = await write().send("by-hand", held.draft);
    if (again.status !== "waiting") throw new Error(JSON.stringify(again));
    // From the moment it waits, not only once it has gone.
    expect(await waitingRows()).toHaveLength(1);
    expect((await waitingRows())[0]).toMatchObject({ id: `sent_${again.operation}`, held: null });
    await secondsPass();
    expect(send).toHaveBeenCalledOnce();
    expect(await waitingRows()).toEqual([]);
    const newer = `sent_${again.operation}`;
    expect(await page(held.operation)).toMatchObject({
      mail: { notSent: { state: "held" }, newer },
    });
    expect(await write().revise(held.id, true)).toEqual({ status: "newer", id: newer });
  });

  it("is still taken back when a draft made of it was sent", async () => {
    const mail = {
      from_address: "owner@example.invalid",
      to: ["jane@two.example"],
      subject: "",
      payload: { text: "Text" },
    };
    const first = await scheduleSend(environment, owner, "first", inAnHour(), {
      mail: {},
      resolve: async () => mail,
    });
    const id = `sent_${first.operation_id}`;
    const answer = await write().revise(id, true);
    if (answer.status !== "draft") throw new Error(answer.status);
    const again = await write().send("again", { id: answer.id, revision: 1 });
    if (again.status !== "waiting") throw new Error(again.status);
    // As when the draft was made and the send could not be cancelled.
    await env.MAIL_CATALOG.prepare(
      "UPDATE outbound_schedules SET state='scheduled' WHERE operation_id=?",
    )
      .bind(first.operation_id)
      .run();
    expect(await write().revise(id, true)).toEqual({
      status: "newer",
      id: `sent_${again.operation}`,
    });
    expect((await waitingRows()).map((row) => row.id)).toEqual([`sent_${again.operation}`]);
  });

  it("finds what was sent since by the drafts alone", async () => {
    const plans: string[] = [];
    const prepare = env.MAIL_CATALOG.prepare.bind(env.MAIL_CATALOG);
    const { operation, id } = await scheduled("plans");
    await dispatchScheduledSends(environment, () => Date.now() + HOUR + 60_000);
    await reached(operation, "jane@two.example", "bounced");
    const watched = vi.spyOn(env.MAIL_CATALOG, "prepare").mockImplementation((sql) => {
      plans.push(sql);
      return prepare(sql);
    });
    const answer = await write().revise(id, false);
    if (answer.status !== "draft") throw new Error(answer.status);
    await ready({ kind: "draft", id: answer.id });
    watched.mockRestore();
    const plan = async (part: string) => {
      const sql = plans.find((one) => one.includes(part))!;
      const count = sql.includes("?1") ? 2 : sql.split("?").length - 1;
      const { results } = await prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...Array.from({ length: count }, () => "[]"))
        .all<{ detail: string }>();
      return results.map(({ detail }) => detail).join("\n");
    };
    const made = await plan("SELECT draft_id,operation_id FROM (");
    expect(made).toContain("outbound_operations_draft (draft_id>? AND");
    expect(made).toContain("outbound_schedules_draft (draft_id>? AND");
    expect(await plan("CROSS JOIN")).toMatch(/SCAN r USING INDEX outbound_recipients_failed/);
  });

  it("does not hide the mail that waits behind what was held", async () => {
    const held = await scheduled("held");
    await dispatchScheduledSends(environment, () => Date.now() + 2 * HOUR);
    const columns =
      "principal_id,idempotency_key,request_hash,input_key,input_hash,send_at,next_attempt_at,undo,state,failure_code,created_at,updated_at";
    await env.MAIL_CATALOG.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<60)
      INSERT INTO outbound_schedules(operation_id,${columns})
      SELECT operation_id||'-'||i,${columns.replace("idempotency_key", "idempotency_key||'-'||i")}
      FROM outbound_schedules,n WHERE operation_id=?`,
    )
      .bind(held.operation)
      .run();
    const later = await scheduled("later");
    const answer = await write().waiting();
    if (!("rows" in answer)) throw new Error(answer.status);
    expect(answer.more).toBe(true);
    expect(answer.rows).toHaveLength(51);
    expect(answer.rows.at(-1)).toMatchObject({ id: later.id, held: null });
    // What was held can be taken off the list.
    expect(await write().takeBack(held.operation)).toBe("taken");
    expect(await page(held.operation)).toEqual({ status: "not_found" });
  });
});

describe("a sent mail", () => {
  const answerTo = async (id: string, extra = {}) =>
    sendMail(
      environment,
      owner,
      {
        from_address: "owner@example.invalid",
        to: ["jane@two.example", "bob@two.example"],
        cc: ["carol@two.example"],
        subject: "Re: A question",
        payload: { text: "The answer." },
        reply_message_id: `ingest/2026-12-11/${id}/raw.eml`,
        include_attachments: true,
        ...extra,
      },
      `answer-${id}`,
    );

  it("goes again, as it went, to those alone whom it did not reach", async () => {
    await received("one");
    await env.MAIL_ARCHIVE.put("synthetic/one/logo", "Logo");
    const { operation_id: operation } = await answerTo("one");
    expect(await write().revise(`sent_${operation}`, false)).toEqual({ status: "gone" });
    await reached(operation, "bob@two.example", "bounced");
    const answer = await write().revise(`sent_${operation}`, false);
    if (answer.status !== "draft") throw new Error(answer.status);
    // Asked for again, it is that draft and not a second one.
    expect(await write().revise(`sent_${operation}`, false)).toEqual(answer);
    const { written, failed } = await ready({ kind: "draft", id: answer.id });
    expect(failed).toEqual(["bob@two.example"]);
    expect(written).toMatchObject({
      to: ["bob@two.example"],
      cc: [],
      subject: "Re: A question",
      about: { how: "reply", id: "mail_one" },
      quote: false,
      originals: false,
    });
    // What it quoted is in its text by now, and the files of the mail are its own.
    expect(written.text).toMatch(/^The answer\.[^]*> What was asked\./);
    expect(written.files.map(({ name }) => name)).toEqual(["plan.txt", "logo.png"]);
    const draft = await getDraft(environment, owner, answer.id);
    send.mockClear();
    const again = await write().send("again", { id: answer.id, revision: draft.revision });
    if (again.status !== "waiting") throw new Error(again.status);
    await secondsPass();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toMatchObject({
      to: ["bob@two.example"],
      headers: { "In-Reply-To": "<one@two.example>" },
    });
    // It was sent again: it is not offered for bob a second time, also without its draft.
    const newer = `sent_${again.operation}`;
    expect(await page(operation)).toMatchObject({ mail: { newer } });
    await write().discard(answer.id);
    expect(await write().revise(`sent_${operation}`, false)).toEqual({
      status: "newer",
      id: newer,
    });
    // One whose failure is heard of later gets a draft that has them.
    await reached(operation, "jane@two.example", "bounced");
    const later = await write().revise(`sent_${operation}`, false);
    if (later.status !== "draft") throw new Error(later.status);
    expect(later.id).not.toBe(answer.id);
    expect((await ready({ kind: "draft", id: later.id })).written).toMatchObject({
      to: ["jane@two.example"],
      cc: [],
    });
    // Nor is anybody in two drafts: a third one is not for jane, who has hers.
    await reached(operation, "carol@two.example", "bounced");
    const third = await write().revise(`sent_${operation}`, false);
    if (third.status !== "draft") throw new Error(third.status);
    expect((await ready({ kind: "draft", id: third.id })).written).toMatchObject({
      to: ["carol@two.example"],
      cc: [],
    });
  });

  it("knows of a second try that was refused, thrown away and made again", async () => {
    await received("one");
    await env.MAIL_ARCHIVE.put("synthetic/one/logo", "Logo");
    const { operation_id: operation } = await answerTo("one");
    await reached(operation, "bob@two.example", "bounced");
    const sendAgain = async (id: string, key: string) => {
      const draft = await write().revise(id, false);
      if (draft.status !== "draft") throw new Error(draft.status);
      const again = await write().send(key, { id: draft.id, revision: 1 });
      if (again.status !== "waiting") throw new Error(again.status);
      await secondsPass();
      return { draft: draft.id, operation: again.operation };
    };
    send.mockRejectedValueOnce(
      Object.assign(new Error("synthetic"), { code: "E_SENDER_NOT_VERIFIED" }),
    );
    const refused = await sendAgain(`sent_${operation}`, "second");
    await write().discard(refused.draft);
    const third = await sendAgain(`sent_${refused.operation}`, "third");
    expect(await write().revise(`sent_${operation}`, false)).toEqual({
      status: "newer",
      id: `sent_${third.operation}`,
    });
  });

  it("does not take a draft for everybody for one that failed", async () => {
    const mail = {
      from_address: "owner@example.invalid",
      to: ["jane@two.example", "bob@two.example"],
      subject: "",
      payload: { text: "Text" },
    };
    const { operation_id: operation } = await scheduleSend(environment, owner, "all", inAnHour(), {
      mail: {},
      resolve: async () => mail,
    });
    const id = `sent_${operation}`;
    // The draft is made, and the send could not be cancelled: it goes at its time.
    const everybody = await write().revise(id, true);
    if (everybody.status !== "draft") throw new Error(everybody.status);
    await env.MAIL_CATALOG.prepare("UPDATE outbound_schedules SET state='scheduled'").run();
    await dispatchScheduledSends(environment, () => Date.now() + HOUR + 60_000);
    await reached(operation, "bob@two.example", "bounced");
    const answer = await write().revise(id, false);
    if (answer.status !== "draft") throw new Error(answer.status);
    expect((await ready({ kind: "draft", id: answer.id })).written.to).toEqual(["bob@two.example"]);
  });

  it("is sent again when the mail it answered is gone, and not without its files", async () => {
    await received("one");
    await env.MAIL_ARCHIVE.put("synthetic/one/logo", "Logo");
    const { operation_id: operation } = await answerTo("one");
    await reached(operation, "jane@two.example", "failed");
    await env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions").run();
    await env.MAIL_ARCHIVE.delete("synthetic/one/logo");
    expect(await write().revise(`sent_${operation}`, false)).toEqual({
      status: "refused",
      code: "attachment_unavailable",
    });
    await env.MAIL_ARCHIVE.put("synthetic/one/logo", "Logo");
    const answer = await write().revise(`sent_${operation}`, false);
    if (answer.status !== "draft") throw new Error(answer.status);
    expect((await ready({ kind: "draft", id: answer.id })).written).toMatchObject({
      to: ["jane@two.example"],
      about: null,
    });
  });

  it("is followed up on, to whom it went", async () => {
    await received("one");
    const { operation_id: operation } = await answerTo("one");
    const id = `sent_${operation}`;
    expect(await page(operation)).toMatchObject({ mail: { followUp: true, notSent: null } });
    const { written, about } = await ready({ kind: "reply", id });
    expect(written).toMatchObject({
      from: "owner@example.invalid",
      to: ["jane@two.example", "bob@two.example"],
      cc: [],
      subject: "Re: A question",
      about: { how: "reply", id },
    });
    expect(about?.who).toBe("jane@two.example");
    expect((await ready({ kind: "replyAll", id })).written.cc).toEqual(["carol@two.example"]);
    const draft = await saved({ ...written, text: "One more thing." });
    expect((await ready({ kind: "reply", id })).draft).toEqual(draft);
    // The answer to those in To is not Reply to all's.
    expect(await ready({ kind: "replyAll", id })).toMatchObject({
      draft: null,
      written: { cc: ["carol@two.example"] },
    });
    expect(await write().open({ kind: "forward", id })).toEqual({ status: "not_found" });
  });

  it("shows one that the provider refused, whose draft goes on", async () => {
    const draft = await saved({ to: ["jane@two.example"], text: "Text" });
    const answer = await write().send("refused", draft);
    if (answer.status !== "waiting") throw new Error(answer.status);
    send.mockRejectedValueOnce(
      Object.assign(new Error("synthetic"), { code: "E_SENDER_NOT_VERIFIED" }),
    );
    await secondsPass();
    expect(await page(answer.operation)).toMatchObject({
      mail: { notSent: { state: "refused", why: null }, newer: null, followUp: false },
    });
    // It was refused whole, which is no fault of the address.
    expect((await ready({ kind: "draft", id: draft.id })).failed).toEqual([]);
    expect(await write().revise(`sent_${answer.operation}`, false)).toEqual({
      status: "draft",
      id: draft.id,
    });
  });
});
