-- ADR 0030: a send from the web client waits a few seconds, so that it can be taken back
-- (src/outbound-schedule.ts). It is a scheduled send with undo=1, which goes whatever its
-- conversation did meanwhile. An older Worker would treat it as a scheduled one and hold a
-- reply; only this release writes such rows.
ALTER TABLE outbound_schedules ADD COLUMN undo INTEGER NOT NULL DEFAULT 0;

-- An edit of the draft stops what still waits to be sent from it. An approved schedule is
-- cancelled by that. A send by hand is held instead, which its sender is told (0066): they
-- believe that it went.
DROP TRIGGER outbound_schedule_edit;
CREATE TRIGGER outbound_schedule_edit AFTER UPDATE OF revision ON outbound_drafts
WHEN NEW.revision<>OLD.revision
BEGIN
  UPDATE outbound_schedules
    SET state=iif(undo=1,'needs_review','cancelled'),
      failure_code='draft_changed',updated_at=NEW.updated_at
    WHERE principal_id=OLD.principal_id AND draft_id=OLD.draft_id
      AND draft_revision=OLD.revision AND state='scheduled';
END;

-- A revision that the provider refused can be sent again, as one that was sent without a
-- schedule already could: its schedule no longer reserves it (0062). The operation still
-- names the draft. One refused because its time had passed goes back to needs_review.
CREATE TRIGGER outbound_schedule_rejected AFTER UPDATE OF state ON outbound_operations
WHEN NEW.state='rejected' AND OLD.state<>'rejected' AND NEW.failure_code IS NOT 'schedule_expired'
BEGIN
  UPDATE outbound_schedules SET draft_id=NULL,draft_revision=NULL
    WHERE operation_id=NEW.operation_id AND state='dispatched' AND draft_id IS NOT NULL;
END;
UPDATE outbound_schedules SET draft_id=NULL,draft_revision=NULL
  WHERE state='dispatched' AND draft_id IS NOT NULL AND operation_id IN (
    SELECT operation_id FROM outbound_operations
      WHERE state='rejected' AND failure_code IS NOT 'schedule_expired');
