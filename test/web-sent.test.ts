import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailInput, OutboundContext } from "../src/outbound/outbound-input.ts";
import { sendMail } from "../src/outbound/outbound-submission.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { indexSentBodies } from "../src/search/sent-body-search.ts";
import type { SentListResult, SentPageResult } from "../src/web/web-context.ts";
import { WEB_MAIL_LIMITS, webMail } from "../src/web/web-mail.ts";

const now = Date.parse("2026-12-11T07:00:00.000Z");
const sender: MailPrincipal = {
  id: "user:synthetic",
  scopes: ["mail:read", "mail:send"],
  fromAddresses: ["owner@example.invalid"],
};
const reader: MailPrincipal = { ...sender, scopes: ["mail:read"] };
const other: MailPrincipal = {
  id: "user:synthetic-other",
  scopes: ["mail:read", "mail:send"],
  fromAddresses: ["other@example.invalid"],
};
const message: MailInput = {
  from_address: "owner@example.invalid",
  to: ["first@example.invalid", "second@example.invalid"],
  cc: ["copy@example.invalid"],
  subject: "Synthetic sent subject",
  payload: { text: "Synthetic body of the sent mail." },
};
const mail = (principal = sender) => webMail(env, principal, "Asia/Tokyo", () => now);
const context = () =>
  ({
    MAIL_CATALOG: env.MAIL_CATALOG,
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    EMAIL: { send: vi.fn(async () => ({ messageId: crypto.randomUUID() })) },
  }) as unknown as OutboundContext;
const ready = <T extends SentListResult | SentPageResult>(result: T) => {
  if (result.status !== "ready") throw new Error(result.status);
  return result as Extract<T, { status: "ready" }>;
};

/** Sends through fumi's outbound path at a fixed time; returns the `sent_<id>`. */
async function sent(
  principal: MailPrincipal,
  key: string,
  at: string,
  input: Partial<MailInput> = {},
) {
  const status = await sendMail(
    context(),
    principal,
    { ...message, from_address: principal.fromAddresses[0]!, ...input },
    key,
  );
  const operation = String(status.operation_id);
  await env.MAIL_CATALOG.prepare("UPDATE outbound_operations SET created_at=? WHERE operation_id=?")
    .bind(Date.parse(at), operation)
    .run();
  return `sent_${operation}`;
}

/** An imported Gmail mail labelled `SENT`. */
async function importedSent(id: string, at: string) {
  const key = `gmail/${id}/raw.eml`;
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(
      `INSERT INTO archive_sources (source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES ('gmail','account-a',?,?,?,?,'present','missing',?,0,0)`,
    ).bind(id, key, `${key}.receipt`, at, "a".repeat(64)),
    env.MAIL_CATALOG.prepare(
      "INSERT INTO gmail_messages (raw_key,account_namespace,message_id,thread_id,internal_date,label_ids_json,imported_at) VALUES (?,'account-a',?,?,?,'[\"SENT\"]',?)",
    ).bind(key, id, `thread-${id}`, String(Date.parse(at)), at),
    env.MAIL_CATALOG.prepare(
      `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,body_json_key,manifest_key,updated_at) VALUES (?,'mime-v1',?,1,?,'complete',?,'[]',?,?,0)`,
    ).bind(
      key,
      "a".repeat(64),
      id,
      JSON.stringify({
        subject: "Imported sent subject",
        from: { address: "owner@example.invalid" },
        to: [{ address: "imported@example.invalid" }],
      }),
      `synthetic/body/${id}`,
      `synthetic/manifest/${id}`,
    ),
  ]);
  return `mail_${id}`;
}

const setState = (id: string, state: string) =>
  env.MAIL_CATALOG.prepare("UPDATE outbound_operations SET state=? WHERE operation_id=?")
    .bind(state, id.slice(5))
    .run();

const setRecipient = (id: string, address: string, state: string) =>
  env.MAIL_CATALOG.prepare(
    "UPDATE outbound_recipients SET state=? WHERE operation_id=? AND address=?",
  )
    .bind(state, id.slice(5), address)
    .run();

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    [
      "sent_search_chunks",
      "outbound_provider_events",
      "outbound_recipients",
      "outbound_operations",
      "outbound_drafts",
      "outbound_attachments",
      "gmail_messages",
      "gmail_takeout_labels",
      "pst_messages",
      "mail_identity",
      "mail_extractions",
      "archive_sources",
    ].map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
  const objects = (await env.MAIL_ARCHIVE.list()).objects;
  if (objects.length) await env.MAIL_ARCHIVE.delete(objects.map((object) => object.key));
});

