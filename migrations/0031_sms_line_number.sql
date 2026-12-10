-- The owner's number of the line an SMS arrived on (ADR 0010, amendment 2026-12-10).
-- Set at ingest from the private SMS_INGEST_CONFIG map of (device, SIM index) to number,
-- because the phone does not report it; null when that SIM has no configured number.
-- Kept per row, so changing the map (a SIM swapped abroad) never renumbers older SMS.
ALTER TABLE sms_messages ADD COLUMN line_number TEXT;
CREATE INDEX sms_messages_line ON sms_messages (line_number, received_at, sms_id);
