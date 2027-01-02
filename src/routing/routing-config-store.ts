import { LEGACY_DESTINATION } from "./builtin-plugins.ts";
import type { RuleOutcome } from "./routing.ts";

/**
 * The routing configuration and the classifier policy as D1 rows (ADR 0020). Every write
 * adds a rule set or policy, and the newest is in force. A rule, a plugin adoption and a
 * sender note is stored once per content, with the first and the last set or policy it is
 * part of (migration 0097): a write touches only what it changes, and what an older set
 * holds never changes. The tables check their structure only: `compileRuleSet` and
 * `routingPolicyConfigSchema` check the values whenever they are read or written.
 */

/** The rows that are part of the rule set or policy given by its ID, which is bound twice,
 * or without one of the newest. */
const partOf = (unit: "rule_set" | "policy", id: number | undefined) =>
  id === undefined
    ? { sql: `last_${unit}_id IS NULL`, binds: [] }
    : {
        sql: `first_${unit}_id<=? AND (last_${unit}_id IS NULL OR last_${unit}_id>=?)`,
        binds: [id, id],
      };

export interface StoredRule {
  id: string;
  priority: number;
  match: string;
  /** None for a push-only rule (ADR 0017 item 15). */
  outcome?: RuleOutcome;
  category?: string;
  urgent?: boolean;
  label?: string;
  push?: boolean;
  /** An `ignore` rule that marks its mail as spam (ADR 0021, migration 0054). */
  spam?: boolean;
  /** Milliseconds: the rule decides only mail received before it (fumi#500, migration
   * 0060). */
  expiresAt?: number;
  /** Milliseconds; null when unknown (rules that existed before the import). */
  addedAt: number | null;
  changedAt: number | null;
}
export interface StoredOwner {
  pluginId: string;
  ref: string;
  priority: number;
  enabled: boolean;
  manifestJson: string;
}
export type RuleSetOperation =
  | "import"
  | "propose"
  | "update"
  | "retire"
  | "rollback"
  | "settings"
  | "manifest";
export interface StoredRuleSet {
  id: number;
  createdAt: number;
  createdBy: string;
  operation: RuleSetOperation;
  ruleId: string | null;
  rolledBackTo: number | null;
  enabled: boolean;
  generation: number;
  fallback: RuleOutcome;
  notifyReceivedAfter: string | null;
  rules: StoredRule[];
  owners: StoredOwner[];
}

interface RuleSetRow {
  id: number;
  created_at: number;
  created_by: string;
  operation: RuleSetOperation;
  rule_id: string | null;
  rolled_back_to: number | null;
  enabled: number;
  generation: number;
  fallback: RuleOutcome;
  notify_received_after: string | null;
}
interface RuleRow {
  rule_id: string;
  priority: number;
  match: string;
  /** NULL for a push-only rule (migration 0050). */
  outcome: RuleOutcome | null;
  category: string | null;
  urgent: number | null;
  label: string | null;
  push: number | null;
  spam: number | null;
  expires_at: number | null;
  added_at: number | null;
  changed_at: number | null;
}
interface OwnerRow {
  plugin_id: string;
  ref: string;
  priority: number;
  enabled: number;
  manifest_json: string;
}

/** The rule set with this id, or the newest one; null when none is stored. A storage
 * error is thrown to the caller. The three reads are one batch, so they see one state. */