describe("web sent list", () => {
  it("lists this principal's sends and imported sent mail, newest first", async () => {
    const older = await sent(sender, "older", "2026-12-10T22:00:00.000Z");
    const newer = await sent(sender, "newer", "2026-12-11T06:00:00.000Z", {
      to: ["solo@example.invalid"],
      cc: [],
      subject: "Newer send",
    });
    const imported = await importedSent("synthetic-sent", "2026-12-11T03:00:00.000Z");
    const theirs = await sent(other, "other", "2026-12-11T05:00:00.000Z");
    // The first body chunk is the preview, once the scheduled stage indexed it.
    await indexSentBodies(env);
    await setRecipient(older, "first@example.invalid", "delivered");
    await setRecipient(older, "second@example.invalid", "delivered");
    await setRecipient(older, "copy@example.invalid", "complained");

    expect(await mail().sent(null)).toEqual({
      status: "ready",
      now,
      timeZone: "Asia/Tokyo",
      older: null,
      rows: [
        {
          id: newer,
          sentAt: "2026-12-11T06:00:00.000Z",
          to: { address: "solo@example.invalid", others: 0 },
          subject: "Newer send",
          preview: "Synthetic body of the sent mail.",
          imported: false,
          delivery: "pending",
        },
        {
          id: imported,
          sentAt: "2026-12-11T03:00:00.000Z",
          to: { address: "imported@example.invalid", others: 0 },
          subject: "Imported sent subject",
          preview: null,
          imported: true,
          delivery: null,
        },
        {
          id: older,
          sentAt: "2026-12-10T22:00:00.000Z",
          to: { address: "first@example.invalid", others: 1 },
          subject: "Synthetic sent subject",
          preview: "Synthetic body of the sent mail.",
          imported: false,
          // A complaint comes after delivery.
          delivery: "delivered",
        },
      ],
    });
    // Delivery is the sender's to read: under mail:read alone it is left out.
    expect(ready(await mail(reader).sent(null)).rows.map((row) => row.delivery)).toEqual([
      null,
      null,
      null,
    ]);
    // Another principal sees its own sends, never this one's; imports are the archive's.
    expect(ready(await webMail(env, other, "UTC").sent(null)).rows.map((row) => row.id)).toEqual([
      theirs,
      imported,
    ]);
  });

  it("says a send failed when any recipient's delivery failed", async () => {
    const id = await sent(sender, "bounced", "2026-12-11T06:00:00.000Z");
    await setRecipient(id, "first@example.invalid", "delivered");
    await setRecipient(id, "second@example.invalid", "bounced");
    expect(ready(await mail().sent(null)).rows[0]?.delivery).toBe("failed");
  });

  it("goes by delivery events before a submission whose outcome is unknown", async () => {
    const id = await sent(sender, "unknown", "2026-12-11T06:00:00.000Z");
    await setState(id, "unknown");
    const shown = async () => ready(await mail().sent(null)).rows[0]?.delivery;
    expect(await shown()).toBe("unknown");
    await setRecipient(id, "first@example.invalid", "delivered");
    expect(await shown()).toBe("unknown");
    await setRecipient(id, "second@example.invalid", "delivered");
    await setRecipient(id, "copy@example.invalid", "delivered");
    expect(await shown()).toBe("delivered");
    await setRecipient(id, "copy@example.invalid", "bounced");
    expect(await shown()).toBe("failed");
    expect(ready(await mail().readSent(id)).mail.delivery).toBe("failed");
  });

  it("pages through sent mail without skipping or repeating it", async () => {
    const count = WEB_MAIL_LIMITS.sentRows + 5;
    const expected: string[] = [];
    for (let index = 0; index < count; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Sends are made one after another.
      const id = await sent(
        sender,
        `page-${index}`,
        new Date(now - (index + 1) * 60_000).toISOString(),
      );
      expected.push(id);
    }
    const first = ready(await mail().sent(null));
    expect(first.rows).toHaveLength(WEB_MAIL_LIMITS.sentRows);
    expect(first.older).not.toBeNull();
    const second = ready(await mail().sent(first.older));
    expect(second.older).toBeNull();
    expect([...first.rows, ...second.rows].map((row) => row.id)).toEqual(expected);
    expect(await mail().sent("not-a-position")).toEqual({ status: "page_gone" });
    expect(await mail().sent("x".repeat(WEB_MAIL_LIMITS.searchPageCharacters + 1))).toEqual({
      status: "page_gone",
    });
  });
});

