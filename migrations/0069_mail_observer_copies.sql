-- Copies of live mail given to adopted observers (ADR 0031, src/mail-observers.ts): one
-- row per mail and observer. Apart from routing_dispatch_outbox on purpose: routing, the
-- push and the mail state read that table, and an observer decides nothing. The running
-- Worker does not read this table.
CREATE TABLE mail_observer_copies (
  -- SHA-256 (hex) of the mail's key and the lane `observer:<plugin_id>`.
  operation_id TEXT PRIMARY KEY,
  raw_key TEXT NOT NULL,
  -- The original the copy was made from.
  raw_sha256 TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  -- The rule set whose pinned manifest matched the mail.
  rule_set_id INTEGER NOT NULL,
  -- The offer fields in the payload.
  grant_fields_json TEXT NOT NULL,
  -- The body, the same for every try; NULL once the copy is no longer `pending`, so mail
  -- text stays here only while it may be sent.
  payload_json TEXT,
  -- NULL when the granted text could not be built.
  request_sha256 TEXT,
  -- pending, then handled, not_applicable, rejected or dead.
  state TEXT NOT NULL,
  failure_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  -- Milliseconds since the epoch. Set when a try starts, so it also keeps a second
  -- Worker from sending the same copy at once.
  next_attempt_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (raw_key, plugin_id),
  CHECK ((state = 'pending') = (payload_json IS NOT NULL))
);
CREATE INDEX mail_observer_copies_due ON mail_observer_copies(next_attempt_at)
  WHERE state = 'pending';