export async function readRuleSet(
  database: D1Database,
  id?: number,
): Promise<StoredRuleSet | null> {
  const db = database.withSession("first-primary");
  const part = partOf("rule_set", id);
  const [sets, rules, owners] = await db.batch([
    db
      .prepare(
        `SELECT id,created_at,created_by,operation,rule_id,rolled_back_to,enabled,generation,
        fallback,notify_received_after
        FROM routing_rule_sets
        WHERE id=${id === undefined ? "(SELECT max(id) FROM routing_rule_sets)" : "?"}`,
      )
      .bind(...(id === undefined ? [] : [id])),
    db
      .prepare(`SELECT * FROM routing_rule_versions WHERE ${part.sql} ORDER BY priority,rule_id`)
      .bind(...part.binds),
    db
      .prepare(`SELECT * FROM routing_owner_versions WHERE ${part.sql} ORDER BY priority,plugin_id`)
      .bind(...part.binds),
  ]);
  const row = (sets?.results as RuleSetRow[] | undefined)?.[0];
  if (!row) return null;
  return {
    id: row.id,
    createdAt: row.created_at,
    createdBy: row.created_by,
    operation: row.operation,
    ruleId: row.rule_id,
    rolledBackTo: row.rolled_back_to,
    enabled: row.enabled === 1,
    generation: row.generation,
    fallback: row.fallback,
    notifyReceivedAfter: row.notify_received_after,
    rules: ((rules?.results ?? []) as RuleRow[]).map((rule) => ({
      id: rule.rule_id,
      priority: rule.priority,
      match: rule.match,
      ...(rule.outcome !== null ? { outcome: rule.outcome } : {}),
      ...(rule.category !== null ? { category: rule.category } : {}),
      ...(rule.urgent !== null ? { urgent: rule.urgent === 1 } : {}),
      ...(rule.label !== null ? { label: rule.label } : {}),
      ...(rule.push !== null ? { push: rule.push === 1 } : {}),
      ...(rule.spam !== null ? { spam: rule.spam === 1 } : {}),
      ...(rule.expires_at !== null ? { expiresAt: rule.expires_at } : {}),
      addedAt: rule.added_at,
      changedAt: rule.changed_at,
    })),
    owners: ((owners?.results ?? []) as OwnerRow[]).map((owner) => ({
      pluginId: owner.plugin_id,
      ref: owner.ref,
      priority: owner.priority,
      enabled: owner.enabled === 1,
      manifestJson: owner.manifest_json,
    })),
  };
}

/** Which rule set is the newest: one indexed row. Null when none is stored. */
export async function newestRuleSet(database: D1Database) {
  return database
    .withSession("first-primary")
    .prepare("SELECT id,created_at AS createdAt FROM routing_rule_sets ORDER BY id DESC LIMIT 1")
    .first<{ id: number; createdAt: number }>();
}

/** The newest `limit` rule sets as history entries, newest first. */
export async function listRuleSets(database: D1Database, limit: number) {
  const rows = await database
    .withSession("first-primary")
    .prepare(
      "SELECT id,created_at,created_by,operation,rule_id,rolled_back_to FROM routing_rule_sets ORDER BY id DESC LIMIT ?",
    )
    .bind(limit)
    .all<{
      id: number;
      created_at: number;
      created_by: string;
      operation: RuleSetOperation;
      rule_id: string | null;
      rolled_back_to: number | null;
    }>();
  return rows.results.map((row) => ({
    id: row.id,
    created_at: new Date(row.created_at).toISOString(),
    created_by: row.created_by,
    operation: row.operation,
    rule_id: row.rule_id,
    rolled_back_to: row.rolled_back_to,
  }));
}

/** A table that keeps one row per content, and what its rows are of. */
interface VersionedTable {
  name: "routing_rule_versions" | "routing_owner_versions" | "routing_sender_note_versions";
  unit: "rule_set" | "policy";
  /** The column that names the rule, plugin or note. */
  key: string;
  /** Its content, in the order of `VersionedRow.content`. */
  columns: readonly string[];
}
interface VersionedRow {
  key: string;
  content: readonly (string | number | null)[];
  /** Content kept in rows of their own, to compare. */
  more?: readonly string[];
}

/**
 * The statements that make `after` the rows of the set or policy `id`, where `before` are
 * those of the newest one: what changed or went away ends with the ID before, and what
 * changed or is new starts with `id`. `started` are the keys of the latter.
 */
function versionStatements(
  database: D1Database | D1DatabaseSession,
  { name, unit, key, columns }: VersionedTable,
  id: number,
  before: readonly VersionedRow[],
  after: readonly VersionedRow[],
): { statements: D1PreparedStatement[]; started: Set<string> } {
  const text = (row: VersionedRow) => JSON.stringify([row.content, row.more]);
  const was = new Map(before.map((row) => [row.key, text(row)]));
  const fresh = after.filter((row) => was.get(row.key) !== text(row));
  const started = new Set(fresh.map((row) => row.key));
  const kept = new Set(after.filter((row) => !started.has(row.key)).map((row) => row.key));
  const ended = before.map((row) => row.key).filter((value) => !kept.has(value));
  const [first, last] = [`first_${unit}_id`, `last_${unit}_id`];
  const among = `${key} IN (SELECT value FROM json_each(?))`;
  return {
    started,
    statements: [
      // The triggers of migration 0097, there for the Worker of before it, have just ended
      // every row. Goes with them: https://github.com/risu729/fumi/issues/808.
      database
        .prepare(`UPDATE ${name} SET ${last}=NULL WHERE ${last}=? AND ${among}`)
        .bind(id - 1, JSON.stringify([...kept])),
      database
        .prepare(`UPDATE ${name} SET ${last}=? WHERE ${last} IS NULL AND ${among}`)
        .bind(id - 1, JSON.stringify(ended)),
      ...fresh.map((row) =>
        database
          .prepare(`INSERT INTO ${name}(${[key, first, ...columns].join(",")})
          VALUES(${["?", "?", ...columns.map(() => "?")].join(",")})`)
          .bind(row.key, id, ...row.content),
      ),
    ],
  };
}

