import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { expect, it } from "vitest";

const db = env.MAIL_CATALOG;
const NAME = "0084_routing_outcome_names.sql";
const before = env.TEST_MIGRATIONS.filter((migration) => migration.name < NAME);
const through = env.TEST_MIGRATIONS.filter((migration) => migration.name <= NAME);

const ruleSet = (id: number, fallback: string, outcomes: (string | null)[]) => [
  db
    .prepare(`INSERT INTO routing_rule_sets(id,created_at,created_by,operation,enabled,generation,fallback)
      VALUES(?,1,'synthetic','import',1,1,?)`)
    .bind(id, fallback),
  ...outcomes.map((outcome, index) =>
    db
      .prepare(`INSERT INTO routing_rules(rule_set_id,rule_id,priority,match,outcome,push)
        VALUES(?,?,?,'true',?,1)`)
      .bind(id, `synthetic-${index}`, index, outcome),
  ),
];
const jobTrigger = () =>
  db
    .prepare("SELECT sql FROM sqlite_master WHERE name='mail_list_item_job_update'")
    .first<string>("sql");

it("rewrites the outcome names from before ADR 0017 and nothing else", async () => {
  await applyD1Migrations(db, before);
  const column = async (sql: string) => (await db.prepare(sql).raw()).flat();
  // The newest rule set is in force, so its rows are never rewritten: nothing applies
  // while it holds an old name.
  await db.batch(ruleSet(1, "review", ["review", "notify", "leave"]));
  await expect(applyD1Migrations(db, through)).rejects.toThrow("CHECK constraint failed");
  expect(await column("SELECT outcome FROM routing_rules ORDER BY priority")).toEqual([
    "review",
    "notify",
    "leave",
  ]);

  const trigger = await jobTrigger();
  // Each answer as [outcome, evidence code, outcome after].
  const answers = [
    ["review", "model_action_required", "notify"],
    ["hold", "model_invalid_or_unavailable", "unknown"],
    ["ignore", "policy_exclusion", "leave"],
    ["ignore", "model_note_newsletter", "ignore"],
    ["ignore", "model_spam", "ignore"],
    ["notify", "model_action_required", "notify"],
    ["leave", "model_uncertain", "leave"],
    ["unknown", "invalid_policy", "unknown"],
  ] as const;
  // Each job as [state, failure code, outcome, outcome after].
  const jobs = [
    ["ignored", "static_rule", null, "ignore"],
    ["ignored", "received_before_cutoff", null, "leave"],
    ["ignored", null, null, "leave"],
    ["held", "notification_not_configured", null, "unknown"],
    ["complete", null, null, null],
    ["waiting", "owner_pending", null, null],
    ["dead", "notification_pending", null, null],
    ["ignored", "static_rule", "leave", "leave"],
    ["held", "prior_routing_outcome", "notify", "notify"],
  ] as const;
  const key = (kind: string, index: number) => `ingest/2026-12-10/${kind}-${index}/raw.eml`;
  const source = (rawKey: string) =>
    db
      .prepare(`INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,
        raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
        VALUES('email_routing','ingress-v1',?,?,?,'2026-12-10T00:00:00.000Z','present','missing',?,0,0)`)
      .bind(rawKey, rawKey, `${rawKey}.receipt`, "a".repeat(64));
  await db.batch([
    ...ruleSet(2, "unresolved", ["notify", "ignore", null]),
    ...answers.flatMap(([outcome, evidenceCode], index) => [
      source(key("answer", index)),
      db
        .prepare(`INSERT INTO routing_classifications(raw_key,policy_sha256,source_sha256,manifest_key,state,
          result_json,updated_at) VALUES(?,?,?,'synthetic','complete',?,7)`)
        .bind(
          key("answer", index),
          "b".repeat(64),
          "a".repeat(64),
          JSON.stringify({ outcome, category: null, urgent: false, evidenceCode }),
        ),
    ]),
    ...jobs.flatMap(([state, code, outcome], index) => [
      source(key("job", index)),
      db
        .prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,
          failure_code,outcome,updated_at) VALUES(?,?,1,1,?,?,?,7)`)
        .bind(key("job", index), "a".repeat(64), state, code, outcome),
    ]),
  ]);
  const listItems = () => db.prepare("SELECT * FROM mail_list_items ORDER BY raw_key").all();
  const items = await listItems();

  await applyD1Migrations(db, through);

  expect(await column("SELECT outcome FROM routing_rules ORDER BY rule_set_id,priority")).toEqual([
    "notify",
    "notify",
    "leave",
    "notify",
    "ignore",
    null,
  ]);
  expect(await column("SELECT fallback FROM routing_rule_sets ORDER BY id")).toEqual([
    "notify",
    "unresolved",
  ]);
  expect(
    (await column("SELECT result_json FROM routing_classifications ORDER BY raw_key")).map(
      (json) => JSON.parse(String(json)) as unknown,
    ),
  ).toEqual(
    answers.map(([, evidenceCode, outcome]) => ({
      outcome,
      category: null,
      urgent: false,
      evidenceCode,
    })),
  );
  expect(await column("SELECT outcome FROM routing_dispatch_jobs ORDER BY raw_key")).toEqual(
    jobs.map(([, , , outcome]) => outcome),
  );
  // The inbox list shows the same outcomes, so nothing was marked, and its trigger is back.
  expect((await listItems()).results).toEqual(items.results);
  expect(await jobTrigger()).toBe(trigger);
});
