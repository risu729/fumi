import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { expect, it } from "vitest";

const db = env.MAIL_CATALOG;
const NAME = "0086_notification_deliveries.sql";
const before = env.TEST_MIGRATIONS.filter((migration) => migration.name < NAME);
const through = env.TEST_MIGRATIONS.filter((migration) => migration.name <= NAME);

const SHA = "a".repeat(64);
const PAYLOAD = JSON.stringify({
  classification: {
    outcome: "review",
    category: "security",
    urgent: true,
    evidenceCode: "static_rule",
  },
});
const rawKey = (name: string) => `ingest/2027-01-02/${name}/raw.eml`;
/** A notification as the Worker of before keeps it. */
const row = (name: string, state: string, attempts: number, failure: string | null = null) =>
  db
    .prepare(`INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,
      source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,
      request_sha256,grant_fields_json,rule_id,state,attempts,failure_code,next_attempt_at,lease_until,
      created_at,updated_at)
      VALUES(?,?,'action',7,1,?,1,'synthetic','synthetic','{}',?,?,'[]','synthetic-rule',?,?,?,50,60,1,2)`)
    .bind(name, rawKey(name), SHA, PAYLOAD, "d".repeat(64), state, attempts, failure);
const deliveries = async () =>
  (
    await db
      .prepare(`SELECT operation_id,state,failure_code,attempts,next_attempt_at,
        payload_json IS NOT NULL AS body FROM plugin_deliveries ORDER BY operation_id`)
      .raw()
  ).map((values) => values.join(" "));

it("carries over each notification that left fumi, now and while the old Worker runs", async () => {
  await applyD1Migrations(db, before);
  await db.batch([
    row("a-never-sent", "ready", 0),
    row("b-retry", "retry", 2, "webhook_not_accepted"),
    row("c-sending", "sending", 1),
    row("d-accepted", "accepted", 1, "http_acceptance_only"),
    row("e-withdrawn", "revoked", 1, "received_before_cutoff"),
    row("f-given-up", "dead", 5, "retry_exhausted"),
    row("g-refused", "rejected", 1, "adapter_rejected"),
    row("h-uncertain", "uncertain", 1, "outcome_uncertain"),
    db
      .prepare(`INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,
        received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
        VALUES('email_routing','ingress-v1','b-retry',?,'receipt','2027-01-02T00:00:00.000Z','present',
        'valid',?,0,0)`)
      .bind(rawKey("b-retry"), SHA),
  ]);
  await db.prepare("UPDATE mail_list_items SET projection_version=9").run();
  const item = () => db.prepare("SELECT raw_key,projection_version FROM mail_list_items").raw();

  await applyD1Migrations(db, through);

  expect(await deliveries()).toEqual([
    "b-retry pending retryable_error 2 50 1",
    "c-sending pending  1 60 1",
    "d-accepted handled  1 50 0",
    "e-withdrawn not_applicable received_before_cutoff 1 50 0",
    "f-given-up dead retry_exhausted 5 50 0",
    "g-refused dead adapter_rejected 1 50 0",
    "h-uncertain dead outcome_uncertain 1 50 0",
  ]);
  const carried = await db
    .prepare("SELECT * FROM plugin_deliveries WHERE operation_id='b-retry'")
    .first<Record<string, unknown>>();
  expect(carried).toMatchObject({
    raw_key: rawKey("b-retry"),
    raw_sha256: SHA,
    plugin_id: "tayori-webhook",
    rule_set_id: 7,
    payload_json: PAYLOAD,
    request_sha256: "d".repeat(64),
  });
  expect(JSON.parse(String(carried!["result_json"]))).toEqual({
    category: "security",
    urgent: true,
    evidenceCode: "static_rule",
    ruleId: "synthetic-rule",
  });
  // The lists say of these what they said before.
  expect(await item()).toEqual([[rawKey("b-retry"), 9]]);

  // The Worker of before claims one for the first time, and ends another.
  await db.batch([
    db.prepare(
      "UPDATE routing_dispatch_outbox SET state='sending',attempts=1 WHERE operation_id='a-never-sent'",
    ),
    db.prepare("UPDATE routing_dispatch_outbox SET state='accepted' WHERE operation_id='b-retry'"),
  ]);
  expect((await deliveries()).slice(0, 2)).toEqual([
    "a-never-sent pending  1 60 1",
    "b-retry handled  2 50 0",
  ]);
  expect(await item()).toEqual([[rawKey("b-retry"), 0]]);
  // What the next Worker ended stays ended, whatever the old one still writes.
  await db
    .prepare("UPDATE routing_dispatch_outbox SET state='retry' WHERE operation_id='b-retry'")
    .run();
  expect((await deliveries())[1]).toBe("b-retry handled  2 50 0");

  // Migration 0087 leaves the offers to owners alone in the outbox.
  await db
    .prepare(
      "UPDATE routing_dispatch_outbox SET lane='owner:synthetic' WHERE operation_id='g-refused'",
    )
    .run();
  const kept = await deliveries();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  expect(await db.prepare("SELECT operation_id FROM routing_dispatch_outbox").raw()).toEqual([
    ["g-refused"],
  ]);
  expect(await deliveries()).toEqual(kept);
});
