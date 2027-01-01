-- The inbox list as one table (#769): what the list shows of each live mail and the
-- outcome and state of each SMS, so that reading a page joins nothing.
--
-- The values are computed in TypeScript (src/mail/mail-list-items.ts) from the tables
-- that own them. The triggers below only mark an item as out of date, whoever wrote, and
-- a reader brings marked items up to date before it reads. No value here is a source of
-- truth: `UPDATE mail_list_items SET projection_version=0` rebuilds them all.
--
-- A sign-in link is never copied here: its URL works once and is cleared when it expires.
CREATE TABLE mail_list_items (
  raw_key TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('email_routing', 'sms')),
  external_id TEXT NOT NULL,
  -- Raised by every trigger. An item is written only while it still holds the revision
  -- its values were read with.
  revision INTEGER NOT NULL DEFAULT 0,
  -- The version of the code that computed the values; 0 once a trigger has marked them.
  projection_version INTEGER NOT NULL DEFAULT 0,
  received_at TEXT,
  raw_state TEXT,
  raw_sha256 TEXT,
  -- 1 while fumi has read neither the mail's MIME nor its headers and still may.
  extracting INTEGER CHECK (extracting IN (0, 1)),
  subject TEXT,
  from_name TEXT,
  from_address TEXT,
  -- The first To address, and how many follow it.
  to_address TEXT,
  to_others INTEGER,
  envelope_from TEXT,
  preview TEXT,
  file_count INTEGER,
  code_value TEXT,
  code_display TEXT,
  code_expires_at INTEGER,
  code_lifetime_stated INTEGER,
  -- `mailOutcome` of the routing record (src/mail/mail-outcome.ts); NULL with none.
  outcome TEXT,
  outcome_by TEXT,
  outcome_rule TEXT,
  outcome_category TEXT,
  outcome_owner TEXT,
  outcome_reason TEXT,
  spam INTEGER NOT NULL DEFAULT 0 CHECK (spam IN (0, 1)),
  -- The decision of mail_states. `new` is not stored: it follows from the start time.
  stored_state TEXT,
  note TEXT,
  logo_sha256 TEXT
);
CREATE INDEX mail_list_items_order ON mail_list_items (
  source_kind, COALESCE(received_at, ''), external_id
);
CREATE INDEX mail_list_items_state ON mail_list_items (
  source_kind, stored_state, COALESCE(received_at, ''), external_id
);
CREATE INDEX mail_list_items_outcome ON mail_list_items (
  source_kind, outcome, COALESCE(received_at, ''), external_id
);
CREATE INDEX mail_list_items_projection ON mail_list_items (projection_version);

-- archive_sources. A migration that rebuilds that table drops these three with it and
-- must create them again. There is no foreign key: dropping the old table would empty
-- this one.
CREATE TRIGGER mail_list_item_source_insert AFTER INSERT ON archive_sources
WHEN new.source_kind IN ('email_routing', 'sms') BEGIN
  INSERT INTO mail_list_items (raw_key, source_kind, external_id, received_at)
  VALUES (new.raw_key, new.source_kind, new.external_id, new.received_at)
  ON CONFLICT (raw_key) DO UPDATE SET source_kind = excluded.source_kind,
    external_id = excluded.external_id, received_at = excluded.received_at,
    revision = revision + 1, projection_version = 0;
END;
CREATE TRIGGER mail_list_item_source_update
AFTER UPDATE OF received_at, raw_state, raw_sha256, receipt_snapshot ON archive_sources
WHEN old.received_at IS NOT new.received_at OR old.raw_state IS NOT new.raw_state
  OR old.raw_sha256 IS NOT new.raw_sha256 OR old.receipt_snapshot IS NOT new.receipt_snapshot
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_source_delete AFTER DELETE ON archive_sources BEGIN
  DELETE FROM mail_list_items WHERE raw_key = old.raw_key;
END;

-- mail_extractions.
CREATE TRIGGER mail_list_item_extraction_insert AFTER INSERT ON mail_extractions BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_extraction_update
AFTER UPDATE OF raw_sha256, status, metadata_json, attachments_json, manifest_key ON mail_extractions
WHEN old.raw_sha256 IS NOT new.raw_sha256 OR old.status IS NOT new.status
  OR old.metadata_json IS NOT new.metadata_json
  OR old.attachments_json IS NOT new.attachments_json
  OR old.manifest_key IS NOT new.manifest_key
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_extraction_delete AFTER DELETE ON mail_extractions BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = old.raw_key;
END;

