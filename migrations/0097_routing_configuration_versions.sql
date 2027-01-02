-- Each rule, plugin adoption and sender note is stored once per content, with the first and
-- the last rule set (or policy) it is part of, instead of a copy in every one (#808, ADR
-- 0020, amendment 2027-01-02). The rows of a set or policy N are those with
-- first <= N and (last IS NULL or last >= N); last IS NULL is the newest. A change writes
-- only what it changes, and of an older row only ever its last ID.
--
-- The Worker that runs while this applies, and one rolled back to, still write and read a
-- full copy per set. They find views with the names of the old tables, and the triggers
-- below turn their copies into the same rows. A later migration drops the views, the
-- triggers and the old tables, which are kept as `*_copies` until then.

CREATE TABLE routing_rule_versions (
  rule_id TEXT NOT NULL,
  first_rule_set_id INTEGER NOT NULL REFERENCES routing_rule_sets(id),
  last_rule_set_id INTEGER CHECK (last_rule_set_id >= first_rule_set_id),
  priority INTEGER NOT NULL,
  -- The CEL expression.
  match TEXT NOT NULL,
  -- NULL for a push-only rule, which then has push = 1.
  outcome TEXT,
  category TEXT,
  urgent INTEGER CHECK (urgent IN (0, 1)),
  label TEXT,
  push INTEGER CHECK (push IN (0, 1)),
  spam INTEGER CHECK (spam IN (0, 1)),
  -- Milliseconds; the rule decides only mail received before it.
  expires_at INTEGER,
  -- When the rule was added and last changed (milliseconds); NULL when unknown.
  added_at INTEGER,
  changed_at INTEGER,
  PRIMARY KEY (rule_id, first_rule_set_id),
  CHECK (outcome IS NOT NULL OR push = 1)
) WITHOUT ROWID;
CREATE UNIQUE INDEX routing_rule_versions_newest ON routing_rule_versions(rule_id)
WHERE last_rule_set_id IS NULL;

