-- Classifier results for SMS routed like mail (ADR 0010, amendment 2026-12-10). Same
-- shape as routing_classifications, whose raw_key must name an archive source; an SMS
-- original is a row of sms_messages instead.
CREATE TABLE sms_routing_classifications (
  raw_key TEXT NOT NULL REFERENCES sms_messages(raw_key) ON DELETE CASCADE,
  policy_sha256 TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  manifest_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','complete','held')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  failure_code TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (raw_key, policy_sha256)
);
