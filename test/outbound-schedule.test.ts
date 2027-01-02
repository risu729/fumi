import { SCHEDULE_LIMITS } from "../src/outbound/outbound-limits.ts";
import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMailReplyLinks } from "../src/mail/mail-reply-links.ts";
import {
  cancelScheduledSend,
  dispatchScheduledSends,
  listScheduledSends,
  nextScheduledSend,
  scheduleSend,
  sendWithUndo,
} from "../src/outbound/outbound-schedule.ts";
import { uploadAttachment } from "../src/outbound/outbound-attachments.ts";
import {
  createDraft,
  deleteDraft,
  getDraft,
  updateDraft,
} from "../src/outbound/outbound-drafts.ts";
import type { OutboundContext, MailInput } from "../src/outbound/outbound-input.ts";
import { getSentMail, listSentMail } from "../src/outbound/outbound-sent.ts";
import { getSendStatus, sendDraft, sendMail } from "../src/outbound/outbound-submission.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";

const owner: MailPrincipal = {
  id: "user:scheduled",
  scopes: ["mail:read", "mail:draft", "mail:send"],
  fromAddresses: ["sender@example.invalid"],
};
const other = { ...owner, id: "service:other" };
const readOnly = { ...owner, scopes: ["mail:read"] };
const mail: MailInput = {
  from_address: "sender@example.invalid",
  to: ["recipient@example.invalid"],
  bcc: ["private@example.invalid"],
  subject: "Approved subject",
  payload: { text: "Synthetic body" },
};
const due = Date.now() + 3_600_000;
const at = new Date(due).toISOString();
const schedule = (input: MailInput = mail) => ({ mail: input, resolve: async () => input });
const grants = (principal: MailPrincipal = owner) =>
  JSON.stringify({
    [principal.id]: { scopes: principal.scopes, fromAddresses: principal.fromAddresses },
  });
