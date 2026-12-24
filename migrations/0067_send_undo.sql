-- ADR 0030: a send from the web client waits a few seconds, so that it can be taken back
-- (src/outbound-schedule.ts). It is a scheduled send with undo=1, which goes whatever its
-- conversation did meanwhile. An older Worker would treat it as a scheduled one and hold a
-- reply; only this release writes such rows.
ALTER TABLE outbound_schedules ADD COLUMN undo INTEGER NOT NULL DEFAULT 0;
