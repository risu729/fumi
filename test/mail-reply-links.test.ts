import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildMailReplyLinks,
  REPLY_LINK_IDS,
  repairMailReplyLinks,
  replyLinkIds,
} from "../src/mail/mail-reply-links.ts";
import type { MailInput, OutboundContext } from "../src/outbound/outbound-input.ts";
import { projectSentReplyParents } from "../src/outbound/outbound-sent.ts";
import { sendMail } from "../src/outbound/outbound-submission.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { FULL_SCAN_INTERVAL } from "../src/shared/scan-schedule.ts";

// Synthetic mail and Message-IDs only.
const owner: MailPrincipal = {
  id: "synthetic-owner",
  scopes: ["mail:read", "mail:draft", "mail:send"],
  fromAddresses: ["owner@example.invalid"],
};
const message: MailInput = {
  from_address: "owner@example.invalid",
  to: ["recipient@example.invalid"],
  subject: "Synthetic subject",
  payload: { text: "Synthetic body" },
};

function context() {
  return {
    MAIL_CATALOG: env.MAIL_CATALOG,
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    EMAIL: { send: vi.fn(async () => ({ messageId: `<${crypto.randomUUID()}@example.invalid>` })) },
  } as unknown as OutboundContext;
}

async function insert(
  id: string,
  headers: { messageId?: string; inReplyTo?: string; references?: string },
  options: { kind?: string; manifest?: string } = {},
) {
  const rawKey = `ingest/2026-12-11/${id}/raw.eml`;
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES(?,?,?,?,?,'2026-12-11T03:00:00.000Z','present','missing',?,0,0)`,
  )
    .bind(
      options.kind ?? "email_routing",
      options.kind === "gmail" ? "account-a" : "ingress-v1",
      id,
      rawKey,
      `${rawKey}.receipt`,
      "a".repeat(64),
    )
    .run();
  await env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,manifest_key,updated_at)
    VALUES(?,'mime-v1',?,1,?,'complete',?,'[]',0,'synthetic/body-json',?,0)`)
    .bind(
      rawKey,
      "a".repeat(64),
      id,
      JSON.stringify({ subject: "Synthetic", ...headers }),
      options.manifest ?? `synthetic/manifest/${id}`,
    )
    .run();
  return rawKey;
}

async function links(rawKey: string) {
  return (
    await env.MAIL_CATALOG.prepare(
      "SELECT message_id FROM mail_reply_links WHERE raw_key=? ORDER BY message_id",
    )
      .bind(rawKey)
      .all<{ message_id: string }>()
  ).results.map((row) => row.message_id);
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await env.MAIL_CATALOG.exec(
    "DELETE FROM mail_reply_links; DELETE FROM mail_reply_link_sources; DELETE FROM mail_extractions; DELETE FROM archive_sources; DELETE FROM catalog_scans;",
  );
});

describe("reply link IDs", () => {
  it("keeps every In-Reply-To ID, as a Zendesk reply names two", () => {
    expect(
      replyLinkIds({
        messageId: "<reply@example.invalid>",
        inReplyTo: "<sent@owner.example.invalid> <ticket@desk.example.invalid>",
      }),
    ).toEqual(["<sent@owner.example.invalid>", "<ticket@desk.example.invalid>"]);
  });

  it("keeps the References root and the newest IDs, without the mail's own ID", () => {
    const references = Array.from({ length: 30 }, (_, n) => `<r${n}@example.invalid>`);
    const ids = replyLinkIds({
      messageId: "<r29@example.invalid>",
      inReplyTo: "<r28@example.invalid>",
      references: references.join(" "),
    });
    expect(ids).toHaveLength(REPLY_LINK_IDS);
    expect(ids.slice(0, 3)).toEqual([
      "<r28@example.invalid>",
      "<r0@example.invalid>",
      "<r27@example.invalid>",
    ]);
    expect(ids).not.toContain("<r29@example.invalid>");
    expect(ids).not.toContain("<r1@example.invalid>");
  });

  it("ignores values that are not Message-IDs", () => {
    expect(replyLinkIds({ inReplyTo: "no id here", references: 42 })).toEqual([]);
    expect(replyLinkIds({ inReplyTo: `<${"x".repeat(1000)}@example.invalid>` })).toEqual([]);
  });
});

