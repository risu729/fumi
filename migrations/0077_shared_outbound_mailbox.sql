-- One mailbox (ADR 0008, amended 2026-12-31; #786): drafts, attachments, scheduled sends and
-- sent mail belong to the mailbox, whoever wrote or sent them. principal_id stays as the record
-- of who did, and still scopes idempotency keys. So the fences on a draft's revision, which
-- kept each principal's sends apart, hold for everybody: a draft ID is unique by itself.
-- A running Worker that still filters by principal finds the same rows as before.
DROP INDEX outbound_drafts_owner;
DROP INDEX outbound_operations_owner;
DROP INDEX outbound_operations_sent;
CREATE INDEX outbound_operations_sent ON outbound_operations (created_at, operation_id);
DROP INDEX outbound_operations_reply_parent;
CREATE INDEX outbound_operations_reply_parent ON outbound_operations (reply_parent_message_id)
  WHERE reply_parent_message_id IS NOT NULL;
DROP INDEX outbound_operations_draft;
CREATE INDEX outbound_operations_draft ON outbound_operations (draft_id, draft_revision)
  WHERE draft_id IS NOT NULL;
DROP INDEX outbound_schedules_owner;
DROP INDEX outbound_schedules_draft;
CREATE UNIQUE INDEX outbound_schedules_draft ON outbound_schedules (draft_id, draft_revision)
  WHERE draft_id IS NOT NULL AND state IN ('scheduled','dispatched');
-- What list_scheduled_sends reads, without walking every mail that was sent after its undo time.
CREATE INDEX outbound_schedules_open ON outbound_schedules (state)
  WHERE state IN ('scheduled','needs_review');

-- As in 0062, and new: one revision of a draft is not submitted at once twice either, under
-- two keys or by two principals. One that the provider refused can be sent again.
DROP TRIGGER outbound_schedule_reservation;
CREATE TRIGGER outbound_schedule_reservation BEFORE INSERT ON outbound_operations
WHEN EXISTS (
  SELECT 1 FROM outbound_schedules q WHERE q.principal_id=NEW.principal_id
    AND q.idempotency_key=NEW.idempotency_key AND q.operation_id<>NEW.operation_id
) OR (NEW.draft_id IS NOT NULL AND (EXISTS (
  SELECT 1 FROM outbound_schedules q WHERE q.draft_id=NEW.draft_id
    AND q.draft_revision=NEW.draft_revision
    AND q.state IN ('scheduled','dispatched') AND q.operation_id<>NEW.operation_id
) OR EXISTS (
  SELECT 1 FROM outbound_operations o WHERE o.draft_id=NEW.draft_id
    AND o.draft_revision=NEW.draft_revision AND o.state<>'rejected'
)))
BEGIN
  SELECT RAISE(IGNORE);
END;
DROP TRIGGER outbound_operation_reservation;
CREATE TRIGGER outbound_operation_reservation BEFORE INSERT ON outbound_schedules
WHEN EXISTS (
  SELECT 1 FROM outbound_operations o WHERE o.principal_id=NEW.principal_id
    AND o.idempotency_key=NEW.idempotency_key
) OR (NEW.draft_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM outbound_operations o WHERE o.draft_id=NEW.draft_id
    AND o.draft_revision=NEW.draft_revision AND o.state<>'rejected'
))
BEGIN
  SELECT RAISE(IGNORE);
END;

-- As in 0067, for a pending send of whoever scheduled it.
DROP TRIGGER outbound_schedule_edit;
CREATE TRIGGER outbound_schedule_edit AFTER UPDATE OF revision ON outbound_drafts
WHEN NEW.revision<>OLD.revision
BEGIN
  UPDATE outbound_schedules
    SET state=iif(undo=1,'needs_review','cancelled'),
      failure_code='draft_changed',updated_at=NEW.updated_at
    WHERE draft_id=OLD.draft_id AND draft_revision=OLD.revision AND state='scheduled';
END;
