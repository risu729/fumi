-- Files downloaded from a mail's links (ADR 0023, migration 0056) are converted like its
-- attachments, as part `1000 + link_index` (0 to 63). SQLite cannot change a CHECK in
-- place, so the table is rebuilt with the same columns, index and triggers. The triggers
-- on mail_extractions name this table, so they are dropped before and created again
-- after; the table's own triggers are created after the copy, so copying the rows does
-- not clear any mail's search index.
DROP TRIGGER attachment_conversion_extraction_delete;
DROP TRIGGER attachment_conversion_extraction_update;

CREATE TABLE attachment_conversions_next (
  raw_key TEXT NOT NULL,
  part_index INTEGER NOT NULL CHECK(part_index BETWEEN 0 AND 31 OR part_index BETWEEN 1000 AND 1063),
  manifest_key TEXT NOT NULL,
  mime_sha256 TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  source_size INTEGER NOT NULL,
  source_mime TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  attempt_identity TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending','running','submitted','complete','blocked','unknown')),
  failure_code TEXT,
  representation TEXT,
  result_key TEXT,
  result_sha256 TEXT,
  result_size INTEGER,
  provenance_json TEXT,
  preprocessing_json TEXT,
  remote_item_id TEXT,
  password_checks INTEGER NOT NULL DEFAULT 0 CHECK(password_checks BETWEEN 0 AND 8),
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(raw_key,part_index),
  CHECK(state!='complete' OR (result_key IS NOT NULL AND result_sha256 IS NOT NULL AND provenance_json IS NOT NULL))
);
INSERT INTO attachment_conversions_next(raw_key,part_index,manifest_key,mime_sha256,source_key,source_sha256,source_size,source_mime,policy_hash,attempt_identity,state,failure_code,representation,result_key,result_sha256,result_size,provenance_json,preprocessing_json,remote_item_id,password_checks,lease_token,lease_until,next_attempt_at,updated_at)
SELECT raw_key,part_index,manifest_key,mime_sha256,source_key,source_sha256,source_size,source_mime,policy_hash,attempt_identity,state,failure_code,representation,result_key,result_sha256,result_size,provenance_json,preprocessing_json,remote_item_id,password_checks,lease_token,lease_until,next_attempt_at,updated_at
FROM attachment_conversions;
DROP TABLE attachment_conversions;
ALTER TABLE attachment_conversions_next RENAME TO attachment_conversions;

CREATE INDEX attachment_conversions_due ON attachment_conversions(state,next_attempt_at,raw_key);
CREATE TRIGGER attachment_conversion_insert AFTER INSERT ON attachment_conversions BEGIN
  DELETE FROM mail_search_chunks WHERE raw_key=new.raw_key;
  DELETE FROM mail_search_documents WHERE raw_key=new.raw_key;
END;
CREATE TRIGGER attachment_conversion_update AFTER UPDATE ON attachment_conversions
WHEN new.state IS NOT old.state OR new.failure_code IS NOT old.failure_code OR new.representation IS NOT old.representation OR new.result_sha256 IS NOT old.result_sha256 OR new.policy_hash IS NOT old.policy_hash BEGIN
  DELETE FROM mail_search_chunks WHERE raw_key=new.raw_key;
  DELETE FROM mail_search_documents WHERE raw_key=new.raw_key;
END;
CREATE TRIGGER attachment_conversion_extraction_delete AFTER DELETE ON mail_extractions BEGIN
  DELETE FROM attachment_conversions WHERE raw_key=old.raw_key;
END;
CREATE TRIGGER attachment_conversion_extraction_update AFTER UPDATE ON mail_extractions
WHEN new.status!='complete' OR new.manifest_key IS NOT old.manifest_key BEGIN
  DELETE FROM attachment_conversions WHERE raw_key=old.raw_key;
END;

-- Conversion discovery looks for fetched downloads.
CREATE INDEX mail_link_downloads_fetched ON mail_link_downloads (raw_key, link_index)
WHERE state = 'fetched';