describe("reply link fill", () => {
  it("stores one row per named ID, marks mail without any, and skips them next time", async () => {
    const reply = await insert("reply", {
      messageId: "<reply@example.invalid>",
      inReplyTo: "<a@example.invalid> <b@example.invalid>",
      references: "<root@example.invalid> <a@example.invalid>",
    });
    const plain = await insert("plain", { messageId: "<plain@example.invalid>" });
    const imported = await insert(
      "imported",
      { messageId: "<imported@example.invalid>", inReplyTo: "<plain@example.invalid>" },
      { kind: "gmail" },
    );
    expect(await repairMailReplyLinks(env, 1)).toMatchObject({ selected: 3, linked: 2, links: 4 });
    expect(await links(reply)).toEqual([
      "<a@example.invalid>",
      "<b@example.invalid>",
      "<root@example.invalid>",
    ]);
    expect(await links(plain)).toEqual([]);
    expect(await links(imported)).toEqual(["<plain@example.invalid>"]);
    expect(await repairMailReplyLinks(env, 2)).toMatchObject({ selected: 0 });
    const children = await env.MAIL_CATALOG.prepare(
      "SELECT raw_key FROM mail_reply_links WHERE message_id=?",
    )
      .bind("<a@example.invalid>")
      .all();
    expect(children.results).toEqual([{ raw_key: reply }]);
  });

  it("replaces the links of a mail extracted again", async () => {
    const reply = await insert("again", { inReplyTo: "<old@example.invalid>" });
    await repairMailReplyLinks(env, 1);
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET manifest_key='synthetic/manifest/new',metadata_json=? WHERE raw_key=?",
    )
      .bind(JSON.stringify({ inReplyTo: "<new@example.invalid>" }), reply)
      .run();
    expect(await repairMailReplyLinks(env, 2)).toMatchObject({ selected: 1 });
    expect(await links(reply)).toEqual(["<new@example.invalid>"]);
  });

  it("writes nothing for an extraction that is no longer current", async () => {
    const reply = await insert("stale", { inReplyTo: "<x@example.invalid>" });
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_state='missing' WHERE raw_key=?")
      .bind(reply)
      .run();
    expect(await repairMailReplyLinks(env, 1)).toMatchObject({ selected: 0 });
    expect(await links(reply)).toEqual([]);
  });

  it("closes its scan and reads only new sources until the next full pass", async () => {
    await insert("first", { inReplyTo: "<p@example.invalid>" });
    expect(await repairMailReplyLinks(env, 1_000, true)).toMatchObject({ selected: 1, full: true });
    const second = await insert("second", { inReplyTo: "<q@example.invalid>" });
    expect(await repairMailReplyLinks(env, 2_000, true)).toMatchObject({
      selected: 1,
      full: false,
    });
    expect(await links(second)).toEqual(["<q@example.invalid>"]);
    expect(await repairMailReplyLinks(env, 1_000 + FULL_SCAN_INTERVAL, true)).toMatchObject({
      selected: 0,
      full: true,
    });
  });
});

