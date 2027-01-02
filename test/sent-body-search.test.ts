import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { indexMailContent, searchMailContent } from "../src/search/content-search.ts";
import { MailReadError } from "../src/shared/mail-read-error.ts";
import { handleMailResource } from "../src/mcp/mail-resource.ts";
import { dispatchMailTool } from "../src/mcp/mcp.ts";
import type { MailInput, OutboundContext } from "../src/outbound/outbound-input.ts";
import { sendMail } from "../src/outbound/outbound-submission.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { repairSentBodies } from "../src/search/sent-body-search.ts";

const base = "https://mail.example.invalid";
const owner: MailPrincipal = {
  id: "synthetic-owner",
  scopes: ["mail:read", "mail:draft", "mail:send"],
  fromAddresses: ["owner@example.invalid", "alias@example.invalid"],
};
const other: MailPrincipal = {
  id: "synthetic-other",
  scopes: ["mail:read", "mail:draft", "mail:send"],
  fromAddresses: ["other@example.invalid"],
};
const message: MailInput = {
  from_address: "owner@example.invalid",
  to: ["recipient@example.invalid"],
  subject: "Synthetic sent subject",
  payload: { text: "Synthetic body" },
};

function context(
  send = vi.fn(async (_message: EmailMessage | EmailMessageBuilder) => ({
    messageId: crypto.randomUUID(),
  })),
) {
  return {
    MAIL_CATALOG: env.MAIL_CATALOG,
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    EMAIL: { send },
  } as OutboundContext;
}

const hex = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");

/** The key of a send's input.json, which its entry in the index has too. */
const inputKey = (id: string) => `outbound/sent/${id.replace(/^sent_/, "")}/input.json`;

/**
 * Sends through fumi's outbound path, then fixes the operation time. The send path
 * indexes the body at once (ADR 0022); this undoes that, so the scheduled repair below
 * finds the operation as it would after a failed index at send time.
 */
async function sent(
  principal: MailPrincipal,
  key: string,
  at: string,
  input: Partial<MailInput> = {},
  ctx = context(),
) {
  const status = await sendMail(
    ctx,
    principal,
    { ...message, from_address: principal.fromAddresses[0], ...input },
    key,
  );
  const operation = String(status.operation_id);
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(
      "UPDATE outbound_operations SET created_at=? WHERE operation_id=?",
    ).bind(Date.parse(at), operation),
    ...["mail_search_chunks", "mail_search_documents"].map((table) =>
      env.MAIL_CATALOG.prepare(`DELETE FROM ${table} WHERE raw_key=?`).bind(inputKey(operation)),
    ),
  ]);
  return `sent_${operation}`;
}

/**
 * An operation written with the columns a Worker before migration 0024 writes, and its
 * input.json, for composed replies and forwards and for inputs a send never stores.
 */
