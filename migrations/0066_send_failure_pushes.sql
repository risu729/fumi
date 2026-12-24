-- ADR 0030: mail that could not be delivered sends a push, also when an agent sent it.
-- One row for each send whose failure was pushed (src/send-push.ts), claimed before the
-- request leaves: `failed` is how many of its recipients had failed, or 1 for a scheduled
-- send that was held. More failed recipients push again.
CREATE TABLE send_failure_pushes (
  operation_id TEXT PRIMARY KEY,
  failed INTEGER NOT NULL CHECK (failed > 0),
  created_at INTEGER NOT NULL,
  -- Devices tried and accepted by the push service; NULL while the push is under way.
  devices INTEGER,
  accepted INTEGER
);
-- What had failed before this table is not news.
INSERT INTO send_failure_pushes(operation_id,failed,created_at,devices,accepted)
  SELECT operation_id,COUNT(*),0,0,0 FROM outbound_recipients
    WHERE state IN ('bounced','rejected','suppressed','failed') GROUP BY operation_id;
INSERT OR IGNORE INTO send_failure_pushes(operation_id,failed,created_at,devices,accepted)
  SELECT operation_id,1,0,0,0 FROM outbound_schedules WHERE state='needs_review';
-- The pass that looks for new failures runs every five minutes and reads both.
CREATE INDEX outbound_recipients_failed ON outbound_recipients(operation_id)
  WHERE state IN ('bounced','rejected','suppressed','failed');
CREATE INDEX outbound_schedules_held ON outbound_schedules(operation_id)
  WHERE state='needs_review';
