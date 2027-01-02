import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { expect, it } from "vitest";
import {
  policyStatements,
  readPolicy,
  readRuleSet,
  ruleSetStatements,
  type StoredPolicy,
  type StoredRuleSet,
} from "../src/routing/routing-config-store.ts";

const db = env.MAIL_CATALOG;
const NAME = "0097_routing_configuration_versions.sql";
const before = env.TEST_MIGRATIONS.filter((migration) => migration.name < NAME);
const through = env.TEST_MIGRATIONS.filter((migration) => migration.name <= NAME);

/** Each rule as [priority, label], each plugin as its manifest's version. */
type Rules = Record<string, [number, string | null]>;
type Plugins = Record<string, string>;
/** Each note as [text, its reason codes]. */
type Notes = Record<string, [string, string[]]>;

/** What the Worker from before the migration stores: a full copy for every set. */
const copiedSet = (id: number, rules: Rules, plugins: Plugins) => [
  db
    .prepare(`INSERT INTO routing_rule_sets(id,created_at,created_by,operation,enabled,generation,fallback)
      VALUES(?,?,'synthetic','update',1,1,'leave')`)
    .bind(id, id),
  ...Object.entries(rules).map(([rule, [priority, label]]) =>
    db
      .prepare(`INSERT INTO routing_rules(rule_set_id,rule_id,priority,match,outcome,label,push,expires_at)
        VALUES(?,?,?,'true','notify',?,1,5)`)
      .bind(id, rule, priority, label),
  ),
  ...Object.entries(plugins).map(([plugin, version]) =>
    db
      .prepare(`INSERT INTO routing_owners(rule_set_id,plugin_id,ref,priority,enabled,manifest_json)
        VALUES(?,?,'SYNTHETIC',1,1,?)`)
      .bind(id, plugin, version),
  ),
];
const copiedPolicy = (id: number, notes: Notes) => [
  db
    .prepare(`INSERT INTO routing_policies(id,created_at,created_by,operation,enabled,provider,model,
      instructions,minimum_confidence,max_calls_per_day,allow_model_ignore)
      VALUES(?,?,'synthetic','update',1,'anthropic','claude-synthetic','Synthetic',0.5,1,0)`)
    .bind(id, id),
  ...Object.entries(notes).flatMap(([note, [text, codes]], position) => [
    db
      .prepare(`INSERT INTO routing_sender_notes(policy_id,position,note_id,match_field,match_value,text)
        VALUES(?,?,?,'from','a@example.invalid',?)`)
      .bind(id, position, note, text),
    ...codes.map((code, index) =>
      db
        .prepare(`INSERT INTO routing_sender_note_ignores(policy_id,note_id,position,reason_code)
          VALUES(?,?,?,?)`)
        .bind(id, note, index, code),
    ),
  ]),
];

/** The stored rows of a table, as [key, first, last]. */
const rows = async (table: string, key: string, unit: string) =>
  db
    .prepare(`SELECT ${key},first_${unit}_id,last_${unit}_id FROM ${table} ORDER BY 1,2`)
    .raw<[string, number, number | null]>();
const ruleRows = () => rows("routing_rule_versions", "rule_id", "rule_set");
const pluginRows = () => rows("routing_owner_versions", "plugin_id", "rule_set");
const noteRows = () => rows("routing_sender_note_versions", "note_id", "policy");

/** What a set holds, read by this Worker and, through the views, by the one before. */
async function contents(id: number) {
  const set = (await readRuleSet(db, id))!;
  const viewed = {
    rules: await db
      .prepare("SELECT rule_id,priority,label FROM routing_rules WHERE rule_set_id=? ORDER BY 1")
      .bind(id)
      .raw(),
    plugins: await db
      .prepare("SELECT plugin_id,manifest_json FROM routing_owners WHERE rule_set_id=? ORDER BY 1")
      .bind(id)
      .raw(),
  };
  const read = {
    rules: set.rules.map((rule) => [rule.id, rule.priority, rule.label ?? null]).sort(),
    plugins: set.owners.map((owner) => [owner.pluginId, owner.manifestJson]).sort(),
  };
  expect(read).toEqual(viewed);
  return read;
}
const expected = (rules: Rules, plugins: Plugins) => ({
  rules: Object.entries(rules)
    .map(([id, [priority, label]]) => [id, priority, label])
    .sort(),
  plugins: Object.entries(plugins).sort(),
});
async function notesOf(id: number): Promise<Notes> {
  const { senderNotes } = (await readPolicy(db, id))!;
  const viewed = await db
    .prepare(`SELECT n.note_id,(SELECT json_group_array(reason_code) FROM (SELECT reason_code
        FROM routing_sender_note_ignores i WHERE i.policy_id=n.policy_id AND i.note_id=n.note_id
        ORDER BY i.position)) FROM routing_sender_notes n WHERE n.policy_id=? ORDER BY n.position`)
    .bind(id)
    .raw();
  expect(senderNotes.map((note) => [note.id, JSON.stringify(note.ignore)])).toEqual(viewed);
  return Object.fromEntries(senderNotes.map((note) => [note.id, [note.text, note.ignore]]));
}