function context(
  send = vi.fn(async (_value: EmailMessageBuilder) => ({
    messageId: `<${crypto.randomUUID()}@provider.invalid>`,
  })),
) {
  const ctx = {
    MAIL_CATALOG: env.MAIL_CATALOG,
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    MAIL_GRANTS: grants(),
    EMAIL: { send } as unknown as SendEmail,
  };
  return { ctx, send };
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    [
      "mail_reply_links",
      "mail_reply_link_sources",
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
afterEach(() => {
  vi.restoreAllMocks();
});

async function received(id: string, reply = false) {
  const raw = `ingest/synthetic/${id}/raw.eml`;
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(`INSERT INTO archive_sources
      (source_kind,source_namespace,external_id,raw_key,receipt_key,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
      VALUES ('email_routing','ingress-v1',?,?,?,'present','missing',?,0,0)`).bind(
      id,
      raw,
      `${raw}.receipt`,
      "a".repeat(64),
    ),
    env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions
      (raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,body_json_key,manifest_key,updated_at)
      VALUES (?,'mime-v1',?,1,?,'complete',?,'[]','synthetic/body-json',?,0)`).bind(
      raw,
      "a".repeat(64),
      id,
      JSON.stringify({
        subject: "Private synthetic parent",
        messageId: `<${id}@example.invalid>`,
        ...(reply ? { inReplyTo: "<parent@example.invalid>" } : {}),
      }),
      `synthetic/manifest/${id}`,
    ),
  ]);
  await buildMailReplyLinks(env, raw);
  return raw;
}

async function count(ctx: OutboundContext, table: string) {
  return ctx.MAIL_CATALOG.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n");
}

/** Change the observed world on the D1 round trip that claims a schedule.
 * The transaction itself still runs against real local D1. */
function onClaim(ctx: OutboundContext, change: () => Promise<void>) {
  const session = ctx.MAIL_CATALOG.withSession.bind(ctx.MAIL_CATALOG);
  vi.spyOn(ctx.MAIL_CATALOG, "withSession").mockImplementation((constraint) => {
    const db = session(constraint);
    const prepare = db.prepare.bind(db);
    const batch = db.batch.bind(db);
    let claiming = false;
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("UPDATE outbound_schedules SET state='dispatched'")) claiming = true;
      return prepare(sql);
    });
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      if (claiming) {
        claiming = false;
        await change();
      }
      return batch(statements);
    });
    return db;
  });
}

describe("scheduled submission in workerd", () => {
  it("freezes private content, waits until due, claims once and reports ordinary delivery status", async () => {
    const { ctx, send } = context();
    const approved = await scheduleSend(ctx, owner, "once", at, schedule());
    expect(approved).toMatchObject({
      state: "scheduled",
      send_at: at,
      recipients: [],
      provider_message_id: null,
    });
    expect(JSON.stringify(approved)).not.toContain("private");
    expect(await listSentMail(ctx, owner)).toMatchObject({ messages: [] });
    await expect(getSentMail(ctx, owner, approved.operation_id)).rejects.toMatchObject({
      code: "send_not_found",
    });
    expect(await count(ctx, "outbound_recipients")).toBe(0);
    await dispatchScheduledSends(ctx, () => due - 1);
    expect(send).not.toHaveBeenCalled();
    const offset = new Date(due + 3_600_000).toISOString().replace("Z", "+01:00");
    expect(await scheduleSend(ctx, owner, "once", offset, schedule())).toEqual(approved);
    await expect(
      scheduleSend(ctx, owner, "once", new Date(due + 1).toISOString(), schedule()),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(
      scheduleSend(ctx, owner, "once", at, schedule({ ...mail, subject: "Different" })),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(sendMail(ctx, owner, mail, "once")).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
    await Promise.all([
      dispatchScheduledSends(ctx, () => due),
      dispatchScheduledSends(ctx, () => due),
    ]);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: mail.to, bcc: mail.bcc, text: mail.payload.text }),
    );
    expect(await getSendStatus(ctx, owner, approved.operation_id)).toMatchObject({
      state: "accepted",
      recipients: expect.arrayContaining([expect.objectContaining({ kind: "bcc" })]),
    });
    expect(await listScheduledSends(ctx, owner)).toMatchObject({ scheduled_sends: [] });
    await expect(cancelScheduledSend(ctx, owner, approved.operation_id)).rejects.toMatchObject({
      code: "too_late_to_cancel",
    });
    vi.spyOn(Date, "now").mockReturnValue(due + 1);
    expect(await scheduleSend(ctx, owner, "once", at, schedule())).toMatchObject({
      operation_id: approved.operation_id,
      state: "accepted",
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it("fences every draft revision, including edits by an old Worker, and never substitutes new content", async () => {
    const { ctx, send } = context();
    const draft = await createDraft(ctx, owner, mail);
    const first = { draft: { id: draft.draft_id, revision: 1 } };
    const scheduled = await scheduleSend(ctx, owner, "first", at, first);
    const keys = async () =>
      (await ctx.MAIL_ARCHIVE.list({ prefix: "outbound/sent/" })).objects.map(({ key }) => key);
    const before = await keys();
    await expect(scheduleSend(ctx, owner, "competing", at, first)).rejects.toMatchObject({
      code: "draft_conflict",
    });
    await expect(sendDraft(ctx, owner, draft.draft_id, 1, "immediate")).rejects.toMatchObject({
      code: "draft_conflict",
    });
    expect(await keys()).toEqual(before);
    const update = await updateDraft(ctx, owner, draft.draft_id, 1, {
      ...mail,
      subject: "Reviewed again",
    });
    expect(await scheduleSend(ctx, owner, "first", at, first)).toMatchObject({
      operation_id: scheduled.operation_id,
      state: "cancelled",
      failure_code: "draft_changed",
    });
    await expect(scheduleSend(ctx, owner, "stale", at, first)).rejects.toMatchObject({
      code: "draft_conflict",
    });
    const second = { draft: { id: draft.draft_id, revision: update.revision } };
    await expect(scheduleSend(ctx, owner, "first", at, second)).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
    const approved = await scheduleSend(ctx, owner, "second", at, second);
    await dispatchScheduledSends(ctx, () => due);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ subject: "Reviewed again" }),
    );
    expect(await getSendStatus(ctx, owner, approved.operation_id)).toMatchObject({
      state: "accepted",
    });
    await expect(sendDraft(ctx, owner, draft.draft_id, 2, "another")).rejects.toMatchObject({
      code: "draft_conflict",
    });
  });

  it("needs the scope to list and cancel, and retains key reservations after cancellation", async () => {
    const { ctx, send } = context();
    const approved = await scheduleSend(ctx, owner, "key", at, schedule());
    const id = approved.operation_id;
    await expect(cancelScheduledSend(ctx, readOnly, id)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(listScheduledSends(ctx, readOnly)).rejects.toMatchObject({ code: "forbidden" });
    await expect(scheduleSend(ctx, readOnly, "other", at, schedule())).rejects.toMatchObject({
      code: "forbidden",
    });
    const listing = await listScheduledSends(ctx, owner);
    expect(listing.scheduled_sends).toMatchObject([
      { operation_id: id, send_at: at, state: "scheduled" },
    ]);
    expect(JSON.stringify(listing)).not.toMatch(
      /example.invalid|Synthetic body|Approved subject|input_key|idempotency_key/,
    );
    const cancelled = await cancelScheduledSend(ctx, owner, id);
    expect(await cancelScheduledSend(ctx, owner, id)).toEqual(cancelled);
    expect(await scheduleSend(ctx, owner, "key", at, schedule())).toMatchObject({
      state: "cancelled",
    });
    await expect(sendMail(ctx, owner, mail, "key")).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
    // The old immediate INSERT OR IGNORE is fenced in D1 too.
    await ctx.MAIL_CATALOG.prepare(`INSERT OR IGNORE INTO outbound_operations
      (operation_id,principal_id,idempotency_key,input_hash,from_address,input_key,receipt_key,state,created_at,updated_at)
      VALUES ('send_old',?,'key','synthetic','sender@example.invalid','a','b','prepared',0,0)`)
      .bind(owner.id)
      .run();
    expect(await count(ctx, "outbound_operations")).toBe(0);
    const cleaned = await dispatchScheduledSends(ctx, () => due);
    expect(cleaned.removed).toBe(1);
    expect(await ctx.MAIL_ARCHIVE.head(`outbound/sent/${id}/input.json`)).toBeNull();
    expect(send).not.toHaveBeenCalled();
    await sendMail(ctx, other, mail, "key");
    await expect(scheduleSend(ctx, other, "key", at, schedule())).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
  });

  it("uses a real calendar date, an explicit offset, and at most thirty days", async () => {
    const { ctx, send } = context();
    const now = Date.parse("2026-02-01T00:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const invalid = [
      "2026-02-01T00:00:00Z",
      "2026-02-02T10:10:10",
      "2026-02-30T01:00:00Z",
      "2026-02-02T24:00:00Z",
      "2026-02-02T01:00:00-00:00",
      "2026-02-02T01:00:00.0001Z",
      "2026-03-03T00:00:00.001Z",
    ];
    await Promise.all(
      invalid.map(async (time) =>
        expect(scheduleSend(ctx, owner, "key", time, schedule())).rejects.toMatchObject({
          code: "invalid_send_at",
        }),
      ),
    );
    expect(await scheduleSend(ctx, owner, "key", "2026-03-03T00:00:00Z", schedule())).toMatchObject(
      { state: "scheduled" },
    );
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["missing", "send", "sender", "draft", "read"])(
    "holds on a changed %s grant",
    async (change) => {
      const { ctx, send } = context();
      const draft = await createDraft(
        ctx,
        owner,
        change === "read"
          ? { ...mail, reply_message_id: await received("parent"), quote: false }
          : mail,
      );
      const queued = await scheduleSend(ctx, owner, "current", at, {
        draft: { id: draft.draft_id, revision: 1 },
      });
      ctx.MAIL_GRANTS =
        change === "missing"
          ? "{}"
          : grants({
              ...owner,
              scopes: owner.scopes.filter((scope) => scope !== `mail:${change}`),
              fromAddresses: change === "sender" ? [] : owner.fromAddresses,
            });
      expect(await dispatchScheduledSends(ctx, () => due)).toMatchObject({ held: 1 });
      expect(await getSendStatus(ctx, owner, queued.operation_id)).toMatchObject({
        state: "needs_review",
        failure_code: "permission_changed",
      });
      ctx.MAIL_GRANTS = grants();
      await dispatchScheduledSends(ctx, () => due);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(["missing", "sender", "unrelated"])(
    "checks a %s grant change visible during the last preflight read",
    async (change) => {
      const { ctx, send } = context();
      const queued = await scheduleSend(ctx, owner, "preflight", at, schedule());
      const read = ctx.MAIL_ARCHIVE.get.bind(ctx.MAIL_ARCHIVE);
      vi.spyOn(ctx.MAIL_ARCHIVE, "get").mockImplementationOnce(async (key) => {
        const object = await read(key);
        ctx.MAIL_GRANTS =
          change === "missing"
            ? "{}"
            : grants({
                ...owner,
                fromAddresses: change === "sender" ? [] : owner.fromAddresses,
                scopes: [...owner.scopes, "mail:import"],
              });
        return object;
      });
      const result = await dispatchScheduledSends(ctx, () => due);
      if (change === "unrelated") {
        expect(result).toMatchObject({ submitted: 1, held: 0 });
        expect(send).toHaveBeenCalledOnce();
        return;
      }
      expect(result).toMatchObject({ submitted: 0, held: 1 });
      expect(await getSendStatus(ctx, owner, queued.operation_id)).toMatchObject({
        state: "needs_review",
        failure_code: "permission_changed",
      });
      expect(await count(ctx, "outbound_operations")).toBe(0);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("keeps the approved attachment hash and holds on changed or missing bytes", async () => {
    const { ctx, send } = context();
    const { attachment_id, sha256 } = await uploadAttachment(ctx, owner, {
      filename: "file.txt",
      content_type: "text/plain",
      content_base64: btoa("approved"),
    });
    const approved = await scheduleSend(
      ctx,
      owner,
      "files",
      at,
      schedule({
        ...mail,
        payload: { text: "Attachment", attachments: [{ attachment_id, sha256 }] },
      }),
    );
    const key = await ctx.MAIL_CATALOG.prepare(
      "SELECT object_key FROM outbound_attachments WHERE attachment_id=?",
    )
      .bind(attachment_id)
      .first<string>("object_key");
    await ctx.MAIL_ARCHIVE.put(key!, "modified");
    await dispatchScheduledSends(ctx, () => due);
    expect(await getSendStatus(ctx, owner, approved.operation_id)).toMatchObject({
      state: "needs_review",
      failure_code: "content_unavailable",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("holds a scheduled draft when an indexed answer to its sent parent appears", async () => {
    const { ctx, send } = context(vi.fn(async () => ({ messageId: "<parent@example.invalid>" })));
    const parent = await sendMail(ctx, owner, mail, "parent");
    const draft = await createDraft(ctx, owner, {
      ...mail,
      bcc: [],
      reply_message_id: `sent_${parent.operation_id}`,
      payload: { text: "Checking in" },
    });
    const queued = await scheduleSend(ctx, owner, "follow-up", at, {
      draft: { id: draft.draft_id, revision: draft.revision },
    });
    expect(queued.state).toBe("scheduled");
    await received("answer", true);
    expect(await dispatchScheduledSends(ctx, () => due)).toMatchObject({ submitted: 0, held: 1 });
    expect(await getSendStatus(ctx, owner, queued.operation_id)).toMatchObject({
      state: "needs_review",
      failure_code: "reply_changed",
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it("refuses to schedule against a missing sent record or an uncertain submission", async () => {
    const { ctx, send } = context();
    const parent = await sendMail(ctx, owner, mail, "parent");
    const followUp = schedule({ ...mail, reply_message_id: `sent_${parent.operation_id}` });
    const missing = schedule({ ...mail, reply_message_id: "sent_send_missing" });
    await expect(scheduleSend(ctx, owner, "missing", at, missing)).rejects.toMatchObject({
      code: "send_not_found",
    });
    await ctx.MAIL_CATALOG.prepare(
      "UPDATE outbound_operations SET state='submitting' WHERE operation_id=?",
    )
      .bind(parent.operation_id)
      .run();
    await expect(scheduleSend(ctx, owner, "pending", at, followUp)).rejects.toMatchObject({
      code: "reply_headers_unavailable",
    });
    expect(await count(ctx, "outbound_schedules")).toBe(0);
    expect(send).toHaveBeenCalledOnce();
  });

  it("holds a reply if a new indexed reply arrives or a different reply is submitted", async () => {
    const { ctx, send } = context();
    const reply = { ...mail, reply_message_id: await received("parent"), quote: false };
    const first = await scheduleSend(ctx, owner, "reply", at, schedule(reply));
    await expect(
      sendMail(ctx, owner, { ...mail, forward_message_id: reply.reply_message_id }, "reply"),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await received("new", true);
    await dispatchScheduledSends(ctx, () => due);
    expect(await getSendStatus(ctx, owner, first.operation_id)).toMatchObject({
      state: "needs_review",
      failure_code: "reply_changed",
    });
    await scheduleSend(ctx, owner, "a", at, schedule(reply));
    await scheduleSend(ctx, owner, "b", at, schedule(reply));
    const result = await dispatchScheduledSends(ctx, () => due);
    expect(result).toMatchObject({ submitted: 1, held: 1 });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        headers: {
          "In-Reply-To": "<parent@example.invalid>",
          References: "<parent@example.invalid>",
        },
      }),
    );
  });

  it("queues the push of what it held, also when it stops halfway", async () => {
    const MAIL_TASKS = { send: vi.fn(async () => ({}) as QueueSendResponse) };
    const ctx = { ...context().ctx, MAIL_TASKS };
    const push = [{ task: "push_failed_sends" }, { delaySeconds: 0 }];
    await scheduleSend(ctx, owner, "late", at, schedule());
    await dispatchScheduledSends(ctx, () => due + 3_600_000);
    expect(MAIL_TASKS.send.mock.calls).toEqual([push]);

    await scheduleSend(ctx, owner, "later", at, schedule());
    let reads = 0;
    const clock = () => {
      // After the bulk expiry, before the first page is read.
      if (++reads > 1) throw new Error("synthetic interruption");
      return due + 3_600_000;
    };
    await expect(dispatchScheduledSends(ctx, clock)).rejects.toThrow("synthetic interruption");
    expect(MAIL_TASKS.send.mock.calls).toEqual([push, push]);
  });

  it("shares concurrent retries and never submits beyond the grace period", async () => {
    const { ctx, send } = context();
    const [first, second] = await Promise.all([
      scheduleSend(ctx, owner, "again", at, schedule()),
      scheduleSend(ctx, owner, "again", at, schedule()),
    ]);
    expect(first.operation_id).toBe(second.operation_id);
    await scheduleSend(ctx, owner, "edge", new Date(due + 1).toISOString(), schedule());
    expect(await dispatchScheduledSends(ctx, () => due + 15 * 60_000 + 1)).toMatchObject({
      held: 1,
      submitted: 1,
    });
    expect(await getSendStatus(ctx, owner, first.operation_id)).toMatchObject({
      state: "needs_review",
      failure_code: "too_late",
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it("lets cancellation win during preflight and never leaves a resumable operation", async () => {
    const { ctx, send } = context();
    const queued = await scheduleSend(ctx, owner, "cancel-race", at, schedule());
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const read = ctx.MAIL_ARCHIVE.get.bind(ctx.MAIL_ARCHIVE);
    vi.spyOn(ctx.MAIL_ARCHIVE, "get").mockImplementationOnce(async (key) => {
      started.resolve();
      await release.promise;
      return read(key);
    });
    const work = dispatchScheduledSends(ctx, () => due);
    await started.promise;
    expect(await cancelScheduledSend(ctx, owner, queued.operation_id)).toMatchObject({
      state: "cancelled",
    });
    release.resolve();
    expect(await work).toMatchObject({ skipped: 1 });
    expect(await count(ctx, "outbound_operations")).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not cap simultaneous schedules and keeps a stable page boundary", async () => {
    const { ctx, send } = context();
    await Promise.all(
      Array.from({ length: 12 }, async (_, index) =>
        scheduleSend(ctx, owner, `pending-${index}`, at, schedule()),
      ),
    );
    const first = await listScheduledSends(ctx, owner, { limit: 7 });
    expect(first.scheduled_sends).toHaveLength(7);
    await scheduleSend(ctx, owner, "later", at, schedule());
    const second = await listScheduledSends(ctx, owner, {
      limit: 7,
      cursor: first.next_page_token!,
    });
    expect(second.scheduled_sends).toHaveLength(5);
    expect(second.next_page_token).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("crosses a due page with one deferred read and two failed submissions", async () => {
    const subjects: string[] = [];
    const { ctx, send } = context(
      vi.fn(async (message: EmailMessageBuilder) => {
        subjects.push(message.subject);
        if (subjects.length === 1)
          throw Object.assign(new Error("synthetic rejection"), { code: "E_VALIDATION_ERROR" });
        // A failed preflight and 19 attempts fill the first page.
        if (subjects.length === 20) throw new Error("synthetic uncertain result");
        return { messageId: `<synthetic-${subjects.length}@provider.invalid>` };
      }),
    );
    const approved = await Promise.all(
      Array.from({ length: 23 }, async (_, index) => {
        const subject = `page-${index}`;
        const request = schedule({ ...mail, subject });
        const item = await scheduleSend(ctx, owner, subject, at, request);
        return { subject, request, id: item.operation_id };
      }),
    );
    expect(send).not.toHaveBeenCalled();
    vi.spyOn(ctx.MAIL_ARCHIVE, "get").mockRejectedValueOnce(new Error("temporary read failure"));
    expect(await dispatchScheduledSends(ctx, () => due)).toMatchObject({
      submitted: 22,
      held: 0,
      deferred: 1,
      skipped: 0,
    });
    expect(send).toHaveBeenCalledTimes(22);
    expect(new Set(subjects).size).toBe(22);
    const pending = await listScheduledSends(ctx, owner);
    expect(pending.scheduled_sends).toHaveLength(1);
    const deferred = approved.find(({ id }) => id === pending.scheduled_sends[0]!.operation_id)!;
    expect(subjects).not.toContain(deferred.subject);
    expect(await count(ctx, "outbound_operations")).toBe(22);
    expect(await dispatchScheduledSends(ctx, () => due + 5 * 60_000)).toMatchObject({
      submitted: 1,
      held: 0,
      deferred: 0,
    });
    expect(subjects.at(-1)).toBe(deferred.subject);
    expect(new Set(subjects)).toEqual(new Set(approved.map(({ subject }) => subject)));
    expect(await listScheduledSends(ctx, owner)).toMatchObject({ scheduled_sends: [] });
    const retry = async (position: number) => {
      const approval = approved.find(({ subject }) => subject === subjects[position])!;
      const status = await getSendStatus(ctx, owner, approval.id);
      expect(await scheduleSend(ctx, owner, approval.subject, at, approval.request)).toEqual(
        status,
      );
      return status;
    };
    expect(await retry(0)).toMatchObject({ state: "rejected", failure_code: "provider_rejected" });
    expect(await retry(19)).toMatchObject({
      state: "unknown",
      failure_code: "submission_uncertain",
    });
    expect(await retry(22)).toMatchObject({ state: "accepted" });
    expect(await dispatchScheduledSends(ctx, () => due + 10 * 60_000)).toMatchObject({
      submitted: 0,
      held: 0,
      deferred: 0,
    });
    expect(send).toHaveBeenCalledTimes(23);
    expect(await count(ctx, "outbound_operations")).toBe(23);
  });

  it("defers a transient read without blocking a later due message or retrying a claim", async () => {
    const { ctx, send } = context();
    const first = await scheduleSend(ctx, owner, "defer", at, schedule());
    await scheduleSend(ctx, owner, "ready", new Date(due + 1).toISOString(), schedule());
    vi.spyOn(ctx.MAIL_ARCHIVE, "get").mockRejectedValueOnce(new Error("private diagnostic"));
    const run = await dispatchScheduledSends(ctx, () => due + 1);
    expect(run).toMatchObject({ submitted: 1, deferred: 1 });
    expect(JSON.stringify(run)).not.toContain("private");
    expect(await getSendStatus(ctx, owner, first.operation_id)).toMatchObject({
      state: "scheduled",
    });
    expect(await dispatchScheduledSends(ctx, () => due + 5 * 60_000)).toMatchObject({
      submitted: 1,
      deferred: 0,
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("holds on an unavailable reply projection and refuses to schedule against it again", async () => {
    const { ctx, send } = context();
    const reply = { ...mail, reply_message_id: await received("parent"), quote: false };
    const queued = await scheduleSend(ctx, owner, "reply", at, schedule(reply));
    await ctx.MAIL_CATALOG.prepare("DELETE FROM mail_reply_link_sources WHERE raw_key=?")
      .bind(reply.reply_message_id)
      .run();
    await expect(scheduleSend(ctx, owner, "missing", at, schedule(reply))).rejects.toMatchObject({
      code: "reply_context_unavailable",
    });
    await dispatchScheduledSends(ctx, () => due);
    expect(await getSendStatus(ctx, owner, queued.operation_id)).toMatchObject({
      state: "needs_review",
      failure_code: "reply_changed",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("does not send when the D1 claim itself takes the message past the deadline", async () => {
    const { ctx, send } = context();
    const queued = await scheduleSend(ctx, owner, "slow", at, schedule());
    let now = due;
    onClaim(ctx, async () => {
      now += 15 * 60_000 + 1;
    });
    expect(await dispatchScheduledSends(ctx, () => now)).toMatchObject({ held: 1, submitted: 0 });
    expect(await getSendStatus(ctx, owner, queued.operation_id)).toMatchObject({
      state: "needs_review",
      failure_code: "too_late",
      recipients: [],
    });
    await expect(getSentMail(ctx, owner, queued.operation_id)).rejects.toMatchObject({
      code: "send_not_found",
    });
    expect(await listSentMail(ctx, owner)).toMatchObject({ messages: [] });
    expect(await count(ctx, "outbound_recipients")).toBe(0);
    await dispatchScheduledSends(ctx, () => now);
    expect(send).not.toHaveBeenCalled();
  });

  it("checks for another indexed reply in the claim transaction itself", async () => {
    const { ctx, send } = context();
    const reply = { ...mail, reply_message_id: await received("parent"), quote: false };
    const queued = await scheduleSend(ctx, owner, "racing-reply", at, schedule(reply));
    onClaim(ctx, async () => {
      await received("racing", true);
    });
    await dispatchScheduledSends(ctx, () => due);
    expect(await getSendStatus(ctx, owner, queued.operation_id)).toMatchObject({
      state: "needs_review",
      failure_code: "reply_changed",
    });
    expect(await count(ctx, "outbound_operations")).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a long References chain with a missing intermediate link even when the walk itself fits", async () => {
    const { ctx, send } = context();
    const raw = await received("parent");
    const refs = Array.from({ length: 23 }, (_, index) => `<part-${index}@example.invalid>`).join(
      " ",
    );
    await ctx.MAIL_CATALOG.prepare(`UPDATE mail_extractions
      SET metadata_json=json_set(metadata_json,'$.references',?),manifest_key='synthetic/long-chain'
      WHERE raw_key=?`)
      .bind(refs, raw)
      .run();
    expect(await buildMailReplyLinks(ctx, raw)).toMatchObject({ links: 21 });
    const reply = { ...mail, reply_message_id: raw, quote: false };
    await expect(scheduleSend(ctx, owner, "too-many", at, schedule(reply))).rejects.toMatchObject({
      code: "reply_context_unavailable",
    });
    expect(await count(ctx, "outbound_schedules")).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not resubmit an unknown result and cancellation loses after the claim", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { ctx, send } = context(
      vi.fn(async () => {
        started.resolve();
        await release.promise;
        throw new Error("private provider failure");
      }),
    );
    const scheduled = await scheduleSend(ctx, owner, "uncertain", at, schedule());
    const work = dispatchScheduledSends(ctx, () => due);
    await started.promise;
    await expect(cancelScheduledSend(ctx, owner, scheduled.operation_id)).rejects.toMatchObject({
      code: "too_late_to_cancel",
    });
    expect(await getSendStatus(ctx, owner, scheduled.operation_id)).toMatchObject({
      state: "unknown",
    });
    release.resolve();
    await work;
    await dispatchScheduledSends(ctx, () => due);
    expect(await scheduleSend(ctx, owner, "uncertain", at, schedule())).toMatchObject({
      state: "unknown",
    });
    expect(send).toHaveBeenCalledOnce();
  });

  describe("a send that can be taken back (ADR 0030)", () => {
    /** The pass once the seconds of every send so far are over. */
    const now = (ctx: ReturnType<typeof context>["ctx"]) =>
      dispatchScheduledSends(ctx, () => Date.now() + SCHEDULE_LIMITS.undoSeconds * 1000);

    it("goes once its seconds have passed, whatever arrived in the conversation", async () => {
      const { ctx, send } = context();
      const parent = await received("undo-parent");
      const draft = await createDraft(ctx, owner, {
        ...mail,
        reply_message_id: parent,
        quote: false,
      });
      const revision = { id: draft.draft_id, revision: 1 };
      const waiting = await sendWithUndo(ctx, owner, "undo", revision);
      expect(waiting).toMatchObject({ state: "scheduled", draft_id: draft.draft_id });
      // The same key asks for the same send, also later: its time is not part of it.
      expect(await sendWithUndo(ctx, owner, "undo", revision)).toEqual(waiting);
      await expect(scheduleSend(ctx, owner, "undo", at, { draft: revision })).rejects.toMatchObject(
        { code: "idempotency_conflict" },
      );
      await received("undo-answer", true);
      const goes = "send_at" in waiting ? Date.parse(waiting.send_at) : 0;
      expect(await nextScheduledSend(ctx)).toBe(goes);
      expect(await dispatchScheduledSends(ctx, () => goes - 1)).toMatchObject({ submitted: 0 });
      expect(await dispatchScheduledSends(ctx, () => goes)).toMatchObject({ submitted: 1 });
      expect(send).toHaveBeenCalledOnce();
      expect(await getSendStatus(ctx, owner, waiting.operation_id)).toMatchObject({
        state: "accepted",
      });
      expect(await nextScheduledSend(ctx)).toBeNull();
      expect(await now(ctx)).toMatchObject({ submitted: 0 });
      expect(send).toHaveBeenCalledOnce();
    });

    it("is not sent once it is taken back, and the same draft can be sent again", async () => {
      const { ctx, send } = context();
      const draft = await createDraft(ctx, owner, mail);
      const revision = { id: draft.draft_id, revision: 1 };
      const { operation_id } = await sendWithUndo(ctx, owner, "first", revision);
      await cancelScheduledSend(ctx, owner, operation_id);
      expect(await now(ctx)).toMatchObject({ submitted: 0 });
      expect(send).not.toHaveBeenCalled();
      const again = await sendWithUndo(ctx, owner, "second", revision);
      expect(await now(ctx)).toMatchObject({ submitted: 1 });
      expect(send).toHaveBeenCalledOnce();
      await expect(cancelScheduledSend(ctx, owner, again.operation_id)).rejects.toMatchObject({
        code: "too_late_to_cancel",
      });
    });

    it("starts the seconds once the send is ready", async () => {
      const { ctx } = context();
      const draft = await createDraft(ctx, owner, mail);
      const put = env.MAIL_ARCHIVE.put.bind(env.MAIL_ARCHIVE);
      let stored = 0;
      const slow = {
        ...ctx,
        MAIL_ARCHIVE: {
          put: async (...values: Parameters<typeof put>) => {
            await scheduler.wait(60);
            stored = Date.now();
            return put(...values);
          },
        } as unknown as R2Bucket,
      };
      const waiting = await sendWithUndo(slow, owner, "undo", { id: draft.draft_id, revision: 1 });
      expect("send_at" in waiting && Date.parse(waiting.send_at)).toBeGreaterThanOrEqual(
        stored + SCHEDULE_LIMITS.undoSeconds * 1000,
      );
    });

    it("is tried again after seconds when a storage error met it, later each time", async () => {
      const { ctx, send } = context();
      const draft = await createDraft(ctx, owner, mail);
      const waiting = await sendWithUndo(ctx, owner, "undo", { id: draft.draft_id, revision: 1 });
      const goes = "send_at" in waiting ? Date.parse(waiting.send_at) : 0;
      const broken = {
        ...ctx,
        MAIL_ARCHIVE: {
          get: async () => {
            throw new Error("synthetic private content");
          },
        } as unknown as R2Bucket,
      };
      let next = goes;
      const pauses: number[] = [];
      while (next < goes + 4 * 60_000) {
        const time = next;
        // oxlint-disable-next-line no-await-in-loop -- Each try follows the pause of the one before.
        expect(await dispatchScheduledSends(broken, () => time)).toMatchObject({ deferred: 1 });
        // oxlint-disable-next-line no-await-in-loop -- See above.
        next = (await nextScheduledSend(ctx))!;
        pauses.push((next - time) / 1000);
      }
      expect(pauses).toEqual([5, 5, 10, 20, 40, 60, 60, 60]);
      expect(await dispatchScheduledSends(ctx, () => next)).toMatchObject({ submitted: 1 });
      expect(send).toHaveBeenCalledOnce();
    });

    it("goes once when the alarm and the scheduled handler meet", async () => {
      const { ctx, send } = context();
      const draft = await createDraft(ctx, owner, mail);
      const { operation_id } = await sendWithUndo(ctx, owner, "undo", {
        id: draft.draft_id,
        revision: 1,
      });
      await Promise.all([now(ctx), now(ctx)]);
      expect(send).toHaveBeenCalledOnce();
      expect(await getSendStatus(ctx, owner, operation_id)).toMatchObject({ state: "accepted" });
    });

    it("is held, not dropped, when its draft is edited meanwhile", async () => {
      const { ctx, send } = context();
      const draft = await createDraft(ctx, owner, mail);
      const { operation_id } = await sendWithUndo(ctx, owner, "undo", {
        id: draft.draft_id,
        revision: 1,
      });
      await updateDraft(ctx, owner, draft.draft_id, 1, { ...mail, subject: "Another subject" });
      expect(await now(ctx)).toMatchObject({ submitted: 0, held: 0 });
      expect(send).not.toHaveBeenCalled();
      expect(await getSendStatus(ctx, owner, operation_id)).toMatchObject({
        state: "needs_review",
        failure_code: "draft_changed",
      });
    });

    it.each(["edited", "deleted"])("queues its push when its draft is %s", async (change) => {
      const MAIL_TASKS = { send: vi.fn(async () => ({}) as QueueSendResponse) };
      const ctx = { ...context().ctx, MAIL_TASKS };
      const draft = await createDraft(ctx, owner, mail);
      const id = draft.draft_id;
      await updateDraft(ctx, owner, id, 1, { ...mail, subject: "Not sent yet" });
      expect(MAIL_TASKS.send).not.toHaveBeenCalled();
      await sendWithUndo(ctx, owner, "undo", { id, revision: 2 });
      await (change === "edited"
        ? updateDraft(ctx, owner, id, 2, mail)
        : deleteDraft(ctx, owner, id));
      expect(MAIL_TASKS.send).toHaveBeenCalledExactlyOnceWith(
        { task: "push_failed_sends" },
        { delaySeconds: 0 },
      );
    });

    it("can be sent again once the provider has refused it, but not when it may have gone", async () => {
      const refusals = ["E_RATE_LIMIT_EXCEEDED", "E_SYNTHETIC_UNKNOWN"];
      const { ctx, send } = context(
        vi.fn(async () => {
          throw Object.assign(new Error("synthetic refusal"), { code: refusals.shift() });
        }),
      );
      const draft = await createDraft(ctx, owner, mail);
      const revision = { id: draft.draft_id, revision: 1 };
      const first = await sendWithUndo(ctx, owner, "first", revision);
      expect(await now(ctx)).toMatchObject({ submitted: 1 });
      // The key that was refused still reports its own send.
      expect(await sendWithUndo(ctx, owner, "first", revision)).toMatchObject({
        operation_id: first.operation_id,
        state: "rejected",
      });
      const second = await sendWithUndo(ctx, owner, "second", revision);
      expect(await now(ctx)).toMatchObject({ submitted: 1 });
      expect(send).toHaveBeenCalledTimes(2);
      expect(await getSendStatus(ctx, owner, second.operation_id)).toMatchObject({
        state: "unknown",
      });
      await expect(sendWithUndo(ctx, owner, "third", revision)).rejects.toMatchObject({
        code: "draft_conflict",
      });
    });

    it("leaves an approved schedule to its own time", async () => {
      const { ctx, send } = context();
      await scheduleSend(ctx, owner, "later", at, schedule());
      expect(await now(ctx)).toMatchObject({ submitted: 0 });
      expect(send).not.toHaveBeenCalled();
    });
  });

  it("saves an incomplete draft and refuses to send it", async () => {
    const { ctx, send } = context();
    const draft = await createDraft(ctx, owner, { ...mail, to: [], bcc: [], payload: {} });
    const revision = { id: draft.draft_id, revision: 1 };
    await expect(sendWithUndo(ctx, owner, "undo", revision)).rejects.toMatchObject({
      code: "invalid_recipients",
    });
    await expect(sendDraft(ctx, owner, draft.draft_id, 1, "now")).rejects.toMatchObject({
      code: "invalid_recipients",
    });
    await updateDraft(ctx, owner, draft.draft_id, 1, { ...mail, payload: { text: "" } });
    await expect(
      sendWithUndo(ctx, owner, "undo", { ...revision, revision: 2 }),
    ).rejects.toMatchObject({ code: "invalid_body" });
    await expect(
      createDraft(ctx, owner, { ...mail, from_address: "someone@else.invalid" }),
    ).rejects.toMatchObject({ code: "sender_forbidden" });
    expect(send).not.toHaveBeenCalled();
  });

  it("deletes a draft, and what still waited to be sent from it", async () => {
    const { ctx, send } = context();
    const draft = await createDraft(ctx, owner, mail);
    const revision = { id: draft.draft_id, revision: 1 };
    const waiting = await scheduleSend(ctx, owner, "later", at, { draft: revision });
    await expect(deleteDraft(ctx, readOnly, draft.draft_id)).rejects.toMatchObject({
      code: "forbidden",
    });
    await deleteDraft(ctx, owner, draft.draft_id);
    await expect(getDraft(ctx, owner, draft.draft_id)).rejects.toMatchObject({
      code: "draft_not_found",
    });
    expect(await getSendStatus(ctx, owner, waiting.operation_id)).toMatchObject({
      state: "cancelled",
      failure_code: "draft_deleted",
    });
    // One sent by hand is held: its sender believes that it went.
    const second = await createDraft(ctx, owner, mail);
    const sent = await sendWithUndo(ctx, owner, "undo", { id: second.draft_id, revision: 1 });
    await deleteDraft(ctx, owner, second.draft_id);
    expect(await getSendStatus(ctx, owner, sent.operation_id)).toMatchObject({
      state: "needs_review",
      failure_code: "draft_deleted",
    });
    await dispatchScheduledSends(ctx, () => due);
    expect(send).not.toHaveBeenCalled();
  });
});
