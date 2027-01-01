import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadAttachment } from "../src/outbound/outbound-attachments.ts";
import { createDraft, getDraft, listDrafts, updateDraft } from "../src/outbound/outbound-drafts.ts";
import {
  cancelScheduledSend,
  dispatchScheduledSends,
  listScheduledSends,
  scheduleSend,
  sendWithUndo,
} from "../src/outbound/outbound-schedule.ts";
import { getSendStatus, sendDraft, sendMail } from "../src/outbound/outbound-submission.ts";
import type { MailInput } from "../src/outbound/outbound-input.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { webMail } from "../src/web/web-mail.ts";
import { webWrite, type WebWriteEnvironment } from "../src/web/web-write.ts";

// One mailbox for the owner's browser and the owner's agents (ADR 0008, #786). Synthetic.
const scopes = ["mail:read", "mail:draft", "mail:send"];
const owner: MailPrincipal = {
  id: "user:synthetic",
  scopes,
  fromAddresses: ["owner@example.invalid"],
};
const agent: MailPrincipal = {
  id: "service:synthetic-agent",
  scopes,
  fromAddresses: ["agent@example.invalid"],
};
const both: MailPrincipal = {
  ...owner,
  fromAddresses: ["owner@example.invalid", "agent@example.invalid"],
};
const mail: MailInput = {
  from_address: "agent@example.invalid",
  to: ["jane@two.example"],
  subject: "From the agent",
  payload: { text: "Synthetic body" },
};
const send = vi.fn(async (_message: EmailMessage | EmailMessageBuilder) => ({
  messageId: `<${crypto.randomUUID()}@fumi.invalid>`,
}));
const ctx = {
  ...env,
  EMAIL: { send },
  // No alarm of the Worker's own bindings goes off behind a test.
  OUTBOUND_SCHEDULER: { getByName: () => ({ arm: async () => undefined }) },
  MAIL_GRANTS: JSON.stringify({
    [both.id]: { scopes, fromAddresses: both.fromAddresses },
    [agent.id]: { scopes, fromAddresses: agent.fromAddresses },
  }),
} as unknown as WebWriteEnvironment;
const write = (principal = both) => webWrite(ctx, principal, "UTC");
const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  send.mockClear();
  await env.MAIL_CATALOG.batch(
    [
      "outbound_recipients",
      "outbound_operations",
      "outbound_schedules",
      "outbound_drafts",
      "outbound_attachments",
    ].map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
});