-- mail_identity.
CREATE TRIGGER mail_list_item_identity_insert AFTER INSERT ON mail_identity BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_identity_update
AFTER UPDATE OF raw_sha256, identity_version, status, subject, from_address, to_json ON mail_identity
WHEN old.raw_sha256 IS NOT new.raw_sha256 OR old.identity_version IS NOT new.identity_version
  OR old.status IS NOT new.status OR old.subject IS NOT new.subject
  OR old.from_address IS NOT new.from_address OR old.to_json IS NOT new.to_json
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_identity_delete AFTER DELETE ON mail_identity BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = old.raw_key;
END;

-- mail_previews.
CREATE TRIGGER mail_list_item_preview_insert AFTER INSERT ON mail_previews BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_preview_update
AFTER UPDATE OF manifest_key, preview, code_value, code_display, code_expires_at, code_lifetime_stated ON mail_previews
WHEN old.manifest_key IS NOT new.manifest_key OR old.preview IS NOT new.preview
  OR old.code_value IS NOT new.code_value OR old.code_display IS NOT new.code_display
  OR old.code_expires_at IS NOT new.code_expires_at
  OR old.code_lifetime_stated IS NOT new.code_lifetime_stated
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_preview_delete AFTER DELETE ON mail_previews BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = old.raw_key;
END;

-- mail_states.
CREATE TRIGGER mail_list_item_state_insert AFTER INSERT ON mail_states BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_state_update
AFTER UPDATE OF state, note ON mail_states
WHEN old.state IS NOT new.state OR old.note IS NOT new.note
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_state_delete AFTER DELETE ON mail_states BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = old.raw_key;
END;

-- mail_bimi.
CREATE TRIGGER mail_list_item_bimi_insert AFTER INSERT ON mail_bimi BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_bimi_update
AFTER UPDATE OF logo_sha256 ON mail_bimi
WHEN old.logo_sha256 IS NOT new.logo_sha256
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_bimi_delete AFTER DELETE ON mail_bimi BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = old.raw_key;
END;

-- mail_smime.
CREATE TRIGGER mail_list_item_smime_insert AFTER INSERT ON mail_smime BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_smime_update
AFTER UPDATE OF result, signature_sha256 ON mail_smime
WHEN old.result IS NOT new.result OR old.signature_sha256 IS NOT new.signature_sha256
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_smime_delete AFTER DELETE ON mail_smime BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = old.raw_key;
END;

-- routing_dispatch_jobs.
CREATE TRIGGER mail_list_item_job_insert AFTER INSERT ON routing_dispatch_jobs BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_job_update
AFTER UPDATE OF source_sha256, state, failure_code, rule_id, outcome, spam ON routing_dispatch_jobs
WHEN old.source_sha256 IS NOT new.source_sha256 OR old.state IS NOT new.state
  OR old.failure_code IS NOT new.failure_code OR old.rule_id IS NOT new.rule_id
  OR old.outcome IS NOT new.outcome OR old.spam IS NOT new.spam
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_job_delete AFTER DELETE ON routing_dispatch_jobs BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = old.raw_key;
END;

-- routing_dispatch_outbox.
CREATE TRIGGER mail_list_item_lane_insert AFTER INSERT ON routing_dispatch_outbox BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_lane_update
AFTER UPDATE OF state, rule_id, payload_json ON routing_dispatch_outbox
WHEN old.state IS NOT new.state OR old.rule_id IS NOT new.rule_id
  OR old.payload_json IS NOT new.payload_json
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_lane_delete AFTER DELETE ON routing_dispatch_outbox BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = old.raw_key;
END;

-- processing_jobs: only whether the MIME extraction has failed for good.
CREATE TRIGGER mail_list_item_processing_update AFTER UPDATE OF state ON processing_jobs
WHEN (old.state = 'failed') <> (new.state = 'failed') BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_processing_insert AFTER INSERT ON processing_jobs
WHEN new.state = 'failed' BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
CREATE TRIGGER mail_list_item_processing_delete AFTER DELETE ON processing_jobs
WHEN old.state = 'failed' BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = old.raw_key;
END;

-- The mail and SMS already here. The scheduled pass computes their values.
INSERT INTO mail_list_items (raw_key, source_kind, external_id, received_at)
SELECT raw_key, source_kind, external_id, received_at FROM archive_sources
WHERE source_kind IN ('email_routing', 'sms');