describe("reply link writes", () => {
  it("links a mail extracted after a cheap pass moved past its source", async () => {
    await insert("seen", {});
    await repairMailReplyLinks(env, 1_000, true);
    const late = await insert("late", { inReplyTo: "<late-parent@example.invalid>" });
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET status='blocked',failure_code='invalid_mime' WHERE raw_key=?",
    )
      .bind(late)
      .run();
    expect(await repairMailReplyLinks(env, 2_000, true)).toMatchObject({
      selected: 0,
      full: false,
    });
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET status='complete',failure_code=NULL WHERE raw_key=?",
    )
      .bind(late)
      .run();
    // The scan is closed past the source; the Workflow step links it at once.
    expect(await repairMailReplyLinks(env, 3_000, true)).toMatchObject({ selected: 0 });
    expect(await buildMailReplyLinks(env, late)).toEqual({ status: "linked", links: 1 });
    expect(await links(late)).toEqual(["<late-parent@example.invalid>"]);
    expect(await buildMailReplyLinks(env, late)).toEqual({ status: "current" });
  });

  it("splits a pass whose links exceed one write into several", async () => {
    // 20 mails naming 21 IDs of about 900 bytes: about 400 KB of links JSON.
    const ids = Array.from(
      { length: REPLY_LINK_IDS },
      (_, n) => `<${String(n).padStart(900, "x")}@x>`,
    );
    const keys = [];
    for (let n = 0; n < 20; n++)
      // oxlint-disable-next-line no-await-in-loop -- Sequential synthetic inserts.
      keys.push(await insert(`many-${n}`, { inReplyTo: ids.join(" ") }));
    const batch = vi.spyOn(env.MAIL_CATALOG, "batch");
    try {
      expect(await repairMailReplyLinks(env, 1)).toMatchObject({
        selected: 20,
        links: 20 * REPLY_LINK_IDS,
      });
      expect(batch).toHaveBeenCalledTimes(2);
    } finally {
      batch.mockRestore();
    }
    for (const key of keys)
      // oxlint-disable-next-line no-await-in-loop -- Sequential reads.
      expect(await links(key)).toHaveLength(REPLY_LINK_IDS);
  });

  it("keeps its scan open while a pass reaches its limit", async () => {
    for (const id of ["l1", "l2", "l3"])
      // oxlint-disable-next-line no-await-in-loop -- Sequential synthetic inserts.
      await insert(id, { inReplyTo: `<${id}-parent@example.invalid>` });
    expect(await repairMailReplyLinks(env, 1_000, true, 2)).toMatchObject({
      selected: 2,
      full: true,
    });
    expect(await repairMailReplyLinks(env, 2_000, true, 2)).toMatchObject({
      selected: 1,
      full: true,
    });
    expect(await repairMailReplyLinks(env, 3_000, true, 2)).toMatchObject({
      selected: 0,
      full: false,
    });
  });
});

describe("sent reply parents", () => {
  beforeEach(async () => {
    await env.MAIL_CATALOG.exec(
      "DELETE FROM outbound_recipients; DELETE FROM outbound_operations;",
    );
  });

  it("stores the parent Message-ID of a reply and '' for other sends", async () => {
    const parent = await insert("parent", {
      messageId: "<parent@example.invalid>",
      references: "<root@example.invalid>",
    });
    const ctx = context();
    const reply = await sendMail(
      ctx,
      owner,
      { ...message, reply_message_id: parent, quote: false },
      "reply",
    );
    const fresh = await sendMail(ctx, owner, message, "fresh");
    const stored = async () =>
      (
        await env.MAIL_CATALOG.prepare(
          "SELECT operation_id,reply_parent_message_id FROM outbound_operations ORDER BY operation_id",
        ).all<{ operation_id: string; reply_parent_message_id: string | null }>()
      ).results;
    const expected = [
      { operation_id: reply.operation_id, reply_parent_message_id: "<parent@example.invalid>" },
      { operation_id: fresh.operation_id, reply_parent_message_id: "" },
    ].sort((a, b) => String(a.operation_id).localeCompare(String(b.operation_id)));
    expect(await stored()).toEqual(expected);

    // Rows a Worker without the column inserted, and one whose input is gone.
    await env.MAIL_CATALOG.prepare(
      "UPDATE outbound_operations SET reply_parent_message_id=NULL",
    ).run();
    await env.MAIL_ARCHIVE.delete(`outbound/sent/${String(reply.operation_id)}/input.json`);
    expect(await projectSentReplyParents(env)).toEqual({
      projected: 2,
      replies: 0,
      unavailable: 1,
    });
    expect(await projectSentReplyParents(env)).toEqual({
      projected: 0,
      replies: 0,
      unavailable: 0,
    });
    expect((await stored()).map((row) => row.reply_parent_message_id)).toEqual(["", ""]);
  });

  it("projects the parent of a reply stored without it", async () => {
    const parent = await insert("parent2", { messageId: "<parent2@example.invalid>" });
    const reply = await sendMail(
      context(),
      owner,
      { ...message, reply_message_id: parent, quote: false },
      "reply2",
    );
    await env.MAIL_CATALOG.prepare(
      "UPDATE outbound_operations SET reply_parent_message_id=NULL",
    ).run();
    expect(await projectSentReplyParents(env)).toEqual({
      projected: 1,
      replies: 1,
      unavailable: 0,
    });
    const row = await env.MAIL_CATALOG.prepare(
      "SELECT reply_parent_message_id FROM outbound_operations WHERE operation_id=?",
    )
      .bind(reply.operation_id)
      .first();
    expect(row).toEqual({ reply_parent_message_id: "<parent2@example.invalid>" });
  });
});
