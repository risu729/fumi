import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDraft, updateDraft } from "../src/outbound.ts";
import { dispatchUndoable } from "../src/outbound-schedule.ts";
import type { MailPrincipal } from "../src/principal.ts";
import type { WriteOpening, WriteSource, Written } from "../src/web-context.ts";
import { newDraft } from "../web/draft-keeper.ts";
import { webWrite, type WebWriteEnvironment } from "../src/web-write.ts";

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
const environment = {
  ...env,
  EMAIL: { send },
  MAIL_GRANTS: JSON.stringify({ [ownerId]: grant }),
} as unknown as WebWriteEnvironment;
/** The sends whose seconds run. */
let waiting: string[] = [];
const write = (principal = owner) =>
  webWrite(environment, principal, "UTC", Date.now, (operation) => void waiting.push(operation));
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
  waiting = [];
  send.mockClear();
  await env.MAIL_CATALOG.batch(
    [
      "outbound_recipients",
      "outbound_operations",
      "outbound_schedules",
      "outbound_drafts",
      "outbound_attachments",
      "mail_events",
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
    const answer = await write().send("attempt-1", draft);
    if (answer.status !== "waiting") throw new Error(answer.status);
    expect(waiting).toEqual([answer.operation]);
    let clock = Date.now();
    const pass = async (ms: number) => {
      clock += ms;
    };
    await dispatchUndoable(environment, answer.operation, pass, () => clock);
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

  it("lists the drafts of this sign-in, the last changed first", async () => {
    const id = await received("one");
    const first = await saved({ ...mail, cc: ["bob@two.example"], text: "  A\n\n text " });
    const answer = await saved({ about: { how: "reply", id }, text: "Yes" });
    await createDraft(
      environment,
      { ...owner, id: "user:other" },
      {
        from_address: "owner@example.invalid",
        to: [],
        subject: "",
        payload: { text: "Another's" },
      },
    );
    await env.MAIL_CATALOG.prepare("UPDATE outbound_drafts SET updated_at=1 WHERE draft_id=?")
      .bind(answer.id)
      .run();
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
