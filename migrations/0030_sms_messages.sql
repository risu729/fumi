-- SMS from the owner's phone (ADR 0010). One row per signed sms:received webhook for the
-- kept line. The original body stays in R2 at raw_key (sms/<day>/<uuid>/raw.json); the
-- phone repeats the envelope id on every retry, so (device_id, envelope_id) is unique.
-- message_id is the gateway's content-derived id and is only a column. Times are
-- ISO 8601: device_received_at as the phone sent it, received_at in UTC when fumi
-- stored the body.
CREATE TABLE sms_messages (
  sms_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  envelope_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT,
  sim_number INTEGER,
  body TEXT NOT NULL,
  device_received_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  raw_key TEXT NOT NULL UNIQUE,
  raw_sha256 TEXT NOT NULL,
  UNIQUE (device_id, envelope_id)
);
CREATE INDEX sms_messages_received ON sms_messages (received_at, sms_id);