const flag = (value: boolean | undefined) => (value === undefined ? null : value ? 1 : 0);

const RULES: VersionedTable = {
  name: "routing_rule_versions",
  unit: "rule_set",
  key: "rule_id",
  columns: [
    "priority",
    "match",
    "outcome",
    "category",
    "urgent",
    "label",
    "push",
    "spam",
    "expires_at",
    "added_at",
    "changed_at",
  ],
};
const ruleRow = (rule: StoredRule): VersionedRow => ({
  key: rule.id,
  content: [
    rule.priority,
    rule.match,
    rule.outcome ?? null,
    rule.category ?? null,
    flag(rule.urgent),
    rule.label ?? null,
    flag(rule.push),
    flag(rule.spam),
    rule.expiresAt ?? null,
    rule.addedAt,
    rule.changedAt,
  ],
});
const OWNERS: VersionedTable = {
  name: "routing_owner_versions",
  unit: "rule_set",
  key: "plugin_id",
  columns: ["ref", "priority", "enabled", "manifest_json"],
};
const ownerRow = (owner: StoredOwner): VersionedRow => ({
  key: owner.pluginId,
  content: [owner.ref, owner.priority, owner.enabled ? 1 : 0, owner.manifestJson],
});

/**
 * The statements that store `set`, to run as one batch. `newest` is the rule set the writer
 * read as the newest (null: none may exist yet); the rule set row's `created_at` is NULL
 * unless the newest stored ID is still that one's, so the NOT NULL constraint aborts the
 * whole batch, as does the primary key when another writer took `set.id`.
 */