describe("web sent page", () => {
  it("reads one send as it was composed, with each recipient's delivery", async () => {
    const id = await sent(sender, "page", "2026-12-11T06:00:00.000Z", {
      bcc: ["hidden@example.invalid"],
    });
    await setRecipient(id, "first@example.invalid", "delivered");
    await setRecipient(id, "copy@example.invalid", "bounced");
    expect(await mail().readSent(id)).toEqual({
      status: "ready",
      now,
      timeZone: "Asia/Tokyo",
      mail: {
        id,
        sentAt: "2026-12-11T06:00:00.000Z",
        notSent: null,
        newer: null,
        followUp: false,
        from: "owner@example.invalid",
        to: ["first@example.invalid", "second@example.invalid"],
        cc: ["copy@example.invalid"],
        bcc: ["hidden@example.invalid"],
        subject: "Synthetic sent subject",
        body: { text: "Synthetic body of the sent mail.", from: "text" },
        attachments: [],
        recipients: [
          { address: "first@example.invalid", kind: "to", state: "delivered" },
          { address: "second@example.invalid", kind: "to", state: "pending" },
          { address: "copy@example.invalid", kind: "cc", state: "bounced" },
          { address: "hidden@example.invalid", kind: "bcc", state: "pending" },
        ],
        delivery: "failed",
      },
    });
    // Under mail:read alone the message shows, its delivery does not.
    const read = ready(await mail(reader).readSent(id));
    expect([read.mail.recipients, read.mail.delivery]).toEqual([null, null]);
  });

  it("reads an HTML-only send as text", async () => {
    const id = await sent(sender, "html", "2026-12-11T06:00:00.000Z", {
      payload: { html: "<p>Synthetic <b>HTML</b> body</p>" },
    });
    expect(ready(await mail().readSent(id)).mail.body).toEqual({
      text: expect.stringContaining("Synthetic HTML body"),
      from: "html",
    });
  });

  it("finds no other principal's send and no ID that is not a send", async () => {
    const id = await sent(other, "theirs", "2026-12-11T06:00:00.000Z");
    expect(await mail().readSent(id)).toEqual({ status: "not_found" });
    expect(await mail().readSent("sent_missing")).toEqual({ status: "not_found" });
    expect(await mail().readSent("mail_synthetic")).toEqual({ status: "not_found" });
    expect(await mail().readSent("sent_../x")).toEqual({ status: "not_found" });
  });

  it("opens only sends handed to the provider, and says of one that it was refused", async () => {
    const id = await sent(sender, "states", "2026-12-11T06:00:00.000Z");
    for (const [state, status] of [
      ["prepared", "not_found"],
      ["rejected", "ready"],
      ["submitting", "ready"],
      ["unknown", "ready"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- One state after another.
      await setState(id, state);
      // oxlint-disable-next-line no-await-in-loop -- One state after another.
      const page = await mail().readSent(id);
      expect([state, page.status]).toEqual([state, status]);
      if (page.status === "ready")
        expect(page.mail.notSent).toEqual(
          state === "rejected" ? { state: "refused", why: null } : null,
        );
    }
  });

  it("says when the stored message of a send is missing or altered", async () => {
    const id = await sent(sender, "altered", "2026-12-11T06:00:00.000Z");
    const key = `outbound/sent/${id.slice(5)}/input.json`;
    await env.MAIL_ARCHIVE.put(key, "{}");
    expect(await mail().readSent(id)).toEqual({ status: "content_unavailable" });
    await env.MAIL_ARCHIVE.delete(key);
    expect(await mail().readSent(id)).toEqual({ status: "content_unavailable" });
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
    const limited: MailPrincipal = { ...sender, scopes: ["mail:send"] };
    expect(await webMail(failing, limited, "UTC").sent(null)).toEqual({ status: "not_allowed" });
    expect(await webMail(failing, limited, "UTC").readSent("sent_x")).toEqual({
      status: "not_allowed",
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await webMail(failing, sender, "UTC").sent(null)).toEqual({ status: "unavailable" });
    expect(await webMail(failing, sender, "UTC").readSent("sent_x")).toEqual({
      status: "unavailable",
    });
    expect(logged.mock.calls).toEqual([
      [JSON.stringify({ event: "web_mail_sent_failed", error: "Error" })],
      // The send record's reader turns a storage failure into its own error.
      [JSON.stringify({ event: "web_mail_read_sent_failed", error: "OutboundError" })],
    ]);
    logged.mockRestore();
  });
});
