-- ADR 0017 amendment of 2026-12-18: a `kept` decision needs no note, and an item can be
-- set back to `new` (its decision row is deleted and the change is kept in the
-- history). SQLite cannot change a CHECK constraint, so both tables are rebuilt with
-- the same columns. The running Worker reads and writes them as before: it never
-- writes a kept row without a note or a change to `new`.
CREATE TABLE mail_states_0055 (
  raw_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('mail', 'sms')),
  state TEXT NOT NULL CHECK (state IN ('kept', 'done')),
  received_at TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  principal TEXT NOT NULL,
  note TEXT
);
INSERT INTO mail_states_0055(raw_key,kind,state,received_at,changed_at,actor,principal,note)
  SELECT raw_key,kind,state,received_at,changed_at,actor,principal,note FROM mail_states;
DROP TABLE mail_states;
ALTER TABLE mail_states_0055 RENAME TO mail_states;
CREATE INDEX mail_states_state ON mail_states(state, received_at);

CREATE TABLE mail_state_changes_0055 (
  id INTEGER PRIMARY KEY,
  raw_key TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  from_state TEXT CHECK (from_state IN ('kept', 'done')),
  -- `new`: the decision was taken back (the item has no row in mail_states again).
  to_state TEXT NOT NULL CHECK (to_state IN ('new', 'kept', 'done')),
  actor TEXT NOT NULL,
  principal TEXT NOT NULL,
  note TEXT
);
INSERT INTO mail_state_changes_0055(id,raw_key,changed_at,from_state,to_state,actor,principal,note)
  SELECT id,raw_key,changed_at,from_state,to_state,actor,principal,note FROM mail_state_changes;
DROP TABLE mail_state_changes;
ALTER TABLE mail_state_changes_0055 RENAME TO mail_state_changes;
CREATE INDEX mail_state_changes_item ON mail_state_changes(raw_key, changed_at);