describe("one mailbox for every sign-in", () => {
  it("shows an agent's draft and file to the owner, who changes and sends them", async () => {
    const file = await uploadAttachment(ctx, agent, {
      filename: "plan.txt",
      content_type: "text/plain",
      content_base64: btoa("A plan"),
    });
    const { draft_id: id } = await createDraft(ctx, agent, {
      ...mail,
      bcc: ["hidden@two.example"],
      payload: {
        ...mail.payload,
        attachments: [{ attachment_id: file.attachment_id, sha256: file.sha256 }],
      },
    });
    expect((await listDrafts(ctx, both)).drafts).toMatchObject([
      { draft_id: id, created_by: agent.id, updated_by: agent.id },
    ]);
    const list = await write().drafts();
    expect(list).toMatchObject({ status: "ready", rows: [{ id, subject: "From the agent" }] });
    const opened = await write().open({ kind: "draft", id });
    if (opened.status !== "ready") throw new Error(opened.status);
    expect(opened.authors).toEqual({ created: "agent", changed: "agent" });
    expect(opened.written).toMatchObject({
      bcc: ["hidden@two.example"],
      files: [{ name: "plan.txt", size: 6 }],
    });
    const saved = await write().save(opened.draft!, { ...opened.written, text: "The owner's" }, []);
    if (saved.status !== "saved") throw new Error(saved.status);
    expect(await getDraft(ctx, agent, id)).toMatchObject({
      created_by: agent.id,
      updated_by: both.id,
    });
    expect(await write().open({ kind: "draft", id })).toMatchObject({
      authors: { created: "agent", changed: "you" },
    });
    const sent = await sendDraft(ctx, both, id, saved.draft.revision, "owner-key");
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "The owner's", attachments: [expect.anything()] }),
    );
    // And the agent sees what became of it.
    expect(await getSendStatus(ctx, agent, sent.operation_id)).toMatchObject({ state: "accepted" });
  });

  it("takes who began a draft for its editor until somebody changes it", async () => {
    const { draft_id: id } = await createDraft(ctx, agent, mail);
    // As the Worker that runs while migration 0079 is applied leaves it.
    await env.MAIL_CATALOG.prepare(
      "UPDATE outbound_drafts SET updated_by_principal_id=NULL WHERE draft_id=?",
    )
      .bind(id)
      .run();
    expect(await getDraft(ctx, both, id)).toMatchObject({ updated_by: agent.id });
  });

  it("lists an agent's sends and scheduled sends, and lets the owner take one back", async () => {
    const sent = await sendMail(ctx, agent, mail, "sent");
    const waits = await scheduleSend(ctx, agent, "later", inAnHour(), {
      mail,
      resolve: async () => mail,
    });
    const web = webMail(ctx, both, "UTC");
    expect(await web.sent(null)).toMatchObject({ rows: [{ id: `sent_${sent.operation_id}` }] });
    expect(await web.readSent(`sent_${sent.operation_id}`)).toMatchObject({ status: "ready" });
    expect(await write().waiting()).toMatchObject({ rows: [{ id: `sent_${waits.operation_id}` }] });
    expect((await listScheduledSends(ctx, both)).scheduled_sends).toMatchObject([
      { operation_id: waits.operation_id },
    ]);
    expect(await cancelScheduledSend(ctx, both, waits.operation_id)).toMatchObject({
      state: "cancelled",
    });
  });

  it("sends one revision of a draft once, whoever asks and by which way", async () => {
    const { draft_id: id } = await createDraft(ctx, agent, mail);
    const attempts = await Promise.allSettled([
      sendDraft(ctx, agent, id, 1, "same-key"),
      sendDraft(ctx, both, id, 1, "same-key"),
      sendDraft(ctx, both, id, 1, "another-key"),
      sendWithUndo(ctx, both, "undo-key", { id, revision: 1 }),
      scheduleSend(ctx, agent, "later-key", inAnHour(), { draft: { id, revision: 1 } }),
    ]);
    expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    for (const attempt of attempts)
      if (attempt.status === "rejected")
        expect(attempt.reason).toMatchObject({ code: "draft_conflict" });
    const reserved = await env.MAIL_CATALOG.prepare(
      "SELECT (SELECT COUNT(*) FROM outbound_operations)+(SELECT COUNT(*) FROM outbound_schedules) AS n",
    ).first<number>("n");
    expect(reserved).toBe(1);
  });

  it("sends a revision again only when the provider refused it", async () => {
    const { draft_id: id } = await createDraft(ctx, agent, mail);
    send.mockRejectedValueOnce(Object.assign(new Error("refused"), { code: "E_VALIDATION_ERROR" }));
    expect(await sendDraft(ctx, agent, id, 1, "refused")).toMatchObject({ state: "rejected" });
    send.mockRejectedValueOnce(new Error("lost"));
    const unsure = await sendDraft(ctx, both, id, 1, "unsure");
    expect(unsure).toMatchObject({ state: "unknown" });
    await expect(sendDraft(ctx, agent, id, 1, "third")).rejects.toMatchObject({
      code: "draft_conflict",
    });
    // The same key asks for the same send, and one's own key is no other sign-in's.
    expect(await sendDraft(ctx, both, id, 1, "unsure")).toEqual(unsure);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("stops a send that the agent scheduled once the owner changes its draft", async () => {
    const { draft_id: id } = await createDraft(ctx, agent, mail);
    const waits = await scheduleSend(ctx, agent, "later", inAnHour(), {
      draft: { id, revision: 1 },
    });
    await updateDraft(ctx, both, id, 1, { ...mail, subject: "Changed" });
    expect(await getSendStatus(ctx, agent, waits.operation_id)).toMatchObject({
      state: "cancelled",
      failure_code: "draft_changed",
    });
  });

  it("still holds whoever acts to their own grant", async () => {
    const { draft_id: id } = await createDraft(ctx, agent, mail);
    // The draft is there to read, but its sender is not this sign-in's to use.
    expect((await getDraft(ctx, owner, id)).input.from_address).toBe("agent@example.invalid");
    await expect(sendDraft(ctx, owner, id, 1, "key")).rejects.toMatchObject({
      code: "sender_forbidden",
    });
    await expect(updateDraft(ctx, owner, id, 1, mail)).rejects.toMatchObject({
      code: "sender_forbidden",
    });
    const drafter = { ...both, scopes: ["mail:read", "mail:draft"] };
    await expect(sendDraft(ctx, drafter, id, 1, "key")).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(getDraft(ctx, { ...both, scopes: ["mail:send"] }, id)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("shows whom another's mail went to only to those who may read mail", async () => {
    const sent = await sendMail(ctx, both, { ...mail, bcc: ["hidden@two.example"] }, "key");
    const sender = { ...agent, scopes: ["mail:send"] };
    expect(await getSendStatus(ctx, sender, sent.operation_id)).toMatchObject({
      state: "accepted",
      recipients: [],
      recipients_omitted: true,
    });
    expect((await getSendStatus(ctx, agent, sent.operation_id)).recipients).toHaveLength(2);
    const own = await sendMail(ctx, sender, mail, "key");
    expect((await getSendStatus(ctx, sender, own.operation_id)).recipients).toHaveLength(1);
  });

  it("sends a scheduled draft of another under the grant of who scheduled it", async () => {
    const { draft_id: id } = await createDraft(ctx, agent, mail);
    const at = inAnHour();
    const waits = await scheduleSend(ctx, both, "later", at, {
      draft: { id, revision: 1 },
    });
    const later = () => Date.parse(at) + 1000;
    // The agent's own grant is gone by then.
    const grants = JSON.stringify({ [both.id]: { scopes, fromAddresses: both.fromAddresses } });
    await dispatchScheduledSends({ ...ctx, MAIL_GRANTS: grants }, later);
    expect(send).toHaveBeenCalledOnce();
    expect(await getSendStatus(ctx, both, waits.operation_id)).toMatchObject({ state: "accepted" });
  });

  it("starts the owner's new mail from the owner's last address, not an agent's", async () => {
    await sendMail(ctx, both, { ...mail, from_address: "owner@example.invalid" }, "own");
    await sendMail(ctx, agent, mail, "agent");
    const opened = await write().open({ kind: "new" });
    expect(opened).toMatchObject({ written: { from: "owner@example.invalid" } });
  });

  it("does not send an agent's HTML under a text that says something else", async () => {
    const { draft_id: id } = await createDraft(ctx, agent, {
      ...mail,
      payload: { text: "Agent's", html: "<p>From an <b>agent</b></p>" },
    });
    const opened = await write().open({ kind: "draft", id });
    if (opened.status !== "ready") throw new Error(opened.status);
    // The composer drops the HTML itself (web/composer.tsx). fumi does too, when it is sent along.
    const kept = await write().save(opened.draft!, { ...opened.written, subject: "New" }, []);
    if (kept.status !== "saved") throw new Error(kept.status);
    expect((await getDraft(ctx, both, id)).input.payload.html).toBe("<p>From an <b>agent</b></p>");
    const changed = await write().save(kept.draft, { ...opened.written, text: "The owner's" }, []);
    if (changed.status !== "saved") throw new Error(changed.status);
    expect((await getDraft(ctx, both, id)).input.payload).toEqual({
      text: "The owner's",
      attachments: [],
    });
  });
});
