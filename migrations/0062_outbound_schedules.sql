-- ADR 0025. A scheduled message is private until claim. Older Workers list even
-- prepared operations as Sent, and can resume a prepared operation on a retry.
CREATE TABLE outbound_schedules (
  operation_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  input_key TEXT,
  reply_hash TEXT,
  draft_id TEXT,
  draft_revision INTEGER,
  send_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('scheduled','cancelled','needs_review','dispatched')),
  failure_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (principal_id, idempotency_key),
  CHECK ((draft_id IS NULL) = (draft_revision IS NULL)),
  CHECK (state <> 'scheduled' OR input_key IS NOT NULL)
);
CREATE INDEX outbound_schedules_due ON outbound_schedules(next_attempt_at, send_at)
  WHERE state='scheduled';
CREATE INDEX outbound_schedules_owner ON outbound_schedules(principal_id)
  WHERE state IN ('scheduled','needs_review');
CREATE UNIQUE INDEX outbound_schedules_draft ON outbound_schedules(principal_id, draft_id, draft_revision)
  WHERE draft_id IS NOT NULL AND state IN ('scheduled','dispatched');
CREATE INDEX outbound_schedules_cleanup ON outbound_schedules(updated_at)
  WHERE input_key IS NOT NULL AND state IN ('cancelled','needs_review');
CREATE INDEX outbound_operations_draft ON outbound_operations(principal_id,draft_id,draft_revision)
  WHERE draft_id IS NOT NULL;

-- Also fence writes by an older Worker during a rollout or rollback. Every key
-- stays reserved after cancellation. Only the schedule's own operation can claim
-- it. A draft revision cannot have both an immediate and a scheduled submission.
CREATE TRIGGER outbound_schedule_reservation BEFORE INSERT ON outbound_operations
WHEN EXISTS (
  SELECT 1 FROM outbound_schedules q WHERE q.principal_id=NEW.principal_id
    AND q.idempotency_key=NEW.idempotency_key AND q.operation_id<>NEW.operation_id
) OR (NEW.draft_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM outbound_schedules q WHERE q.principal_id=NEW.principal_id
    AND q.draft_id=NEW.draft_id AND q.draft_revision=NEW.draft_revision
    AND q.state IN ('scheduled','dispatched') AND q.operation_id<>NEW.operation_id
))
BEGIN
  SELECT RAISE(IGNORE);
END;
CREATE TRIGGER outbound_operation_reservation BEFORE INSERT ON outbound_schedules
WHEN EXISTS (
  SELECT 1 FROM outbound_operations o WHERE o.principal_id=NEW.principal_id
    AND o.idempotency_key=NEW.idempotency_key
) OR (NEW.draft_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM outbound_operations o WHERE o.principal_id=NEW.principal_id
    AND o.draft_id=NEW.draft_id AND o.draft_revision=NEW.draft_revision
    AND o.state<>'rejected'
))
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Keep the draft table's positional INSERT compatible with older Workers.
CREATE TRIGGER outbound_schedule_edit AFTER UPDATE OF revision ON outbound_drafts
WHEN NEW.revision<>OLD.revision
BEGIN
  UPDATE outbound_schedules
    SET state='cancelled',failure_code='draft_changed',updated_at=NEW.updated_at
    WHERE principal_id=OLD.principal_id AND draft_id=OLD.draft_id
      AND draft_revision=OLD.revision AND state='scheduled';
END;
