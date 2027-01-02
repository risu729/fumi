import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { repairContentSearch, searchMailContent } from "../src/search/content-search.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { insertSms } from "./synthetic-live-mail.ts";

// Migration 0093 takes over the sends that the index of sent mail held (#802). Synthetic text.

const db = env.MAIL_CATALOG;
const reader: MailPrincipal = { id: "synthetic-reader", scopes: ["mail:read"], fromAddresses: [] };
const at = Date.parse("2026-12-10T00:00:00.000Z");
const inputKey = (id: string) => `outbound/sent/${id}/input.json`;

/** A send as the Worker before the migration stored and indexed it. */
const send = (id: string, created: number, texts: string[], search: object | null) => [
  db
    .prepare(
      `INSERT INTO outbound_operations (operation_id,principal_id,idempotency_key,input_hash,from_address,input_key,receipt_key,state,created_at,updated_at,subject,attachment_count,body_search_json)
       VALUES (?,'synthetic',?,?,'owner@example.invalid',?,?,'accepted',?,?,'Synthetic',0,?)`,
    )
    .bind(
      id,
      id,
      "a".repeat(64),
      inputKey(id),
      `outbound/sent/${id}/receipt.json`,
      created,
      created,
      search && JSON.stringify(search),
    ),
  ...texts.map((text, ordinal) =>
    db
      .prepare(
        "INSERT INTO sent_search_chunks(operation_id,part,ordinal,text,sha256) VALUES(?,'body',?,?,?)",
      )
      .bind(id, ordinal, text, "b".repeat(64)),
  ),
];
const ready = (chunks: number, omitted: string[] = []) => ({
  version: "sent-text-v1",
  status: "ready",
  chunks,
  omitted,
  composed: "reply",
});

beforeAll(async () => {
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((migration) => migration.name < "0093"),
  );
  await db.batch([
    ...send("send_long", at + 1, ["migrated needle", "migrated needle, second part"], ready(2)),
    ...send("send_same", at + 2, ["migrated needle, same second"], ready(1)),
    ...send("send_html", at + 5000, [], ready(0, ["html_only_body"])),
    ...send("send_waiting", at + 6000, [], null),
    // Its HTML was not looked at.
    ...send("send_blank", at + 7000, [" \r\n"], ready(1)),
  ]);
  // In the same second, and in the index before them.
  await insertSms(db, [{ at: new Date(at + 500).toISOString(), body: "migrated needle, SMS" }]);
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
});

it("takes over the indexed sends in the order of time, beside what has their second", async () => {
  const { matches, coverage } = await searchMailContent(
    env,
    reader,
    { query: "migrated needle" },
    "https://mail.example.invalid",
  );
  expect(matches.map((match) => [match.message_id.split("_", 2)[0], match.citation.chunk])).toEqual(
    [
      ["sent", 0],
      ["sent", 1],
      ["sent", 0],
      ["sms", 0],
    ],
  );
  expect(matches[0]).toMatchObject({
    message_id: "sent_send_same",
    coverage: { version: "text-v3", chunks: 1, omitted: [], composed: "reply" },
  });
  const first = (at / 1000) * 1024;
  expect(
    (
      await db
        .prepare("SELECT id FROM mail_search_chunks ORDER BY id LIMIT 4")
        .all<{ id: number }>()
    ).results,
  ).toEqual([0, 1, 2, 3].map((offset) => ({ id: first + offset })));
  // The three without text in the old index are left to the repair.
  expect(coverage).toMatchObject({ extracted_messages: 5, indexed_messages: 2 });
});

it("leaves the rest to the repair, and counts a send while it is one that is searched", async () => {
  // Their records do not exist here, which is an answer too.
  expect(await repairContentSearch(env)).toEqual({ indexed: 3, deferred: 0 });
  expect(await repairContentSearch(env)).toEqual({ indexed: 0, deferred: 0 });
  const counts = () =>
    db
      .prepare("SELECT extracted,indexed FROM mail_search_coverage_totals WHERE id=1")
      .first<{ extracted: number; indexed: number }>();
  expect(await counts()).toEqual({ extracted: 5, indexed: 5 });
  await db
    .prepare("UPDATE outbound_operations SET state='rejected' WHERE operation_id='send_same'")
    .run();
  expect(await counts()).toEqual({ extracted: 4, indexed: 4 });
  await db.prepare("DELETE FROM outbound_operations WHERE operation_id='send_html'").run();
  expect(await counts()).toEqual({ extracted: 3, indexed: 3 });
});
