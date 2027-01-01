-- How many messages are extracted and how many of those are in the content index, for the
-- coverage that search_mail_content reports (docs/content-search.md#coverage-counts,
-- issue #770). Every search counted three whole tables for it before.
--
-- A later migration that rebuilds archive_sources, mail_extractions or
-- mail_search_documents must drop mail_search_current and the triggers below first, and
-- create them again after it.

-- Messages with a current extraction (CURRENT_EXTRACTION_SQL in src/shared/mail-record.ts),
-- and whether the index holds that extraction. This is what the counts must say.
CREATE VIEW mail_search_current AS
SELECT e.raw_key AS raw_key,
  (d.raw_key IS NOT NULL AND d.status='ready' AND d.manifest_key=e.manifest_key) AS indexed
FROM mail_extractions e CROSS JOIN archive_sources s ON s.raw_key=e.raw_key
LEFT JOIN mail_search_documents d ON d.raw_key=e.raw_key
WHERE e.status='complete' AND s.raw_state='present' AND e.raw_sha256=s.raw_sha256;

-- The same rows, stored. One row per message lets a trigger compare what was counted with
-- what is true now, so the result does not depend on the order in which triggers run.
CREATE TABLE mail_search_coverage (
  raw_key TEXT PRIMARY KEY,
  indexed INTEGER NOT NULL CHECK (indexed IN (0,1))
) WITHOUT ROWID;
INSERT INTO mail_search_coverage(raw_key,indexed) SELECT raw_key,indexed FROM mail_search_current;

CREATE TABLE mail_search_coverage_totals (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  extracted INTEGER NOT NULL,
  indexed INTEGER NOT NULL
);
INSERT INTO mail_search_coverage_totals(id,extracted,indexed)
  SELECT 1,COUNT(*),COALESCE(SUM(indexed),0) FROM mail_search_coverage;
CREATE TRIGGER mail_search_coverage_added AFTER INSERT ON mail_search_coverage BEGIN
  UPDATE mail_search_coverage_totals SET extracted=extracted+1,indexed=indexed+new.indexed;
END;
CREATE TRIGGER mail_search_coverage_removed AFTER DELETE ON mail_search_coverage BEGIN
  UPDATE mail_search_coverage_totals SET extracted=extracted-1,indexed=indexed-old.indexed;
END;

-- Each trigger below replaces the stored row of one message when it is no longer right.
CREATE TRIGGER mail_search_coverage_extraction_insert AFTER INSERT ON mail_extractions BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=new.raw_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=new.raw_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=new.raw_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=new.raw_key);
END;
CREATE TRIGGER mail_search_coverage_extraction_update AFTER UPDATE OF status,raw_sha256,manifest_key ON mail_extractions
WHEN new.status IS NOT old.status OR new.raw_sha256 IS NOT old.raw_sha256 OR new.manifest_key IS NOT old.manifest_key BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=new.raw_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=new.raw_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=new.raw_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=new.raw_key);
END;
CREATE TRIGGER mail_search_coverage_extraction_delete AFTER DELETE ON mail_extractions BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=old.raw_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=old.raw_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=old.raw_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=old.raw_key);
END;
CREATE TRIGGER mail_search_coverage_source_insert AFTER INSERT ON archive_sources BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=new.raw_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=new.raw_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=new.raw_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=new.raw_key);
END;
CREATE TRIGGER mail_search_coverage_source_update AFTER UPDATE OF raw_state,raw_sha256 ON archive_sources
WHEN new.raw_state IS NOT old.raw_state OR new.raw_sha256 IS NOT old.raw_sha256 BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=new.raw_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=new.raw_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=new.raw_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=new.raw_key);
END;
CREATE TRIGGER mail_search_coverage_source_delete AFTER DELETE ON archive_sources BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=old.raw_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=old.raw_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=old.raw_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=old.raw_key);
END;
CREATE TRIGGER mail_search_coverage_document_insert AFTER INSERT ON mail_search_documents BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=new.raw_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=new.raw_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=new.raw_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=new.raw_key);
END;
CREATE TRIGGER mail_search_coverage_document_update AFTER UPDATE OF status,manifest_key ON mail_search_documents
WHEN new.status IS NOT old.status OR new.manifest_key IS NOT old.manifest_key BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=new.raw_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=new.raw_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=new.raw_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=new.raw_key);
END;
CREATE TRIGGER mail_search_coverage_document_delete AFTER DELETE ON mail_search_documents BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=old.raw_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=old.raw_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=old.raw_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=old.raw_key);
END;