async function storedOperation(
  principal: MailPrincipal,
  id: string,
  json: string,
  options: { state?: string; at?: string } = {},
) {
  const hash = await hex(new TextEncoder().encode(json));
  const key = `outbound/sent/${id}/input.json`;
  await env.MAIL_ARCHIVE.put(key, json);
  const at = Date.parse(options.at ?? "2026-11-11T00:00:00.000Z");
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO outbound_operations (operation_id,principal_id,idempotency_key,input_hash,from_address,input_key,receipt_key,state,created_at,updated_at,subject,attachment_count)
     VALUES (?,?,?,?,?,?,?,?,?,?,'Synthetic',0)`,
  )
    .bind(
      id,
      principal.id,
      id,
      hash,
      principal.fromAddresses[0],
      key,
      `outbound/sent/${id}/receipt.json`,
      options.state ?? "accepted",
      at,
      at,
    )
    .run();
  return `sent_${id}`;
}
function envelope(
  payload: { text?: string; html?: string },
  composed: { reply?: string; forward?: string } = {},
) {
  return JSON.stringify({
    version: "outbound-v1",
    input: {
      to: ["recipient@example.invalid"],
      cc: [],
      bcc: [],
      from_address: "owner@example.invalid",
      subject: "Synthetic",
      payload: { ...payload, attachments: [] },
      ...(composed.reply ? { reply_message_id: composed.reply } : {}),
      headers: {},
    },
    draft: null,
    forward_message_id: composed.forward ?? null,
  });
}

/** An indexed archive message: live ingress, or imported Gmail with labels. */
async function archived(
  id: string,
  text: string,
  labels?: string[],
  at = "2026-11-11T00:00:00.000Z",
) {
  const bytes = new TextEncoder().encode(text);
  const sha256 = await hex(bytes);
  const bodyKey = `synthetic/search/${sha256}`;
  await env.MAIL_ARCHIVE.put(bodyKey, bytes, { sha256 });
  const gmail = labels !== undefined;
  const rawKey = `ingest/2026-11-11/${id}/raw.eml`;
  const manifestKey = `synthetic/manifest/${id}`;
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES(?,?,?,?,?,?,'present','missing',?,0,0)`,
  )
    .bind(
      gmail ? "gmail" : "email_routing",
      gmail ? "account-a" : "ingress-v1",
      id,
      rawKey,
      `${rawKey}.receipt`,
      at,
      "a".repeat(64),
    )
    .run();
  if (gmail)
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO gmail_messages (raw_key,account_namespace,message_id,thread_id,internal_date,label_ids_json,imported_at) VALUES (?,'account-a',?,?,'0',?,'2026-11-11T00:00:00.000Z')",
    )
      .bind(rawKey, id, `thread-${id}`, JSON.stringify(labels))
      .run();
  await env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,body_text_key,body_html_key,manifest_key,updated_at)
    VALUES(?,'mime-v1',?,1,?,'complete',?,'[]',0,'synthetic/body-json',?,NULL,?,0)`)
    .bind(
      rawKey,
      "a".repeat(64),
      id,
      JSON.stringify({ subject: "Synthetic inbound", from: { address: "sender@example.invalid" } }),
      bodyKey,
      manifestKey,
    )
    .run();
  expect(
    await indexMailContent(env, {
      raw_key: rawKey,
      received_at: at,
      manifest_key: manifestKey,
      body_text_key: bodyKey,
      body_html_key: null,
      attachments_json: "[]",
    }),
  ).toBe(true);
  return `mail_${id}`;
}

async function search(
  principal: MailPrincipal,
  input: Parameters<typeof searchMailContent>[2],
  catalog: D1Database = env.MAIL_CATALOG,
) {
  return searchMailContent(
    { MAIL_CATALOG: catalog, MAIL_ARCHIVE: env.MAIL_ARCHIVE },
    principal,
    input,
    base,
  );
}
async function ids(principal: MailPrincipal, query: string, filters = "") {
  return (await search(principal, { query, filters, max_results: 50 })).matches.map(
    (match) => match.message_id,
  );
}
/** What the entry of a send covers; null while it has none. */
async function bodySearch(id: string) {
  const json = await env.MAIL_CATALOG.prepare(
    "SELECT coverage_json FROM mail_search_documents WHERE raw_key=? AND manifest_key='sent-v1'",
  )
    .bind(inputKey(id))
    .first<string>("coverage_json");
  return json === null ? null : (JSON.parse(json) as unknown);
}
/** How many messages are searched, and how many of them the index has. */
const counts = async () =>
  env.MAIL_CATALOG.prepare(
    "SELECT extracted,indexed FROM mail_search_coverage_totals WHERE id=1",
  ).first();
function decode(token: string) {
  return JSON.parse(atob(token)) as Record<string, unknown>;
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    [
      "outbound_provider_events",
      "outbound_recipients",
      "outbound_operations",
      "outbound_drafts",
      "outbound_attachments",
      "mail_search_chunks",
      "mail_search_documents",
      "gmail_messages",
      "gmail_takeout_labels",
      "mail_identity",
      "mail_extractions",
      "archive_sources",
    ].map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
  const objects = (await env.MAIL_ARCHIVE.list()).objects;
  if (objects.length) await env.MAIL_ARCHIVE.delete(objects.map((object) => object.key));
});

describe("sent body search scope", () => {
  it("returns sent bodies and counts whoever sent them, across pages", async () => {
    const mine = await sent(owner, "mine", "2026-11-11T00:00:00.000Z", {
      payload: { text: "The revised total is 48,200 yen." },
    });
    await repairSentBodies(env, 50);
    const theirs = await sent(other, "theirs", "2026-11-12T00:00:00.000Z", {
      payload: { text: "Their own total is also 48,200 yen." },
    });
    expect(await repairSentBodies(env, 50)).toEqual({ indexed: 1, deferred: 0 });
    const first = await search(owner, { query: "48,200", max_results: 1 });
    expect(first.matches.map((match) => match.message_id)).toEqual([theirs]);
    expect(first.coverage).toMatchObject({
      extracted_messages: 2,
      indexed_messages: 2,
      sent_operations: { searched: true, states: ["accepted", "unknown"] },
    });
    expect(decode(first.next_page_token!)).toMatchObject({ version: 3 });
    const second = await search(other, {
      query: "48,200",
      max_results: 1,
      next_page_token: first.next_page_token!,
    });
    expect(second.matches.map((match) => match.message_id)).toEqual([mine]);
  });

  it("requires mail:read, never mail:send", async () => {
    await sent(owner, "mine", "2026-11-11T00:00:00.000Z");
    await repairSentBodies(env, 50);
    const sender: MailPrincipal = { ...owner, scopes: ["mail:send", "mail:draft"] };
    await expect(search(sender, { query: "Synthetic" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      dispatchMailTool("search_mail_content", { query: "Synthetic" }, context(), sender, base),
    ).rejects.toMatchObject({ code: "forbidden" });
    // A reader that never sent through fumi finds what the mailbox sent.
    const reader: MailPrincipal = {
      id: "synthetic-reader",
      scopes: ["mail:read"],
      fromAddresses: [],
    };
    expect(await ids(reader, "Synthetic")).toHaveLength(1);
  });

  it("removes an operation's chunks when the operation is deleted", async () => {
    const mine = await sent(owner, "mine", "2026-11-11T00:00:00.000Z", {
      payload: { text: "deleted record needle" },
    });
    await repairSentBodies(env, 50);
    expect(await ids(owner, "record needle")).toEqual([mine]);
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare("DELETE FROM outbound_recipients WHERE operation_id=?").bind(
        mine.slice(5),
      ),
      env.MAIL_CATALOG.prepare("DELETE FROM outbound_operations WHERE operation_id=?").bind(
        mine.slice(5),
      ),
    ]);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT COUNT(*) AS n FROM mail_search_fts WHERE mail_search_fts MATCH '\"record needle\"'",
      ).first("n"),
    ).toBe(0);
    expect(await bodySearch(mine)).toBeNull();
    expect(await counts()).toEqual({ extracted: 0, indexed: 0 });
  });
});

describe("sent body search filters and states", () => {
  it("chooses sent bodies or the archive with in: and applies metadata operators", async () => {
    const ctx = context();
    const report = await sent(
      owner,
      "report",
      "2026-11-05T12:00:00.000Z",
      {
        to: ["Primary@Example.invalid"],
        cc: ["copied@example.invalid"],
        bcc: ["hidden@example.invalid"],
        subject: "Quarterly Report",
        payload: { text: "quarterly needle report" },
      },
      ctx,
    );
    const lunch = await sent(owner, "lunch", "2026-11-08T00:00:00.000Z", {
      from_address: "alias@example.invalid",
      to: ["friend@example.invalid"],
      subject: "Lunch",
      payload: { text: "quarterly needle lunch" },
    });
    await repairSentBodies(env, 50);
    const live = await archived("live", "quarterly needle live");
    const gmailSent = await archived("gmail-sent", "quarterly needle gmail sent", ["SENT"]);
    const gmailInbox = await archived("gmail-inbox", "quarterly needle gmail inbox", ["INBOX"]);
    const all = await ids(owner, "quarterly needle");
    // One order for all of them, the newest first: the sends are older here.
    expect(all).toEqual([gmailInbox, gmailSent, live, lunch, report]);
    expect(await ids(owner, "quarterly needle", "in:sent")).toEqual([gmailSent, lunch, report]);
    expect(await ids(owner, "quarterly needle", "in:SENT")).toHaveLength(3);
    expect(await ids(owner, "quarterly needle", "in:inbox")).toEqual([gmailInbox, live]);
    expect(await ids(owner, "quarterly needle", "in:inbox in:sent")).toEqual([]);
    expect(
      (await search(owner, { query: "quarterly needle", filters: "in:inbox" })).coverage[
        "sent_operations"
      ],
    ).toEqual({ searched: false });
    await expect(
      search(owner, { query: "quarterly needle", filters: "in:spam" }),
    ).rejects.toMatchObject({ code: "unsupported_query" });
    const sentOnly = async (filters: string) =>
      ids(owner, "quarterly needle", `in:sent ${filters}`);
    expect(await sentOnly("to:primary@example")).toEqual([report]);
    expect(await sentOnly("to:copied@")).toEqual([report]);
    // Bcc is never matched by to:.
    expect(await sentOnly("to:hidden@")).toEqual([]);
    expect(await sentOnly("from:alias@")).toEqual([lunch]);
    expect(await sentOnly("subject:quarterly")).toEqual([report]);
    // after: applies to the archived Gmail SENT copy too (received 2026-11-11).
    expect(await sentOnly("after:2026-11-06")).toEqual([gmailSent, lunch]);
    expect(await sentOnly("before:2026-11-06")).toEqual([report]);
    expect(await sentOnly("has:attachment")).toEqual([]);
    // Each operator compares its own value, in sends and in the archive alike.
    expect(
      await sentOnly("before:2026-11-06 to:copied@ subject:quarterly from:owner@ after:2026-11-05"),
    ).toEqual([report]);
    expect(await ids(owner, "quarterly needle", "subject:inbound from:sender@")).toEqual([
      gmailInbox,
      gmailSent,
      live,
    ]);
    // Bcc addresses are not in results, citations or the indexed text.
    const page = await search(owner, { query: "quarterly needle" });
    expect(JSON.stringify(page)).not.toContain("hidden@example.invalid");
    // A Takeout copy labeled Sent is archived sent mail too (owner, 2026-12-11 15:32 UTC).
    const takeoutSent = await archived("takeout-sent", "quarterly needle takeout", []);
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO gmail_takeout_labels(raw_key,account_namespace,message_id,labels,run_id,entry_offset) VALUES ('ingest/2026-11-11/takeout-sent/raw.eml','account-a','takeout-sent','Archived,Sent','run',0)",
    ).run();
    expect(await ids(owner, "quarterly needle", "in:sent")).toEqual([
      takeoutSent,
      gmailSent,
      lunch,
      report,
    ]);
    // A send by the Message-ID that the provider gave it, in brackets or not.
    await env.MAIL_CATALOG.prepare(
      "UPDATE outbound_operations SET provider_message_id='<lunch@provider.invalid>' WHERE operation_id=?",
    )
      .bind(lunch.slice(5))
      .run();
    for (const id of ["<lunch@provider.invalid>", "lunch@provider.invalid"])
      // oxlint-disable-next-line no-await-in-loop -- Sequential searches.
      expect(await ids(owner, "quarterly needle", `rfc822msgid:${id}`)).toEqual([lunch]);
    expect(await ids(owner, "quarterly needle", "in:inbox")).not.toContain(takeoutSent);
  });

  it("indexes and searches submitted sends only, and repeats the state check at query time", async () => {
    const body = { payload: { text: "state check needle" } };
    const accepted = await sent(owner, "accepted", "2026-11-01T00:00:00.000Z", body);
    const uncertain = await sent(
      owner,
      "uncertain",
      "2026-11-02T00:00:00.000Z",
      body,
      context(
        vi.fn(async () => {
          throw new Error("synthetic timeout");
        }),
      ),
    );
    const rejected = await sent(
      owner,
      "rejected",
      "2026-11-03T00:00:00.000Z",
      body,
      context(
        vi.fn(async () => {
          throw Object.assign(new Error("synthetic rejection"), { code: "E_VALIDATION_ERROR" });
        }),
      ),
    );
    const claimed = await sent(owner, "claimed", "2026-11-04T00:00:00.000Z", body);
    const prepared = await sent(owner, "prepared", "2026-11-05T00:00:00.000Z", body);
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(
        "UPDATE outbound_operations SET state='submitting' WHERE operation_id=?",
      ).bind(claimed.slice(5)),
      env.MAIL_CATALOG.prepare(
        "UPDATE outbound_operations SET state='prepared' WHERE operation_id=?",
      ).bind(prepared.slice(5)),
    ]);
    expect(await counts()).toEqual({ extracted: 3, indexed: 0 });
    expect(await repairSentBodies(env, 50)).toEqual({ indexed: 3, deferred: 0 });
    expect(await repairSentBodies(env, 50)).toEqual({ indexed: 0, deferred: 0 });
    expect(await bodySearch(rejected)).toBeNull();
    expect(await bodySearch(prepared)).toBeNull();
    expect((await ids(owner, "state check needle")).sort()).toEqual(
      [accepted, uncertain, claimed].sort(),
    );
    expect(await counts()).toEqual({ extracted: 3, indexed: 3 });
    // An indexed operation whose state leaves the searched states stops matching.
    await env.MAIL_CATALOG.prepare(
      "UPDATE outbound_operations SET state='rejected' WHERE operation_id=?",
    )
      .bind(accepted.slice(5))
      .run();
    expect((await ids(owner, "state check needle")).sort()).toEqual([uncertain, claimed].sort());
    expect(await counts()).toEqual({ extracted: 2, indexed: 2 });
  });
});

describe("sent body search pages", () => {
  it("pages through sends, mail and replies in one order of time", async () => {
    const expected: string[] = [];
    for (const day of [1, 2, 3, 4]) {
      expected.unshift(
        // oxlint-disable-next-line no-await-in-loop -- Ordered synthetic messages.
        await archived(
          `archive-${day}`,
          `paging needle archive ${day}`,
          undefined,
          `2026-11-0${day}T00:00:00.000Z`,
        ),
      );
      expected.unshift(
        // oxlint-disable-next-line no-await-in-loop -- As above.
        await storedOperation(
          owner,
          `send_${day}`,
          envelope({ text: `paging needle ${day}` }, { reply: `mail_archive-${day}` }),
          { at: `2026-11-0${day}T12:00:00.000Z` },
        ),
      );
    }
    await repairSentBodies(env, 50);
    expect(await ids(owner, "paging needle")).toEqual(expected);
    for (const size of [1, 3, 4]) {
      const seen: string[] = [];
      let token: string | undefined;
      do {
        // oxlint-disable-next-line no-await-in-loop -- Each page needs the previous token.
        const page = await search(owner, {
          query: "paging needle",
          max_results: size,
          ...(token ? { next_page_token: token } : {}),
        });
        expect(page.matches.length).toBeLessThanOrEqual(size);
        seen.push(...page.matches.map((match) => match.message_id));
        token = page.next_page_token ?? undefined;
        // A send made during the traversal is newer than the page, so it is not part of it.
        // oxlint-disable-next-line no-await-in-loop -- Sequential synthetic writes.
        await storedOperation(
          owner,
          `late_${size}_${seen.length}`,
          envelope({ text: "late paging needle" }),
          { at: "2026-11-10T00:00:00.000Z" },
        );
        // oxlint-disable-next-line no-await-in-loop -- See above.
        await repairSentBodies(env, 50);
      } while (token);
      expect(seen).toEqual(expected);
      // oxlint-disable-next-line no-await-in-loop -- Reset the late sends between traversals.
      await env.MAIL_CATALOG.prepare(
        "DELETE FROM outbound_operations WHERE operation_id LIKE 'late_%'",
      ).run();
    }
  });

  it("leaves sent bodies out for a caller that cannot show them, on every page", async () => {
    const sends: string[] = [];
    for (const day of [1, 2]) {
      // oxlint-disable-next-line no-await-in-loop -- Index each send so chunk IDs follow send order.
      const send = await sent(owner, `send-hidden-${day}`, `2026-11-0${day}T00:00:00.000Z`, {
        payload: { text: `hidden needle sent ${day}` },
      });
      sends.push(send);
      // oxlint-disable-next-line no-await-in-loop -- See above.
      await repairSentBodies(env, 50);
    }
    const archive = [
      await archived("archive-hidden-1", "hidden needle archive 1"),
      await archived("archive-hidden-2", "hidden needle archive 2"),
    ];
    expect(await ids(owner, "hidden needle")).toEqual([archive[1], archive[0], sends[1], sends[0]]);
    const options = { sent: false };
    const first = await searchMailContent(
      env,
      owner,
      { query: "hidden needle", max_results: 1 },
      base,
      options,
    );
    expect(first.matches.map((match) => match.message_id)).toEqual([archive[1]]);
    expect(first.coverage.sent_operations).toEqual({ searched: false });
    const second = await searchMailContent(
      env,
      owner,
      { query: "hidden needle", max_results: 1, next_page_token: first.next_page_token! },
      base,
      options,
    );
    expect(second.matches.map((match) => match.message_id)).toEqual([archive[0]]);
    expect(second.next_page_token).toBeNull();
  });

  it("refuses tokens of other versions, queries and filters", async () => {
    for (const token of [
      // As issued while sent mail had an index of its own.
      { before: 5, query: "legacy needle", filter: "" },
      { version: 2, phase: "sent", before: 5, query: "legacy needle", filter: "" },
      { version: 2, phase: "archive", before: 5, query: "legacy needle", filter: "" },
      { version: 3, before: 0, query: "legacy needle", filter: "" },
      { version: 3, before: 5, query: "different", filter: "" },
    ])
      // oxlint-disable-next-line no-await-in-loop -- Sequential synthetic tokens.
      await expect(
        search(owner, { query: "legacy needle", next_page_token: btoa(JSON.stringify(token)) }),
      ).rejects.toMatchObject({ code: "invalid_page_token" });
  });
});

describe("sent body indexing", () => {
  it("indexes a send's body when the send settles, before any scheduled run", async () => {
    const status = await sendMail(
      context(),
      owner,
      { ...message, payload: { text: "immediate needle" } },
      "immediate",
    );
    const id = `sent_${String(status.operation_id)}`;
    expect(await bodySearch(id)).toMatchObject({ version: "text-v3", chunks: 1 });
    expect(await ids(owner, "immediate needle")).toEqual([id]);
    // The scheduled repair finds nothing left to do.
    expect(await repairSentBodies(env, 50)).toEqual({ indexed: 0, deferred: 0 });
  });

  it("marks inputs that can never be read and retries request failures", async () => {
    const missing = await sent(owner, "missing", "2026-11-01T00:00:00.000Z");
    const changed = await sent(owner, "changed", "2026-11-02T00:00:00.000Z");
    const oversized = await sent(owner, "oversized", "2026-11-03T00:00:00.000Z");
    const malformed = await storedOperation(owner, "send_malformed", '{"input":{"payload":"x"}}', {
      at: "2026-11-04T00:00:00.000Z",
    });
    const notJson = await storedOperation(owner, "send_not_json", "not json", {
      at: "2026-11-05T00:00:00.000Z",
    });
    await env.MAIL_ARCHIVE.delete(`outbound/sent/${missing.slice(5)}/input.json`);
    await env.MAIL_ARCHIVE.put(`outbound/sent/${changed.slice(5)}/input.json`, "{}");
    await env.MAIL_ARCHIVE.put(
      `outbound/sent/${oversized.slice(5)}/input.json`,
      new Uint8Array(6 * 1024 * 1024 + 1),
    );
    expect(await repairSentBodies(env, 50)).toEqual({ indexed: 5, deferred: 0 });
    for (const id of [missing, changed, oversized, malformed, notJson])
      // oxlint-disable-next-line no-await-in-loop -- Sequential reads.
      expect(await bodySearch(id)).toEqual({
        version: "text-v3",
        chunks: 0,
        omitted: ["sent_record_unavailable"],
      });
    // They are read once, and count as done.
    expect(await counts()).toEqual({ extracted: 5, indexed: 5 });
    // An R2 request failure leaves the row for the next run.
    const retried = await sent(owner, "retried", "2026-11-06T00:00:00.000Z");
    const failing = {
      MAIL_CATALOG: env.MAIL_CATALOG,
      MAIL_ARCHIVE: {
        get: async () => {
          throw new Error("synthetic R2 failure");
        },
      } as unknown as R2Bucket,
    };
    expect(await repairSentBodies(failing, 50)).toEqual({ indexed: 0, deferred: 1 });
    expect(await bodySearch(retried)).toBeNull();
    expect(await repairSentBodies(env, 50)).toMatchObject({ indexed: 1, deferred: 0 });
  });

  it("publishes once when two runs index the same operation", async () => {
    const mine = await sent(owner, "mine", "2026-11-01T00:00:00.000Z", {
      payload: { text: "raced needle" },
    });
    let inner: Awaited<ReturnType<typeof repairSentBodies>> | undefined;
    const racing = {
      MAIL_CATALOG: env.MAIL_CATALOG,
      MAIL_ARCHIVE: {
        get: async (key: string) => {
          // Another run publishes while this one holds the input.
          inner ??= await repairSentBodies(env, 50);
          return env.MAIL_ARCHIVE.get(key);
        },
      } as unknown as R2Bucket,
    };
    expect(await repairSentBodies(racing, 50)).toMatchObject({ deferred: 0 });
    expect(inner).toMatchObject({ indexed: 1 });
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM mail_search_chunks").first("n"),
    ).toBe(1);
    expect(await ids(owner, "raced needle")).toEqual([mine]);
  });

  it("indexes the composed body with its quote, and records how it was composed", async () => {
    const reply = await storedOperation(
      owner,
      "send_reply",
      envelope(
        {
          text: "The revised total is 48,200 yen.\n\nOn Tue, Nov 17, 2026 at 11:13 PM Sato <sato@example.invalid> wrote:\n\n> Could you confirm the quoted total?",
          html: "<p>The revised total is 48,200 yen.</p>",
        },
        { reply: "mail_parent" },
      ),
    );
    const forward = await storedOperation(
      owner,
      "send_forward",
      envelope(
        { text: "FYI\n\n---------- Forwarded message ---------\nforwarded original needle" },
        { forward: "ingest/2026-11-11/parent/raw.eml" },
      ),
    );
    const htmlOnly = await storedOperation(
      owner,
      "send_html",
      envelope({ html: "<p>html only needle</p>" }),
    );
    const created = await storedOperation(
      owner,
      "send_new",
      envelope({ text: "請求書の合計は四万八千二百円です" }),
    );
    expect(await repairSentBodies(env, 50)).toMatchObject({ indexed: 4 });
    const coverage = async (id: string) => await bodySearch(id);
    expect(await coverage(reply)).toEqual({
      version: "text-v3",
      chunks: 1,
      omitted: [],
      composed: "reply",
    });
    expect(await coverage(forward)).toMatchObject({ composed: "forward", chunks: 1 });
    expect(await coverage(created)).toMatchObject({ composed: "new" });
    expect(await coverage(htmlOnly)).toEqual({
      version: "text-v3",
      chunks: 1,
      omitted: [],
      composed: "new",
    });
    expect(await ids(owner, "quoted total")).toEqual([reply]);
    expect(await ids(owner, "forwarded original")).toEqual([forward]);
    expect(await ids(owner, "html only")).toEqual([htmlOnly]);
    expect(await ids(owner, "四万八千")).toEqual([created]);
    expect(await ids(owner, "48,200")).toEqual([reply]);
  });

  it("bounds the indexed body and finds a phrase across a chunk boundary", async () => {
    const boundary = await storedOperation(
      owner,
      "send_boundary",
      envelope({ text: `${"a".repeat(3490)}boundary needle${"b".repeat(100)}` }),
    );
    const long = await storedOperation(
      owner,
      "send_long",
      envelope({ text: `${"c".repeat(100_000)}beyond the cut needle` }),
    );
    await repairSentBodies(env, 50);
    const page = await search(owner, { query: "boundary needle" });
    expect(page.matches.map((match) => [match.message_id, match.citation["chunk"]])).toEqual([
      [boundary, 1],
    ]);
    expect(await bodySearch(long)).toEqual({
      version: "text-v3",
      chunks: 31,
      omitted: ["body_truncated"],
      composed: "new",
    });
    expect(await ids(owner, "beyond the cut")).toEqual([]);
  });
});

describe("sent body citations", () => {
  it("cites the exact /text download, whose digest equals the chunk sha256", async () => {
    const mine = await sent(owner, "mine", "2026-11-01T00:00:00.000Z", {
      bcc: ["hidden@example.invalid"],
      payload: { text: "Citation needle with ünïcödé and 日本語", html: "<p>Citation</p>" },
    });
    await repairSentBodies(env, 50);
    const ctx = context();
    const result = await dispatchMailTool(
      "search_mail_content",
      { query: "citation needle", filters: "in:sent" },
      ctx,
      owner,
      base,
    );
    const [match] = result["matches"] as {
      message_id: string;
      web_url: string;
      group_id: unknown;
      excerpt: string;
      citation: Record<string, string>;
    }[];
    expect(match!.web_url).toBe(`${base}/sent/${match!.message_id}`);
    const input = await env.MAIL_CATALOG.prepare(
      "SELECT input_hash FROM outbound_operations WHERE operation_id=?",
    )
      .bind(mine.slice(5))
      .first<string>("input_hash");
    expect(match).toMatchObject({
      message_id: mine,
      group_id: null,
      excerpt: "Citation needle with ünïcödé and 日本語",
      citation: {
        part: "body",
        chunk: 0,
        representation: "original_text",
        file_uri: `${base}/api/mail/${mine}/text`,
        original_file_uri: `${base}/api/mail/${mine}/text`,
        input_sha256: input,
        record_uri: `${base}/api/mail/${mine}/body`,
      },
    });
    expect(match!.citation["original_sha256"]).toBe(match!.citation["sha256"]);
    const response = await handleMailResource(
      new Request(match!.citation["file_uri"]!),
      ctx,
      owner,
      mine,
      "text",
    );
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("Content-Disposition")).toBe("attachment");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(await hex(bytes)).toBe(match!.citation["sha256"]);
    expect(new TextDecoder().decode(bytes)).toBe("Citation needle with ünïcödé and 日本語");
    const head = await handleMailResource(
      new Request(match!.citation["file_uri"]!, { method: "HEAD" }),
      ctx,
      owner,
      mine,
      "text",
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    // A missing scope and an HTML-only send get an unavailable download.
    await expect(
      handleMailResource(
        new Request(match!.citation["file_uri"]!),
        ctx,
        { ...owner, scopes: ["mail:send"] },
        mine,
        "text",
      ),
    ).rejects.toBeInstanceOf(MailReadError);
    const html = "<p>HTML only &amp; ünïcödé</p>";
    const htmlOnly = await sent(owner, "html", "2026-11-02T00:00:00.000Z", { payload: { html } });
    await repairSentBodies(env, 50);
    const [found] = (await search(owner, { query: "only & ün" })).matches;
    expect(found).toMatchObject({
      message_id: htmlOnly,
      citation: {
        representation: "html_to_text",
        sha256: await hex(new TextEncoder().encode(html)),
        file_uri: `${base}/api/mail/${htmlOnly}/html`,
      },
    });
    // The HTML itself is a file to save, not a page.
    const file = await handleMailResource(
      new Request(`${base}/api/mail/${htmlOnly}/html`),
      ctx,
      owner,
      htmlOnly,
      "html",
    );
    expect(await file.text()).toBe(html);
    expect(file.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(file.headers.get("Content-Disposition")).toBe("attachment");
    await expect(
      handleMailResource(
        new Request(`${base}/api/mail/${htmlOnly}/text`),
        ctx,
        owner,
        htmlOnly,
        "text",
      ),
    ).rejects.toBeInstanceOf(MailReadError);
    await expect(
      handleMailResource(new Request(`${base}/api/mail/${mine}/raw`), ctx, owner, mine, "raw"),
    ).rejects.toBeInstanceOf(MailReadError);
  });
});

describe("sent body search cost", () => {
  /** Writes operations and their chunks directly, as thousands of sends would. */
  async function bulk(principal: MailPrincipal, count: number, prefix: string) {
    const statements = Array.from({ length: count }, (_, index) => [
      env.MAIL_CATALOG.prepare(
        `INSERT INTO outbound_operations (operation_id,principal_id,idempotency_key,input_hash,from_address,input_key,receipt_key,state,created_at,updated_at,subject,attachment_count)
         VALUES (?,?,?,?,?,?,?,'accepted',?,?,'Synthetic',0)`,
      ).bind(
        `${prefix}-${index}`,
        principal.id,
        `${prefix}-${index}`,
        "a".repeat(64),
        principal.fromAddresses[0],
        `outbound/sent/${prefix}-${index}/input.json`,
        `outbound/sent/${prefix}-${index}/receipt.json`,
        index,
        index,
      ),
      env.MAIL_CATALOG.prepare(
        "INSERT INTO mail_search_chunks(raw_key,part,ordinal,text,sha256) VALUES(?,'body',0,'the common needle',?)",
      ).bind(inputKey(`${prefix}-${index}`), "b".repeat(64)),
      env.MAIL_CATALOG.prepare(
        "INSERT INTO mail_search_documents(raw_key,manifest_key,status,coverage_json) VALUES(?,'sent-v1','ready','{}')",
      ).bind(inputKey(`${prefix}-${index}`)),
    ]).flat();
    for (let start = 0; start < statements.length; start += 300)
      // oxlint-disable-next-line no-await-in-loop -- Keep each synthetic batch small.
      await env.MAIL_CATALOG.batch(statements.slice(start, start + 300));
  }
  /** The statement as searchMailContent prepared and bound it, and its result. */
  async function sentStatement(input: Parameters<typeof searchMailContent>[2]) {
    const prepare = env.MAIL_CATALOG.prepare.bind(env.MAIL_CATALOG);
    let captured: { sql: string; values: unknown[] } | undefined;
    const spy = vi.spyOn(env.MAIL_CATALOG, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!sql.includes("mail_search_fts MATCH")) return statement;
      const bind = statement.bind.bind(statement);
      statement.bind = (...values: unknown[]) => {
        captured = { sql, values };
        return bind(...values);
      };
      return statement;
    });
    try {
      const result = await search(owner, input);
      return { result, ...captured! };
    } finally {
      spy.mockRestore();
    }
  }

  it("walks matches in descending rowid order without a temporary sort", async () => {
    await bulk(owner, 3, "plan");
    for (const filters of [
      "",
      "in:sent to:someone@ after:2026-01-01 subject:plan has:attachment",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- One filter at a time keeps the spy scoped.
      const { sql, values } = await sentStatement({ query: "needle", filters });
      // oxlint-disable-next-line no-await-in-loop -- Same as above.
      const plan = await env.MAIL_CATALOG.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...values)
        .all<{ detail: string }>();
      const details = plan.results.map((row) => row.detail);
      expect(details.filter((detail) => detail.includes("TEMP B-TREE"))).toEqual([]);
      const scan = /^SCAN mail_search_fts VIRTUAL TABLE INDEX (\d+):(\S*)$/.exec(details[0]!);
      expect(scan, details.join("\n")).not.toBeNull();
      expect(Number(scan![1]) & 0xc0).toBe(0xc0);
      expect(scan![2]).toContain("<");
    }
  });

  it("reads a bounded number of rows per page however many chunks match", async () => {
    await bulk(owner, 2000, "bulk");
    const first = await sentStatement({ query: "the common", filters: "in:sent" });
    expect(first.result.matches).toHaveLength(20);
    const second = await sentStatement({
      query: "the common",
      filters: "in:sent",
      next_page_token: first.result.next_page_token!,
    });
    expect(second.result.matches).toHaveLength(20);
    expect(second.result.matches[0]!.message_id).toBe("sent_bulk-1979");
    for (const { sql, values } of [first, second]) {
      // oxlint-disable-next-line no-await-in-loop -- Measure one page at a time.
      const { meta } = await env.MAIL_CATALOG.prepare(sql)
        .bind(...values)
        .all();
      // Walking rowids in order stops after the 21 rows the page needs.
      expect(meta.rows_read).toBeLessThan(500);
    }
  });
});