it("stores each rule, plugin and note once per content, whoever writes", async () => {
  await applyD1Migrations(db, before);
  const a: Rules = { alpha: [1, null], beta: [2, "Beta"] };
  const sets: [Rules, Plugins][] = [
    [a, {}],
    [{ ...a, gamma: [3, null] }, { plugin: "1" }],
    [{ ...a, beta: [2, "Changed"] }, { plugin: "1" }],
    // As before the change, so a row of its own.
    [a, { plugin: "2" }],
  ];
  const policies: Notes[] = [
    {},
    { one: ["One", ["x", "y"]], two: ["Two", []] },
    // Only the order of the reason codes changes.
    { one: ["One", ["y", "x"]], two: ["Two", []] },
  ];
  // IDs need not follow one another in a deployment whose rows were made by hand.
  const ids = [3, 4, 6, 7];
  for (const [index, [rules, plugins]] of sets.entries())
    // oxlint-disable-next-line no-await-in-loop -- Each set comes after the one before.
    await db.batch(copiedSet(ids[index]!, rules, plugins));
  for (const [index, notes] of policies.entries())
    // oxlint-disable-next-line no-await-in-loop -- Likewise.
    await db.batch(copiedPolicy(index + 1, notes));

  await applyD1Migrations(db, through);
  expect(await ruleRows()).toEqual([
    ["alpha", 3, null],
    ["beta", 3, 4],
    ["beta", 6, 6],
    ["beta", 7, null],
    ["gamma", 4, 4],
  ]);
  expect(await pluginRows()).toEqual([
    ["plugin", 4, 6],
    ["plugin", 7, null],
  ]);
  expect(await noteRows()).toEqual([
    ["one", 2, 2],
    ["one", 3, null],
    ["two", 2, null],
  ]);

  // The Worker from before, still running or rolled back to, stores copies: it changes one
  // rule, retires another and drops the notes.
  const copied: [Rules, Plugins] = [{ alpha: [9, null] }, { plugin: "2" }];
  await db.batch(copiedSet(8, ...copied));
  await db.batch(copiedPolicy(4, { two: ["Two", ["z"]] }));
  await db.batch(copiedPolicy(5, {}));
  expect(await pluginRows()).toEqual([
    ["plugin", 4, 6],
    ["plugin", 7, null],
  ]);
  expect((await ruleRows()).filter(([, , last]) => last === null)).toEqual([["alpha", 8, null]]);

  // This Worker writes what it changes, and keeps the rest although the triggers ended it.
  const current = (await readRuleSet(db))!;
  const rule = { ...current.rules[0]!, id: "delta" };
  const next: StoredRuleSet = { ...current, id: 9, rules: [...current.rules, rule] };
  await db.batch(ruleSetStatements(db, next, current));
  expect((await ruleRows()).filter(([, , last]) => last === null)).toEqual([
    ["alpha", 8, null],
    ["delta", 9, null],
  ]);
  expect(await readRuleSet(db)).toEqual(next);
  const policy = (await readPolicy(db))!;
  const noted: StoredPolicy = {
    ...policy,
    id: 6,
    senderNotes: (await readPolicy(db, 3))!.senderNotes,
  };
  await db.batch(policyStatements(db, noted, policy));
  const reordered = { ...noted, id: 7, senderNotes: [noted.senderNotes[0]!] };
  await db.batch(policyStatements(db, reordered, noted));
  expect((await noteRows()).filter(([, first]) => first >= 6)).toEqual([
    ["one", 6, null],
    ["two", 6, 6],
  ]);

  // Every set and policy still reads as it was stored.
  const all: [Rules, Plugins][] = [
    ...sets,
    copied,
    [{ ...copied[0], delta: [9, null] }, copied[1]],
  ];
  for (const [index, [rules, plugins]] of all.entries())
    // oxlint-disable-next-line no-await-in-loop -- One set at a time.
    expect(await contents([...ids, 8, 9][index]!)).toEqual(expected(rules, plugins));
  const notes = [
    ...policies,
    { two: ["Two", ["z"]] },
    {},
    policies[2],
    { one: policies[2]!["one"] },
  ];
  for (const [index, note] of notes.entries())
    // oxlint-disable-next-line no-await-in-loop -- One policy at a time.
    expect(await notesOf(index + 1)).toEqual(note);
  expect(await db.prepare("PRAGMA foreign_key_check").raw()).toEqual([]);
});

it("keeps the same rows without the triggers", async () => {
  await applyD1Migrations(db, through);
  await db.batch([
    db.prepare("DROP TRIGGER routing_rule_sets_end_versions"),
    db.prepare("DROP TRIGGER routing_policies_end_versions"),
  ]);
  const current = (await readRuleSet(db))!;
  const rules = current.rules.filter((rule) => rule.id !== "alpha");
  await db.batch(ruleSetStatements(db, { ...current, id: 10, rules }, current));
  expect((await ruleRows()).slice(-2)).toEqual([
    ["delta", 9, null],
    ["gamma", 4, 4],
  ]);
  expect((await readRuleSet(db, 9))!.rules).toEqual(current.rules);
  expect((await readRuleSet(db, 10))!.rules).toEqual(rules);
});
