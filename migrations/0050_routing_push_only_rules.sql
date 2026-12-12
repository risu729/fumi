-- Push-only rules (ADR 0017 item 15, as amended): a rule with `push` and no outcome. It decides no
-- outcome, so the next rule does, and it pushes the mail to the owner's devices; it may
-- read `hasCode` and `hasSignInLink`. `outcome` becomes nullable, which SQLite allows
-- only by rebuilding the table. Every row and column is copied as it is, so the
-- configuration hash of each stored rule set stays the same. No index or table refers
-- to routing_rules. A running Worker that does not know push-only rules reads the same
-- rows while none is stored; once one is, an older Worker refuses the configuration.
CREATE TABLE routing_rules_push_only (
  rule_set_id INTEGER NOT NULL REFERENCES routing_rule_sets(id),
  rule_id TEXT NOT NULL,
  priority INTEGER NOT NULL,
  -- The CEL expression.
  match TEXT NOT NULL,
  -- NULL for a push-only rule, which then has push = 1.
  outcome TEXT,
  category TEXT,
  urgent INTEGER CHECK (urgent IN (0, 1)),
  label TEXT,
  -- When the rule was added and last changed (milliseconds); NULL when unknown, as for
  -- rules that existed before the import.
  added_at INTEGER,
  changed_at INTEGER,
  push INTEGER CHECK (push IN (0, 1)),
  PRIMARY KEY (rule_set_id, rule_id),
  CHECK (outcome IS NOT NULL OR push = 1)
) WITHOUT ROWID;
INSERT INTO routing_rules_push_only
  (rule_set_id,rule_id,priority,match,outcome,category,urgent,label,added_at,changed_at,push)
  SELECT rule_set_id,rule_id,priority,match,outcome,category,urgent,label,added_at,changed_at,push
  FROM routing_rules;
DROP TABLE routing_rules;
ALTER TABLE routing_rules_push_only RENAME TO routing_rules;
