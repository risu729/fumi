-- Who last changed a draft, beside principal_id, which began it (ADR 0008, #786). NULL for one
-- that was not changed since this migration: its editor then reads as who began it.
-- A Worker older than 0077 inserts drafts by position and cannot create one any more.
ALTER TABLE outbound_drafts ADD COLUMN updated_by_principal_id TEXT;
