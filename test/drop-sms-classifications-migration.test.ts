import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { expect, it } from "vitest";

it("keeps the best answer of each SMS when the copied classifier table goes", async () => {
  const db = env.MAIL_CATALOG;
  const upTo = (name: string) => env.TEST_MIGRATIONS.filter((m) => m.name < name);
  await applyD1Migrations(db, upTo("0080"));
  // [in the old table, in the new one, which one stays]: each row as [updated_at, state].
  type Row = [number, "complete" | "pending" | "held"] | null;
  const cases: Record<string, [Row, Row, "old" | "new"]> = {
    "only-old": [[10, "complete"], null, "old"],
    "only-new": [null, [10, "complete"], "new"],
    copied: [[10, "complete"], [10, "complete"], "new"],
    "newer-old": [[20, "complete"], [10, "complete"], "old"],
    "newer-new": [[10, "pending"], [20, "held"], "new"],
    "finished-old": [[10, "complete"], [20, "held"], "old"],
    "finished-new": [[20, "pending"], [10, "complete"], "new"],
  };
  const key = (name: string) => `sms/2026-12-10/${name}/raw.json`;
  for (const name of Object.keys(cases))
    // oxlint-disable-next-line no-await-in-loop -- The trigger of 0078 gives each its source.
    await db
      .prepare(`INSERT INTO sms_messages(sms_id,device_id,envelope_id,message_id,sender,body,device_received_at,
        received_at,raw_key,raw_sha256) VALUES(?,'synthetic',?,'synthetic','+81000000009','Synthetic','','',?,?)`)
      .bind(`sms_${name}`, name, key(name), "a".repeat(64))
      .run();
  const answer = (table: string, name: string, updatedAt: number, state: string) =>
    db
      .prepare(`INSERT INTO ${table}(raw_key,policy_sha256,source_sha256,manifest_key,state,attempts,lease_token,
        lease_until,next_attempt_at,result_json,failure_code,updated_at,held_since)
        VALUES(?,?,?,'sms-v1',?,1,?,2,3,?,NULL,?,4)`)
      .bind(
        key(name),
        "b".repeat(64),
        "a".repeat(64),
        state,
        table,
        JSON.stringify({ table }),
        updatedAt,
      )
      .run();
  const tables = { old: "sms_routing_classifications", new: "routing_classifications" };
  const rows = async (table: string) =>
    (await db.prepare(`SELECT * FROM ${table} ORDER BY raw_key`).all<{ raw_key: string }>())
      .results;
  for (const [name, [old, current]] of Object.entries(cases)) {
    // oxlint-disable-next-line no-await-in-loop -- Synthetic rows.
    if (old) await answer(tables.old, name, ...old);
    // oxlint-disable-next-line no-await-in-loop -- Synthetic rows.
    if (current) await answer(tables.new, name, ...current);
  }
  const before = { old: await rows(tables.old), new: await rows(tables.new) };
  const kept = Object.entries(cases)
    .toSorted(([a], [b]) => (key(a) < key(b) ? -1 : 1))
    .map(([name, [, , from]]) => before[from].find((row) => row.raw_key === key(name)));

  await applyD1Migrations(db, env.TEST_MIGRATIONS);

  expect(kept).not.toContain(undefined);
  expect(await rows(tables.new)).toEqual(kept);
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  expect(
    (
      await db
        .prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'sms_%'")
        .all()
    ).results,
  ).toEqual([]);
});
