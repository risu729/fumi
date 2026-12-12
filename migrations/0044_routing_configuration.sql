-- The routing configuration and the classifier policy as rows (ADR 0020). Every write
-- inserts new rows and never changes old ones: the newest rule set and the newest policy
-- are in force. A running Worker without these tables reads the R2 objects, and a Worker
-- with them reads R2 too until a rule set is imported. The values that decide routing
-- (outcomes, fallback, adapter kinds, priorities, labels, policy ranges) are checked in
-- code by the same validator as the R2 objects, so renaming a value later needs no table
-- rebuild; the CHECK constraints here are structural only.

-- One row per written configuration. `id` is the dispatch revision.
CREATE TABLE routing_rule_sets (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  -- Milliseconds since the epoch.
  created_at INTEGER NOT NULL,
  -- The verified principal ID of the writer, or `fumi` for the manifest pass.
  created_by TEXT NOT NULL,
  -- import, propose, update, retire, rollback, settings or manifest.
  operation TEXT NOT NULL,
  -- The rule a propose, update or retire concerns.
  rule_id TEXT,
  -- The rule set a rollback copied its rules and fallback from.
  rolled_back_to INTEGER REFERENCES routing_rule_sets(id),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  generation INTEGER NOT NULL CHECK (generation > 0),
  fallback TEXT NOT NULL,
  -- A UTC instant in toISOString form; required with a destination.
  notify_received_after TEXT,
  -- The ordinary notification destination; all NULL for owner-only dispatch.
  destination_id TEXT,
  -- webhook, https, service or rpc.
  destination_kind TEXT,
  destination_url TEXT,
  destination_offer_url TEXT,
  destination_status_url TEXT,
  destination_auth_ref TEXT,
  destination_service_ref TEXT,
  destination_timeout_ms INTEGER,
  CHECK ((destination_id IS NULL) = (destination_kind IS NULL)),
  CHECK (destination_id IS NULL OR notify_received_after IS NOT NULL)
);

-- The fields a destination is offered, in order.
CREATE TABLE routing_destination_fields (
  rule_set_id INTEGER NOT NULL REFERENCES routing_rule_sets(id),
  position INTEGER NOT NULL CHECK (position >= 0),
  field TEXT NOT NULL,
  PRIMARY KEY (rule_set_id, position),
  UNIQUE (rule_set_id, field)
) WITHOUT ROWID;

-- The ordinary rules of each rule set; unchanged rules are copied forward.
CREATE TABLE routing_rules (
  rule_set_id INTEGER NOT NULL REFERENCES routing_rule_sets(id),
  rule_id TEXT NOT NULL,
  priority INTEGER NOT NULL,
  -- The CEL expression.
  match TEXT NOT NULL,
  outcome TEXT NOT NULL,
  category TEXT,
  urgent INTEGER CHECK (urgent IN (0, 1)),
  label TEXT,
  -- When the rule was added and last changed (milliseconds); NULL when unknown, as for
  -- rules that existed before the import.
  added_at INTEGER,
  changed_at INTEGER,
  PRIMARY KEY (rule_set_id, rule_id)
) WITHOUT ROWID;

-- The exclusive owners of each rule set (ADR 0015). The manifest is the exact text the
-- owner's binding returned: fumi pins and trusts those bytes and never queries inside.
CREATE TABLE routing_owners (
  rule_set_id INTEGER NOT NULL REFERENCES routing_rule_sets(id),
  plugin_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  priority INTEGER NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  manifest_json TEXT NOT NULL,
  PRIMARY KEY (rule_set_id, plugin_id)
) WITHOUT ROWID;

-- One row per written classifier policy; the newest is in force.
CREATE TABLE routing_policies (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  -- import, update or rollback.
  operation TEXT NOT NULL,
  rolled_back_to INTEGER REFERENCES routing_policies(id),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  instructions TEXT NOT NULL,
  minimum_confidence REAL NOT NULL,
  max_calls_per_day INTEGER NOT NULL,
  allow_model_ignore INTEGER NOT NULL CHECK (allow_model_ignore IN (0, 1)),
  -- NULL: link selection is not configured; 0 or 1: its switch.
  link_selection_enabled INTEGER CHECK (link_selection_enabled IN (0, 1))
);