-- The adopted plugins. The manifest is the exact text the plugin's binding returned.
CREATE TABLE routing_owner_versions (
  plugin_id TEXT NOT NULL,
  first_rule_set_id INTEGER NOT NULL REFERENCES routing_rule_sets(id),
  last_rule_set_id INTEGER CHECK (last_rule_set_id >= first_rule_set_id),
  ref TEXT NOT NULL,
  priority INTEGER NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  manifest_json TEXT NOT NULL,
  PRIMARY KEY (plugin_id, first_rule_set_id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX routing_owner_versions_newest ON routing_owner_versions(plugin_id)
WHERE last_rule_set_id IS NULL;

CREATE TABLE routing_sender_note_versions (
  note_id TEXT NOT NULL,
  first_policy_id INTEGER NOT NULL REFERENCES routing_policies(id),
  last_policy_id INTEGER CHECK (last_policy_id >= first_policy_id),
  position INTEGER NOT NULL CHECK (position >= 0),
  -- authDomain, from or to.
  match_field TEXT NOT NULL,
  -- Compared with the mail's value, lowercase.
  match_value TEXT NOT NULL,
  text TEXT NOT NULL,
  -- Milliseconds; the classifier reads the note only for mail received before it.
  expires_at INTEGER,
  PRIMARY KEY (note_id, first_policy_id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX routing_sender_note_versions_newest ON routing_sender_note_versions(note_id)
WHERE last_policy_id IS NULL;

-- The reason codes a note allows the classifier to `ignore` mail for, in order. They are
-- part of the note's content: other codes are another row of the note.
CREATE TABLE routing_sender_note_version_ignores (
  note_id TEXT NOT NULL,
  first_policy_id INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  reason_code TEXT NOT NULL,
  PRIMARY KEY (note_id, first_policy_id, position),
  UNIQUE (note_id, first_policy_id, reason_code),
  FOREIGN KEY (note_id, first_policy_id)
    REFERENCES routing_sender_note_versions(note_id, first_policy_id)
) WITHOUT ROWID;

ALTER TABLE routing_rules RENAME TO routing_rules_copies;
ALTER TABLE routing_owners RENAME TO routing_owners_copies;
ALTER TABLE routing_sender_notes RENAME TO routing_sender_notes_copies;
ALTER TABLE routing_sender_note_ignores RENAME TO routing_sender_note_ignores_copies;

-- Equal copies in sets that follow one another are one row: their position among the sets
-- less their position among the equal copies (`run`) is the same.
INSERT INTO routing_rule_versions (rule_id, first_rule_set_id, last_rule_set_id, priority, match,
  outcome, category, urgent, label, push, spam, expires_at, added_at, changed_at)
SELECT rule_id, MIN(rule_set_id),
  NULLIF(MAX(rule_set_id), (SELECT MAX(id) FROM routing_rule_sets)),
  priority, match, outcome, category, urgent, label, push, spam, expires_at, added_at, changed_at
FROM (
  SELECT r.*, s.n - ROW_NUMBER() OVER (
    PARTITION BY rule_id, priority, match, outcome, category, urgent, label, push, spam,
      expires_at, added_at, changed_at
    ORDER BY rule_set_id) AS run
  FROM routing_rules_copies r
  JOIN (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS n FROM routing_rule_sets) s
    ON s.id = r.rule_set_id)
GROUP BY rule_id, priority, match, outcome, category, urgent, label, push, spam, expires_at,
  added_at, changed_at, run;

INSERT INTO routing_owner_versions (plugin_id, first_rule_set_id, last_rule_set_id, ref, priority,
  enabled, manifest_json)
SELECT plugin_id, MIN(rule_set_id),
  NULLIF(MAX(rule_set_id), (SELECT MAX(id) FROM routing_rule_sets)),
  ref, priority, enabled, manifest_json
FROM (
  SELECT o.*, s.n - ROW_NUMBER() OVER (
    PARTITION BY plugin_id, ref, priority, enabled, manifest_json ORDER BY rule_set_id) AS run
  FROM routing_owners_copies o
  JOIN (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS n FROM routing_rule_sets) s
    ON s.id = o.rule_set_id)
GROUP BY plugin_id, ref, priority, enabled, manifest_json, run;

INSERT INTO routing_sender_note_versions (note_id, first_policy_id, last_policy_id, position,
  match_field, match_value, text, expires_at)
SELECT note_id, MIN(policy_id),
  NULLIF(MAX(policy_id), (SELECT MAX(id) FROM routing_policies)),
  position, match_field, match_value, text, expires_at
FROM (
  SELECT n.*, p.n - ROW_NUMBER() OVER (
    PARTITION BY note_id, position, match_field, match_value, text, expires_at, codes
    ORDER BY policy_id) AS run
  FROM (
    SELECT c.*, (SELECT json_group_array(reason_code) FROM (
      SELECT reason_code FROM routing_sender_note_ignores_copies i
      WHERE i.policy_id = c.policy_id AND i.note_id = c.note_id ORDER BY i.position)) AS codes
    FROM routing_sender_notes_copies c) n
  JOIN (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS n FROM routing_policies) p
    ON p.id = n.policy_id)
GROUP BY note_id, position, match_field, match_value, text, expires_at, codes, run;
INSERT INTO routing_sender_note_version_ignores (note_id, first_policy_id, position, reason_code)
SELECT i.note_id, i.policy_id, i.position, i.reason_code
FROM routing_sender_note_ignores_copies i
JOIN routing_sender_note_versions v ON v.note_id = i.note_id AND v.first_policy_id = i.policy_id;

-- The old tables as the running Worker reads them.
CREATE VIEW routing_rules AS
SELECT s.id AS rule_set_id, v.rule_id, v.priority, v.match, v.outcome, v.category, v.urgent,
  v.label, v.added_at, v.changed_at, v.push, v.spam, v.expires_at
FROM routing_rule_sets s JOIN routing_rule_versions v
  ON v.first_rule_set_id <= s.id AND (v.last_rule_set_id IS NULL OR v.last_rule_set_id >= s.id);
CREATE VIEW routing_owners AS
SELECT s.id AS rule_set_id, v.plugin_id, v.ref, v.priority, v.enabled, v.manifest_json
FROM routing_rule_sets s JOIN routing_owner_versions v
  ON v.first_rule_set_id <= s.id AND (v.last_rule_set_id IS NULL OR v.last_rule_set_id >= s.id);
CREATE VIEW routing_sender_notes AS
SELECT p.id AS policy_id, v.position, v.note_id, v.match_field, v.match_value, v.text, v.expires_at
FROM routing_policies p JOIN routing_sender_note_versions v
  ON v.first_policy_id <= p.id AND (v.last_policy_id IS NULL OR v.last_policy_id >= p.id);
CREATE VIEW routing_sender_note_ignores AS
SELECT p.id AS policy_id, v.note_id, i.position, i.reason_code
FROM routing_policies p JOIN routing_sender_note_versions v
  ON v.first_policy_id <= p.id AND (v.last_policy_id IS NULL OR v.last_policy_id >= p.id)
JOIN routing_sender_note_version_ignores i
  ON i.note_id = v.note_id AND i.first_policy_id = v.first_policy_id;

-- Every stored set and policy must read exactly as its copies did, or this CHECK stops the
-- whole migration.
CREATE TABLE routing_versions_guard (differences INTEGER NOT NULL CHECK (differences = 0));
INSERT INTO routing_versions_guard SELECT COUNT(*) FROM (
  SELECT * FROM (SELECT rule_set_id, rule_id, priority, match, outcome, category, urgent, label,
      added_at, changed_at, push, spam, expires_at FROM routing_rules_copies
    EXCEPT SELECT * FROM routing_rules));
INSERT INTO routing_versions_guard SELECT COUNT(*) FROM (
  SELECT rule_set_id, plugin_id, ref, priority, enabled, manifest_json FROM routing_owners_copies
  EXCEPT SELECT * FROM routing_owners);
INSERT INTO routing_versions_guard SELECT COUNT(*) FROM (
  SELECT policy_id, position, note_id, match_field, match_value, text, expires_at
  FROM routing_sender_notes_copies
  EXCEPT SELECT * FROM routing_sender_notes);
INSERT INTO routing_versions_guard SELECT COUNT(*) FROM (
  SELECT policy_id, note_id, position, reason_code FROM routing_sender_note_ignores_copies
  EXCEPT SELECT * FROM routing_sender_note_ignores);
-- Nothing is missing above, so equal counts mean that nothing was added either.
INSERT INTO routing_versions_guard
SELECT (SELECT COUNT(*) FROM routing_rules) - (SELECT COUNT(*) FROM routing_rules_copies);
INSERT INTO routing_versions_guard
SELECT (SELECT COUNT(*) FROM routing_owners) - (SELECT COUNT(*) FROM routing_owners_copies);
INSERT INTO routing_versions_guard
SELECT (SELECT COUNT(*) FROM routing_sender_notes)
  - (SELECT COUNT(*) FROM routing_sender_notes_copies);
INSERT INTO routing_versions_guard
SELECT (SELECT COUNT(*) FROM routing_sender_note_ignores)
  - (SELECT COUNT(*) FROM routing_sender_note_ignores_copies);
DROP TABLE routing_versions_guard;

-- A new set ends every row of the one before it. The Worker of before then copies what stays
-- into the views, and the one of after reopens it, in the same batch.
CREATE TRIGGER routing_rule_sets_end_versions AFTER INSERT ON routing_rule_sets
BEGIN
  UPDATE routing_rule_versions SET last_rule_set_id = NEW.id - 1 WHERE last_rule_set_id IS NULL;
  UPDATE routing_owner_versions SET last_rule_set_id = NEW.id - 1 WHERE last_rule_set_id IS NULL;
END;
CREATE TRIGGER routing_policies_end_versions AFTER INSERT ON routing_policies
BEGIN
  UPDATE routing_sender_note_versions SET last_policy_id = NEW.id - 1 WHERE last_policy_id IS NULL;
END;

-- A copy equal to the row that just ended reopens it; any other is a new row.
CREATE TRIGGER routing_rules_copy INSTEAD OF INSERT ON routing_rules
BEGIN
  UPDATE routing_rule_versions SET last_rule_set_id = NULL
  WHERE rule_id = NEW.rule_id AND last_rule_set_id = NEW.rule_set_id - 1
    AND priority IS NEW.priority AND match IS NEW.match AND outcome IS NEW.outcome
    AND category IS NEW.category AND urgent IS NEW.urgent AND label IS NEW.label
    AND push IS NEW.push AND spam IS NEW.spam AND expires_at IS NEW.expires_at
    AND added_at IS NEW.added_at AND changed_at IS NEW.changed_at;
  INSERT INTO routing_rule_versions (rule_id, first_rule_set_id, priority, match, outcome,
    category, urgent, label, push, spam, expires_at, added_at, changed_at)
  SELECT NEW.rule_id, NEW.rule_set_id, NEW.priority, NEW.match, NEW.outcome, NEW.category,
    NEW.urgent, NEW.label, NEW.push, NEW.spam, NEW.expires_at, NEW.added_at, NEW.changed_at
  WHERE NOT EXISTS (SELECT 1 FROM routing_rule_versions
    WHERE rule_id = NEW.rule_id AND last_rule_set_id IS NULL
      AND first_rule_set_id < NEW.rule_set_id);
END;
CREATE TRIGGER routing_owners_copy INSTEAD OF INSERT ON routing_owners
BEGIN
  UPDATE routing_owner_versions SET last_rule_set_id = NULL
  WHERE plugin_id = NEW.plugin_id AND last_rule_set_id = NEW.rule_set_id - 1
    AND ref IS NEW.ref AND priority IS NEW.priority AND enabled IS NEW.enabled
    AND manifest_json IS NEW.manifest_json;
  INSERT INTO routing_owner_versions (plugin_id, first_rule_set_id, ref, priority, enabled,
    manifest_json)
  SELECT NEW.plugin_id, NEW.rule_set_id, NEW.ref, NEW.priority, NEW.enabled, NEW.manifest_json
  WHERE NOT EXISTS (SELECT 1 FROM routing_owner_versions
    WHERE plugin_id = NEW.plugin_id AND last_rule_set_id IS NULL
      AND first_rule_set_id < NEW.rule_set_id);
END;
-- A note's reason codes come after it, so a copied note is always a new row.
CREATE TRIGGER routing_sender_notes_copy INSTEAD OF INSERT ON routing_sender_notes
BEGIN
  INSERT INTO routing_sender_note_versions (note_id, first_policy_id, position, match_field,
    match_value, text, expires_at)
  VALUES (NEW.note_id, NEW.policy_id, NEW.position, NEW.match_field, NEW.match_value, NEW.text,
    NEW.expires_at);
END;
CREATE TRIGGER routing_sender_note_ignores_copy INSTEAD OF INSERT ON routing_sender_note_ignores
BEGIN
  INSERT INTO routing_sender_note_version_ignores (note_id, first_policy_id, position, reason_code)
  VALUES (NEW.note_id, NEW.policy_id, NEW.position, NEW.reason_code);
END;
