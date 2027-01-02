import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { expect, it } from "vitest";

const db = env.MAIL_CATALOG;
const NAME = "0085_plugin_deliveries.sql";
const before = env.TEST_MIGRATIONS.filter((migration) => migration.name < NAME);
const through = env.TEST_MIGRATIONS.filter((migration) => migration.name <= NAME);

const copy = (id: string, state = "pending") =>
  db
    .prepare(`INSERT INTO mail_observer_copies(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,
      grant_fields_json,payload_json,request_sha256,state,next_attempt_at,created_at,updated_at)
      VALUES(?,?,'sha','synthetic-observer',1,'["subject"]',?,'request',?,5,1,1)`)
    .bind(id, `raw-${id}`, state === "pending" ? "{}" : null, state);
const push = (id: string, key: string | null, devices: number | null, accepted: number | null) =>
  db
    .prepare(
      "INSERT INTO mail_pushes(raw_key,reason,message_key,created_at,devices,accepted) VALUES(?,'code',?,1,?,?)",
    )
    .bind(`raw-${id}`, key, devices, accepted);
const delivery = (
  operation: string,
  plugin: string,
  extra: { grant?: string; key?: string } = {},
) =>
  db
    .prepare(`INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,
      grant_fields_json,payload_json,request_sha256,dedupe_key,state,next_attempt_at,result_json,
      created_at,updated_at) VALUES(?,?,'sha',?,1,?,?,'request',?,'pending',5,'{"reason":"rule"}',1,1)
      ON CONFLICT DO NOTHING`)
    .bind(
      operation,
      `raw-${operation}`,
      plugin,
      extra.grant ?? null,
      extra.grant ? "{}" : null,
      extra.key ?? null,
    );
const rows = async (sql: string) => (await db.prepare(sql).raw()).map((row) => row.join("|"));
const deliveries = () =>
  rows(`SELECT operation_id,plugin_id,state,COALESCE(payload_json,'-'),COALESCE(result_json,'-')
    FROM plugin_deliveries ORDER BY operation_id`);
const copies = () =>
  rows(`SELECT operation_id,state,COALESCE(payload_json,'-'),attempts FROM mail_observer_copies
    ORDER BY operation_id`);

it("moves the observers' copies and the pushes, and keeps both sides in step", async () => {
  await applyD1Migrations(db, before);
  await db.batch([
    copy("a"),
    copy("b", "handled"),
    push("c", "key-c", 1, 1),
    push("d", null, 1, 0),
    push("e", null, 0, 0),
    // Its Worker stopped, or is still sending.
    push("f", null, null, null),
  ]);
  await applyD1Migrations(db, through);
  expect(await deliveries()).toEqual([
    "a|synthetic-observer|pending|{}|-",
    "b|synthetic-observer|handled|-|-",
    'mail_pushes:raw-c|web-push|handled|-|{"reason":"code","devices":1,"accepted":1}',
    'mail_pushes:raw-d|web-push|rejected|-|{"reason":"code","devices":1,"accepted":0}',
    'mail_pushes:raw-e|web-push|not_applicable|-|{"reason":"code","devices":0,"accepted":0}',
    'mail_pushes:raw-f|web-push|pending|-|{"reason":"code","devices":null,"accepted":null}',
  ]);

  // The Worker from before the migration goes on writing the old tables.
  await db.batch([
    copy("g"),
    db.prepare(
      "UPDATE mail_observer_copies SET state='dead',failure_code='lost',payload_json=NULL,attempts=2,updated_at=9 WHERE operation_id='a'",
    ),
    db.prepare("DELETE FROM mail_observer_copies WHERE operation_id='b'"),
    push("h", "key-h", null, null),
    db.prepare("UPDATE mail_pushes SET devices=2,accepted=1 WHERE raw_key IN ('raw-f','raw-h')"),
  ]);
  expect(await deliveries()).toEqual([
    "a|synthetic-observer|dead|-|-",
    "g|synthetic-observer|pending|{}|-",
    'mail_pushes:raw-c|web-push|handled|-|{"reason":"code","devices":1,"accepted":1}',
    'mail_pushes:raw-d|web-push|rejected|-|{"reason":"code","devices":1,"accepted":0}',
    'mail_pushes:raw-e|web-push|not_applicable|-|{"reason":"code","devices":0,"accepted":0}',
    'mail_pushes:raw-f|web-push|handled|-|{"reason":"code","devices":2,"accepted":1}',
    'mail_pushes:raw-h|web-push|handled|-|{"reason":"code","devices":2,"accepted":1}',
  ]);

  // The new Worker writes the new one, and the old Worker would repeat none of it.
  await db.batch([
    delivery("i", "synthetic-observer", { grant: "[]" }),
    delivery("j", "web-push", { key: "key-j" }),
    db.prepare(
      "UPDATE plugin_deliveries SET state='handled',payload_json=NULL,attempts=1,updated_at=9 WHERE operation_id='g'",
    ),
    db.prepare("DELETE FROM plugin_deliveries WHERE operation_id='a'"),
  ]);
  expect(await copies()).toEqual(["g|handled|-|1", "i|pending|{}|0"]);
  expect(
    await rows("SELECT raw_key,reason,message_key FROM mail_pushes WHERE raw_key='raw-j'"),
  ).toEqual(["raw-j|rule|key-j"]);
  // A copy of a message that was pushed under another mail is known on both sides.
  const again = await db.batch([
    delivery("k", "web-push", { key: "key-h" }),
    db.prepare(
      "INSERT INTO mail_pushes(raw_key,reason,message_key,created_at) VALUES('raw-k','code','key-j',1) ON CONFLICT DO NOTHING",
    ),
  ]);
  expect(again.map((result) => result.meta.changes)).toEqual([0, 0]);
});
