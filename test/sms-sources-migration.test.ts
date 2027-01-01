import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

beforeAll(async () => {
  await applyD1Migrations(
    env.MAIL_CATALOG,
    env.TEST_MIGRATIONS.filter((m) => m.name < "0078"),
  );
});

/** As the Worker before migration 0078 stores an SMS. */
const store = (uuid: string, at: string) =>
  env.MAIL_CATALOG.prepare(`INSERT INTO sms_messages(sms_id,device_id,envelope_id,message_id,sender,body,
    device_received_at,received_at,raw_key,raw_sha256) VALUES(?,'synthetic-device',?,'synthetic',
    '+81000000009','Synthetic',?,?,?,?)`)
    .bind(`sms_${uuid}`, uuid, at, at, `sms/2026-12-10/${uuid}/raw.json`, "a".repeat(64))
    .run();
const source = (uuid: string, at: string) => ({
  source_kind: "sms",
  source_namespace: "sms-v1",
  external_id: uuid,
  raw_key: `sms/2026-12-10/${uuid}/raw.json`,
  receipt_key: `sms/2026-12-10/${uuid}/receipt.json`,
  received_at: at,
  receipt_snapshot: null,
  forward_status: null,
  raw_state: "present",
  receipt_state: "valid",
  raw_size: null,
  raw_sha256: "a".repeat(64),
  observed_pass: 0,
  observed_revision: 0,
  notify_events: 0,
});
const sources = async () =>
  (
    await env.MAIL_CATALOG.prepare(
      "SELECT * FROM archive_sources WHERE source_kind='sms' ORDER BY rowid",
    ).all()
  ).results;

describe("SMS sources migration", () => {
  it("gives every SMS its source and moves its classifications", async () => {
    const db = env.MAIL_CATALOG;
    const [first, second, late] = [1, 2, 3].map(
      (n) => `00000000-0000-4000-8000-00000000000${n}`,
    ) as [string, string, string];
    // Stored out of order: the sources follow the receive time.
    await store(second, "2026-12-10T14:00:00.000Z");
    await store(first, "2026-12-10T13:43:00.000Z");
    const mail = `ingest/2026-12-10/${first}/raw.eml`;
    await db
      .prepare(`INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,
      raw_state,receipt_state,observed_pass,observed_revision) VALUES('email_routing','ingress-v1',?,?,?,'present','missing',0,0)`)
      .bind(first, mail, `${mail}.receipt`)
      .run();
    const classify = (table: string, key: string, state: string) =>
      db
        .prepare(`INSERT INTO ${table}(raw_key,policy_sha256,source_sha256,manifest_key,state,attempts,
        lease_token,lease_until,next_attempt_at,result_json,failure_code,updated_at,held_since)
        VALUES(?,?,?,'sms-v1',?,2,'lease',41,42,'{"synthetic":true}','model_spam',43,44)`)
        .bind(key, "b".repeat(64), "a".repeat(64), state)
        .run();
    await classify("routing_classifications", mail, "held");
    await classify("sms_routing_classifications", `sms/2026-12-10/${first}/raw.json`, "complete");
    const answers = async (table: string, where = "true") =>
      (await db.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY raw_key`).all()).results;
    const before = [
      ...(await answers("routing_classifications")),
      ...(await answers("sms_routing_classifications")),
    ];

    await applyD1Migrations(
      db,
      env.TEST_MIGRATIONS.filter((m) => m.name.startsWith("0078_")),
    );

    expect(await sources()).toEqual([
      source(first, "2026-12-10T13:43:00.000Z"),
      source(second, "2026-12-10T14:00:00.000Z"),
    ]);
    expect(await answers("routing_classifications")).toEqual(before);
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

    // The Worker that is still running knows sms_messages alone.
    await store(late, "2026-12-10T15:00:00.000Z");
    expect((await sources())[2]).toEqual(source(late, "2026-12-10T15:00:00.000Z"));
    await classify("routing_classifications", `sms/2026-12-10/${late}/raw.json`, "pending");
  });
});