export function ruleSetStatements(
  database: D1Database | D1DatabaseSession,
  set: StoredRuleSet,
  newest: StoredRuleSet | null,
): D1PreparedStatement[] {
  // Only a Worker from before the receiver was part of the code reads these columns, which
  // go with https://github.com/risu729/fumi/issues/902.
  const receiver = set.notifyReceivedAfter === null ? null : LEGACY_DESTINATION.adapter;
  return [
    database
      .prepare(`INSERT INTO routing_rule_sets(id,created_at,created_by,operation,rule_id,rolled_back_to,
      enabled,generation,fallback,notify_received_after,destination_id,destination_kind,destination_url,
      destination_auth_ref,destination_timeout_ms)
      VALUES(?,CASE WHEN (SELECT max(id) FROM routing_rule_sets) IS ? THEN ? END,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(
        set.id,
        newest?.id ?? null,
        set.createdAt,
        set.createdBy,
        set.operation,
        set.ruleId,
        set.rolledBackTo,
        set.enabled ? 1 : 0,
        set.generation,
        set.fallback,
        set.notifyReceivedAfter,
        receiver && LEGACY_DESTINATION.id,
        receiver && receiver.kind,
        receiver && receiver.url,
        receiver && receiver.authRef,
        receiver && receiver.timeoutMs,
      ),
    ...versionStatements(
      database,
      RULES,
      set.id,
      (newest?.rules ?? []).map(ruleRow),
      set.rules.map(ruleRow),
    ).statements,
    ...versionStatements(
      database,
      OWNERS,
      set.id,
      (newest?.owners ?? []).map(ownerRow),
      set.owners.map(ownerRow),
    ).statements,
  ];
}

// The classifier policy.

export interface StoredPolicy {
  id: number;
  createdAt: number;
  createdBy: string;
  operation: "import" | "update" | "rollback";
  rolledBackTo: number | null;
  enabled: boolean;
  provider: "anthropic";
  model: string;
  instructions: string;
  minimumConfidence: number;
  maxCallsPerDay: number;
  allowModelIgnore: boolean;
  /** The switch for the classifier's spam `ignore` (ADR 0021 decision 5, migration 0054). */
  allowSpamIgnore: boolean;
  /** The model that must also decide to close a mail (migration 0065); null asks none. */
  closeCheckModel: string | null;
  linkSelectionEnabled: boolean | null;
  /** In order; empty for a policy without notes (migration 0052). */
  senderNotes: SenderNote[];
}
/** A sender note (ADR 0017 items 11 and 12): text the classifier reads only for mail
 * whose `field` equals `value`, and the reason codes it may then `ignore` for. */
export interface SenderNote {
  id: string;
  field: "authDomain" | "from" | "to";
  value: string;
  text: string;
  ignore: string[];
  /** Milliseconds: the classifier reads the note only for mail received before it
   * (fumi#500, migration 0061). */
  expiresAt?: number;
}
interface NoteRow {
  note_id: string;
  match_field: SenderNote["field"];
  match_value: string;
  text: string;
  ignore_json: string;
  expires_at: number | null;
}
interface PolicyRow {
  id: number;
  created_at: number;
  created_by: string;
  operation: StoredPolicy["operation"];
  rolled_back_to: number | null;
  enabled: number;
  provider: "anthropic";
  model: string;
  instructions: string;
  minimum_confidence: number;
  max_calls_per_day: number;
  allow_model_ignore: number;
  /** Migration 0054: NULL (or absent before it) is off. */
  allow_spam_ignore?: number | null;
  /** Absent before migration 0065. */
  close_check_model?: string | null;
  link_selection_enabled: number | null;
}

/** The policy with this id, or the newest one, with its sender notes; null when none is
 * stored. Notes are written in the policy's own batch, and those of a stored one never
 * change. */
export async function readPolicy(database: D1Database, id?: number): Promise<StoredPolicy | null> {
  const db = database.withSession("first-primary");
  const row = await db
    .prepare(
      id === undefined
        ? "SELECT * FROM routing_policies ORDER BY id DESC LIMIT 1"
        : "SELECT * FROM routing_policies WHERE id=?",
    )
    .bind(...(id === undefined ? [] : [id]))
    .first<PolicyRow>();
  if (!row) return null;
  // By the ID of the row just read, as a newer policy may have been stored since.
  const part = partOf("policy", row.id);
  const notes = await db
    .prepare(`SELECT n.note_id,n.match_field,n.match_value,n.text,n.expires_at,
      (SELECT json_group_array(reason_code) FROM (SELECT reason_code
        FROM routing_sender_note_version_ignores i
        WHERE i.note_id=n.note_id AND i.first_policy_id=n.first_policy_id
        ORDER BY i.position)) AS ignore_json
      FROM routing_sender_note_versions n WHERE ${part.sql} ORDER BY n.position`)
    .bind(...part.binds)
    .all<NoteRow>();
  return {
    id: row.id,
    createdAt: row.created_at,
    createdBy: row.created_by,
    operation: row.operation,
    rolledBackTo: row.rolled_back_to,
    enabled: row.enabled === 1,
    provider: row.provider,
    model: row.model,
    instructions: row.instructions,
    minimumConfidence: row.minimum_confidence,
    maxCallsPerDay: row.max_calls_per_day,
    allowModelIgnore: row.allow_model_ignore === 1,
    allowSpamIgnore: row.allow_spam_ignore === 1,
    closeCheckModel: row.close_check_model ?? null,
    linkSelectionEnabled:
      row.link_selection_enabled === null ? null : row.link_selection_enabled === 1,
    senderNotes: notes.results.map((note) => ({
      id: note.note_id,
      field: note.match_field,
      value: note.match_value,
      text: note.text,
      ignore: JSON.parse(note.ignore_json) as string[],
      ...(note.expires_at !== null ? { expiresAt: note.expires_at } : {}),
    })),
  };
}

/** The newest `limit` policies, newest first: who wrote each, when and how. */
export async function listPolicies(database: D1Database, limit: number) {
  const rows = await database
    .withSession("first-primary")
    .prepare(
      "SELECT id,created_at,created_by,operation,rolled_back_to FROM routing_policies ORDER BY id DESC LIMIT ?",
    )
    .bind(limit)
    .all<{
      id: number;
      created_at: number;
      created_by: string;
      operation: StoredPolicy["operation"];
      rolled_back_to: number | null;
    }>();
  return rows.results.map((row) => ({
    id: row.id,
    created_at: new Date(row.created_at).toISOString(),
    created_by: row.created_by,
    operation: row.operation,
    rolled_back_to: row.rolled_back_to,
  }));
}

/** The policy in the R2 object's shape, so `routingPolicyConfigSchema` checks it and its
 * SHA-256 is a hash over the columns (ADR 0020). */
export function policyJson(policy: StoredPolicy): string {
  return JSON.stringify({
    schemaVersion: 1,
    enabled: policy.enabled,
    provider: policy.provider,
    model: policy.model,
    instructions: policy.instructions,
    maxCallsPerDay: policy.maxCallsPerDay,
    minimumConfidence: policy.minimumConfidence,
    allowModelIgnore: policy.allowModelIgnore,
    // Left out while off, so a policy from before the switch keeps its hash.
    ...(policy.allowSpamIgnore ? { allowSpamIgnore: true } : {}),
    ...(policy.closeCheckModel === null ? {} : { closeCheckModel: policy.closeCheckModel }),
    ...(policy.linkSelectionEnabled === null
      ? {}
      : { linkSelection: { enabled: policy.linkSelectionEnabled } }),
    // Left out when empty, so a policy without notes keeps the hash it had before them.
    ...(policy.senderNotes.length === 0
      ? {}
      : {
          senderNotes: policy.senderNotes.map((note) => ({
            id: note.id,
            field: note.field,
            value: note.value,
            text: note.text,
            ignore: note.ignore,
            // Left out without one, so a note without expiry keeps the policy's hash.
            ...(note.expiresAt !== undefined
              ? { expiresAt: new Date(note.expiresAt).toISOString() }
              : {}),
          })),
        }),
  });
}

const NOTES: VersionedTable = {
  name: "routing_sender_note_versions",
  unit: "policy",
  key: "note_id",
  columns: ["position", "match_field", "match_value", "text", "expires_at"],
};
const noteRow = (note: SenderNote, position: number): VersionedRow => ({
  key: note.id,
  content: [position, note.field, note.value, note.text, note.expiresAt ?? null],
  more: note.ignore,
});

/** The statements that store `policy`, with the same fence on the newest ID as a rule set,
 * and then what changes in its sender notes. */
export function policyStatements(
  database: D1Database | D1DatabaseSession,
  policy: StoredPolicy,
  newest: StoredPolicy | null,
): D1PreparedStatement[] {
  const notes = versionStatements(
    database,
    NOTES,
    policy.id,
    (newest?.senderNotes ?? []).map(noteRow),
    policy.senderNotes.map(noteRow),
  );
  return [
    database
      .prepare(`INSERT INTO routing_policies(id,created_at,created_by,operation,rolled_back_to,enabled,provider,
    model,instructions,minimum_confidence,max_calls_per_day,allow_model_ignore,allow_spam_ignore,
    close_check_model,link_selection_enabled)
    VALUES(?,CASE WHEN (SELECT max(id) FROM routing_policies) IS ? THEN ? END,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(
        policy.id,
        newest?.id ?? null,
        policy.createdAt,
        policy.createdBy,
        policy.operation,
        policy.rolledBackTo,
        policy.enabled ? 1 : 0,
        policy.provider,
        policy.model,
        policy.instructions,
        policy.minimumConfidence,
        policy.maxCallsPerDay,
        policy.allowModelIgnore ? 1 : 0,
        // NULL while off, as a policy written before the switch.
        policy.allowSpamIgnore ? 1 : null,
        policy.closeCheckModel,
        policy.linkSelectionEnabled === null ? null : policy.linkSelectionEnabled ? 1 : 0,
      ),
    ...notes.statements,
    ...policy.senderNotes
      .filter((note) => notes.started.has(note.id))
      .flatMap((note) =>
        note.ignore.map((code, index) =>
          database
            .prepare(`INSERT INTO routing_sender_note_version_ignores(note_id,first_policy_id,position,
            reason_code) VALUES(?,?,?,?)`)
            .bind(note.id, policy.id, index, code),
        ),
      ),
  ];
}
