-- Whether anything is still owed on a live mail or an SMS (ADR 0017). Only decisions are
-- stored: a mail with no row is `new` once it was received after the state start time,
-- and has no state before it. A running Worker without these tables never reads or
-- writes them.
CREATE TABLE mail_states (
  -- archive_sources.raw_key of a live (email_routing) original, or sms_messages.raw_key.
  raw_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('mail', 'sms')),
  state TEXT NOT NULL CHECK (state IN ('kept', 'done')),
  -- The item's own received_at, copied so the to-do list can be read from this table.
  received_at TEXT NOT NULL,
  -- Milliseconds since the epoch.
  changed_at INTEGER NOT NULL,
  -- Self-reported by the caller (`web` and `model` only fumi writes; `rule:<id>` and
  -- `owner:<pluginId>` come from routing), beside the verified principal ID.
  actor TEXT NOT NULL,
  principal TEXT NOT NULL,
  note TEXT,
  CHECK (state != 'kept' OR note IS NOT NULL)
);
CREATE INDEX mail_states_state ON mail_states(state, received_at);
-- Every change, newest read first per item.
CREATE TABLE mail_state_changes (
  id INTEGER PRIMARY KEY,
  raw_key TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  -- NULL when the item had no stored decision before.
  from_state TEXT CHECK (from_state IN ('kept', 'done')),
  to_state TEXT NOT NULL CHECK (to_state IN ('kept', 'done')),
  actor TEXT NOT NULL,
  principal TEXT NOT NULL,
  note TEXT
);
CREATE INDEX mail_state_changes_item ON mail_state_changes(raw_key, changed_at);
-- The state start time (ADR 0017 item 18): one row, written by the administrator when
-- the new routing goes live. Without it no mail is `new`; explicit marks still work.
CREATE TABLE mail_state_start (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- ISO 8601 UTC, compared with received_at as text (both are toISOString form).
  start_at TEXT NOT NULL
);
