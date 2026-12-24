import { readRoutingConfig, type RoutingConfig } from "./routing.ts";
import type { NotificationAdapter } from "./plugin-offer.ts";

/**
 * The routing configuration and the classifier policy as D1 rows (ADR 0020, migration
 * 0044). Every write inserts a new rule set or policy and never changes an old one; the
 * newest is in force. The readers turn the newest rows back into the shape the R2
 * objects once had, so one validator (`parseDispatchArtifact`,
 * `routingPolicyConfigSchema`) checks them, and a configuration hash is a hash of that
 * shape.
 */

/** As stored; `review` is `notify` from before ADR 0017 (`outcomeName`). */
type Outcome = "notify" | "leave" | "ignore" | "unresolved" | "review";
export interface StoredRule {
  id: string;
  priority: number;
  match: string;
  /** None for a push-only rule (ADR 0017 item 15). */
  outcome?: Outcome;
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
export interface StoredDestination {
  id: string;
  adapter: NotificationAdapter;
  offerFields: string[];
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
  fallback: Outcome;
  notifyReceivedAfter: string | null;
  destination: StoredDestination | null;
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
  fallback: Outcome;
  notify_received_after: string | null;
  destination_id: string | null;
  destination_kind: NotificationAdapter["kind"] | null;
  destination_url: string | null;
  destination_offer_url: string | null;
  destination_status_url: string | null;
  destination_auth_ref: string | null;
  destination_service_ref: string | null;
  destination_timeout_ms: number | null;
}
interface RuleRow {
  rule_id: string;
  priority: number;
  match: string;
  /** NULL for a push-only rule (migration 0050). */
  outcome: Outcome | null;
  category: string | null;
  urgent: number | null;
  label: string | null;
  /** Migration 0047; absent (undefined) before it is applied. */
  push?: number | null;
  /** Migration 0054; absent (undefined) before it is applied. */
  spam?: number | null;
  /** Migration 0060; absent (undefined) before it is applied. */
  expires_at?: number | null;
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

function adapterFromRow(row: RuleSetRow): NotificationAdapter {
  const timeoutMs = row.destination_timeout_ms ?? 0;
  switch (row.destination_kind) {
    case "webhook":
      return {
        kind: "webhook",
        url: row.destination_url ?? "",
        authRef: row.destination_auth_ref ?? "",
        timeoutMs,
      };
    case "rpc":
      return { kind: "rpc", serviceRef: row.destination_service_ref ?? "", timeoutMs };
    case "https":
    case "service":
      return {
        kind: row.destination_kind,
        offerUrl: row.destination_offer_url ?? "",
        statusUrl: row.destination_status_url ?? "",
        authRef: row.destination_auth_ref ?? "",
        serviceRef: row.destination_service_ref,
        timeoutMs,
      };
    default:
      // A kind fumi does not know is refused, never read as another kind.
      throw new Error("Invalid destination kind");
  }
}

/** The rule set with this id, or the newest one; null when none is stored. A storage
 * error is thrown to the caller. The four reads are one batch, so they see one state. */
export async function readRuleSet(
  database: D1Database,
  id?: number,
): Promise<StoredRuleSet | null> {
  const db = database.withSession("first-primary");
  const which = id === undefined ? "(SELECT max(id) FROM routing_rule_sets)" : "?";
  const bind = id === undefined ? [] : [id];
  const [sets, fields, rules, owners] = await db.batch([
    db.prepare(`SELECT * FROM routing_rule_sets WHERE id=${which}`).bind(...bind),
    db
      .prepare(
        `SELECT field FROM routing_destination_fields WHERE rule_set_id=${which} ORDER BY position`,
      )
      .bind(...bind),
    db
      .prepare(`SELECT * FROM routing_rules WHERE rule_set_id=${which} ORDER BY priority,rule_id`)
      .bind(...bind),
    db
      .prepare(
        `SELECT * FROM routing_owners WHERE rule_set_id=${which} ORDER BY priority,plugin_id`,
      )
      .bind(...bind),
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
    destination:
      row.destination_id === null
        ? null
        : {
            id: row.destination_id,
            adapter: adapterFromRow(row),
            offerFields: ((fields?.results ?? []) as { field: string }[]).map((f) => f.field),
          },
    rules: ((rules?.results ?? []) as RuleRow[]).map((rule) => ({
      id: rule.rule_id,
      priority: rule.priority,
      match: rule.match,
      ...(rule.outcome !== null ? { outcome: rule.outcome } : {}),
      ...(rule.category !== null ? { category: rule.category } : {}),
      ...(rule.urgent !== null ? { urgent: rule.urgent === 1 } : {}),
      ...(rule.label !== null ? { label: rule.label } : {}),
      ...(rule.push !== null && rule.push !== undefined ? { push: rule.push === 1 } : {}),
      ...(rule.spam !== null && rule.spam !== undefined ? { spam: rule.spam === 1 } : {}),
      ...(rule.expires_at !== null && rule.expires_at !== undefined
        ? { expiresAt: rule.expires_at }
        : {}),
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

/** The rule set in the R2 artifact's shape: the input of `parseDispatchArtifact`. */
export function artifactJson(set: StoredRuleSet): string {
  const configJson = JSON.stringify({
    schemaVersion: 1,
    adoptions: set.owners.map((owner) => ({
      pluginId: owner.pluginId,
      ref: owner.ref,
      priority: owner.priority,
      enabled: owner.enabled,
    })),
    rules: set.rules.map((rule) => ({
      id: rule.id,
      priority: rule.priority,
      match: rule.match,
      ...(rule.outcome !== undefined ? { outcome: rule.outcome } : {}),
      ...(rule.category !== undefined ? { category: rule.category } : {}),
      ...(rule.urgent !== undefined ? { urgent: rule.urgent } : {}),
      ...(rule.label !== undefined ? { label: rule.label } : {}),
      ...(rule.push !== undefined ? { push: rule.push } : {}),
      ...(rule.spam !== undefined ? { spam: rule.spam } : {}),
      ...(rule.expiresAt !== undefined
        ? { expiresAt: new Date(rule.expiresAt).toISOString() }
        : {}),
    })),
    fallback: set.fallback,
  });
  return JSON.stringify({
    schemaVersion: 1,
    revision: set.id,
    generation: set.generation,
    enabled: set.enabled,
    routing: { configJson, manifests: set.owners.map((owner) => ({ json: owner.manifestJson })) },
    destination: set.destination,
    ...(set.notifyReceivedAfter !== null ? { notifyReceivedAfter: set.notifyReceivedAfter } : {}),
  });
}

/** A parsed artifact as rows. `times` carries rule times forward by rule ID. */
export function ruleSetFromArtifact(
  artifact: {
    revision: number;
    generation: number;
    enabled: boolean;
    routing: { configJson: string; manifests: { json: string }[] };
    destination: StoredDestination | null;
    notifyReceivedAfter?: string | undefined;
  },
  meta: Pick<StoredRuleSet, "createdAt" | "createdBy" | "operation" | "ruleId" | "rolledBackTo">,
  times: ReadonlyMap<string, { addedAt: number | null; changedAt: number | null }> = new Map(),
): StoredRuleSet {
  const config: RoutingConfig = readRoutingConfig(artifact.routing.configJson);
  const manifests = new Map(
    artifact.routing.manifests.map((entry) => [
      (JSON.parse(entry.json) as { pluginId: string }).pluginId,
      entry.json,
    ]),
  );
  return {
    id: artifact.revision,
    ...meta,
    enabled: artifact.enabled,
    generation: artifact.generation,
    fallback: config.fallback,
    notifyReceivedAfter: artifact.notifyReceivedAfter ?? null,
    destination: artifact.destination
      ? {
          id: artifact.destination.id,
          adapter: artifact.destination.adapter,
          offerFields: [...artifact.destination.offerFields],
        }
      : null,
    // `readRoutingConfig` already orders rules by priority, then ID, as `readRuleSet` does.
    rules: config.rules.map((rule) => ({
      id: rule.id,
      priority: rule.priority,
      match: rule.match,
      ...(rule.outcome !== undefined ? { outcome: rule.outcome } : {}),
      ...(rule.category !== undefined ? { category: rule.category } : {}),
      ...(rule.urgent !== undefined ? { urgent: rule.urgent } : {}),
      ...(rule.label !== undefined ? { label: rule.label } : {}),
      ...(rule.push !== undefined ? { push: rule.push } : {}),
      ...(rule.spam !== undefined ? { spam: rule.spam } : {}),
      ...(rule.expiresAt !== undefined ? { expiresAt: Date.parse(rule.expiresAt) } : {}),
      addedAt: times.get(rule.id)?.addedAt ?? null,
      changedAt: times.get(rule.id)?.changedAt ?? null,
    })),
    // In the order `readRuleSet` returns them, so the hash of this set is the hash of the
    // stored rows. IDs are ASCII, where JavaScript and SQLite order strings alike.
    owners: [...config.adoptions]
      .sort(
        (a, b) =>
          a.priority - b.priority ||
          (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0),
      )
      .map((adoption) => {
        const manifestJson = manifests.get(adoption.pluginId);
        if (manifestJson === undefined) throw new Error("Owner without a pinned manifest");
        return { ...adoption, manifestJson };
      }),
  };
}

/**
 * The statements that insert `set`, to run as one batch. `after` is the id the writer
 * read as newest (null: no rule set may exist yet); the rule set row's `created_at` is
 * NULL unless the newest stored id is still `after`, so the NOT NULL constraint aborts
 * the whole batch, as does the primary key when another writer took `set.id`. `fence`
 * adds a further SQL condition (with its parameters) that must hold for the same insert.
 */
export function ruleSetStatements(
  database: D1Database | D1DatabaseSession,
  set: StoredRuleSet,
  after: number | null,
  fence?: { sql: string; binds: unknown[] },
): D1PreparedStatement[] {
  const destination = set.destination;
  const adapter = destination?.adapter;
  const field = <K extends string>(key: K) =>
    adapter && key in adapter ? ((adapter as Record<string, unknown>)[key] ?? null) : null;
  const condition = `(SELECT max(id) FROM routing_rule_sets) IS ?${fence ? ` AND ${fence.sql}` : ""}`;
  return [
    database
      .prepare(`INSERT INTO routing_rule_sets(id,created_at,created_by,operation,rule_id,rolled_back_to,
      enabled,generation,fallback,notify_received_after,destination_id,destination_kind,destination_url,
      destination_offer_url,destination_status_url,destination_auth_ref,destination_service_ref,destination_timeout_ms)
      VALUES(?,CASE WHEN ${condition} THEN ? END,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(
        set.id,
        after,
        ...(fence?.binds ?? []),
        set.createdAt,
        set.createdBy,
        set.operation,
        set.ruleId,
        set.rolledBackTo,
        set.enabled ? 1 : 0,
        set.generation,
        set.fallback,
        set.notifyReceivedAfter,
        destination?.id ?? null,
        adapter?.kind ?? null,
        field("url"),
        field("offerUrl"),
        field("statusUrl"),
        field("authRef"),
        field("serviceRef"),
        field("timeoutMs"),
      ),
    ...(destination?.offerFields ?? []).map((name, position) =>
      database
        .prepare("INSERT INTO routing_destination_fields(rule_set_id,position,field) VALUES(?,?,?)")
        .bind(set.id, position, name),
    ),
    ...set.rules.map((rule) =>
      database
        .prepare(`INSERT INTO routing_rules(rule_set_id,rule_id,priority,match,outcome,category,urgent,label,
        push,spam,expires_at,added_at,changed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(
          set.id,
          rule.id,
          rule.priority,
          rule.match,
          rule.outcome ?? null,
          rule.category ?? null,
          rule.urgent === undefined ? null : rule.urgent ? 1 : 0,
          rule.label ?? null,
          rule.push === undefined ? null : rule.push ? 1 : 0,
          rule.spam === undefined ? null : rule.spam ? 1 : 0,
          rule.expiresAt ?? null,
          rule.addedAt,
          rule.changedAt,
        ),
    ),
    ...set.owners.map((owner) =>
      database
        .prepare(`INSERT INTO routing_owners(rule_set_id,plugin_id,ref,priority,enabled,manifest_json)
        VALUES(?,?,?,?,?,?)`)
        .bind(
          set.id,
          owner.pluginId,
          owner.ref,
          owner.priority,
          owner.enabled ? 1 : 0,
          owner.manifestJson,
        ),
    ),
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
 * stored. Notes are written in the policy's own insert batch and never change. */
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
  const notes = await db
    .prepare(`SELECT n.note_id,n.match_field,n.match_value,n.text,n.expires_at,
      (SELECT json_group_array(reason_code) FROM (SELECT reason_code FROM routing_sender_note_ignores i
        WHERE i.policy_id=n.policy_id AND i.note_id=n.note_id ORDER BY i.position)) AS ignore_json
      FROM routing_sender_notes n WHERE n.policy_id=? ORDER BY n.position`)
    .bind(row.id)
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

/** The statements that insert `policy`, with the same newest-id fence as a rule set,
 * and then its sender notes. */
export function policyStatements(
  database: D1Database | D1DatabaseSession,
  policy: StoredPolicy,
  after: number | null,
): D1PreparedStatement[] {
  return [
    database
      .prepare(`INSERT INTO routing_policies(id,created_at,created_by,operation,rolled_back_to,enabled,provider,
    model,instructions,minimum_confidence,max_calls_per_day,allow_model_ignore,allow_spam_ignore,
    close_check_model,link_selection_enabled)
    VALUES(?,CASE WHEN (SELECT max(id) FROM routing_policies) IS ? THEN ? END,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(
        policy.id,
        after,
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
    ...policy.senderNotes.flatMap((note, position) => [
      database
        .prepare(`INSERT INTO routing_sender_notes(policy_id,position,note_id,match_field,match_value,text,
        expires_at) VALUES(?,?,?,?,?,?,?)`)
        .bind(
          policy.id,
          position,
          note.id,
          note.field,
          note.value,
          note.text,
          note.expiresAt ?? null,
        ),
      ...note.ignore.map((code, index) =>
        database
          .prepare(`INSERT INTO routing_sender_note_ignores(policy_id,note_id,position,reason_code)
          VALUES(?,?,?,?)`)
          .bind(policy.id, note.id, index, code),
      ),
    ]),
  ];
}
