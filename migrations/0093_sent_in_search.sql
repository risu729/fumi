-- The bodies of mail sent through fumi in the content index of all other messages (#802,
-- docs/sent-body-search.md), under the key of each send's input.json.
--
-- The running Worker reads the index only through archive_sources, which has no row for a send,
-- so it shows none of this, and it goes on with sent_search_chunks. A send that it indexes there
-- after this migration is found by the hourly repair of the next version. A later migration drops
-- those tables and outbound_operations.body_search_json.
CREATE UNIQUE INDEX outbound_operations_input ON outbound_operations (input_key);

-- The coverage counts include every send that is searched: the states are those of
-- SENT_STATES_SQL in src/shared/mail-record.ts. The triggers of migration 0081 read this view by
-- its name.
DROP VIEW mail_search_current;
CREATE VIEW mail_search_current AS
SELECT e.raw_key AS raw_key,
  (d.raw_key IS NOT NULL AND d.status='ready' AND d.manifest_key=e.manifest_key) AS indexed
FROM mail_extractions e CROSS JOIN archive_sources s ON s.raw_key=e.raw_key
LEFT JOIN mail_search_documents d ON d.raw_key=e.raw_key
WHERE e.status='complete' AND s.raw_state='present' AND e.raw_sha256=s.raw_sha256
UNION ALL
SELECT o.input_key AS raw_key,
  (d.raw_key IS NOT NULL AND d.status='ready' AND d.manifest_key='sent-v1') AS indexed
FROM outbound_operations o LEFT JOIN mail_search_documents d ON d.raw_key=o.input_key
WHERE o.state IN ('accepted','unknown','submitting');

CREATE TRIGGER mail_search_coverage_sent_insert AFTER INSERT ON outbound_operations BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=new.input_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=new.input_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=new.input_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=new.input_key);
END;
CREATE TRIGGER mail_search_coverage_sent_update AFTER UPDATE OF state ON outbound_operations
WHEN new.state IS NOT old.state BEGIN
  DELETE FROM mail_search_coverage WHERE raw_key=new.input_key
    AND indexed IS NOT (SELECT indexed FROM mail_search_current WHERE raw_key=new.input_key);
  INSERT INTO mail_search_coverage(raw_key,indexed)
    SELECT raw_key,indexed FROM mail_search_current WHERE raw_key=new.input_key
    AND NOT EXISTS (SELECT 1 FROM mail_search_coverage WHERE raw_key=new.input_key);
END;
-- Deleting a send removes its entry, so its body stops being searchable.
CREATE TRIGGER mail_search_sent_delete AFTER DELETE ON outbound_operations BEGIN
  DELETE FROM mail_search_chunks WHERE raw_key=old.input_key;
  DELETE FROM mail_search_documents WHERE raw_key=old.input_key;
  DELETE FROM mail_search_coverage WHERE raw_key=old.input_key;
END;

-- The sends indexed so far, with IDs by the time of the send (docs/content-search.md#order). What
-- has no visible text there, such as a send with HTML alone, gets no row in mail_search_documents
-- and is indexed by the repair.
INSERT INTO mail_search_chunks(id,raw_key,part,ordinal,text,sha256,original_sha256,representation,source_part)
  SELECT COALESCE((SELECT MAX(m.id)+1 FROM mail_search_chunks m
      WHERE m.id>=(o.created_at/1000)*1024 AND m.id<(o.created_at/1000+1)*1024),(o.created_at/1000)*1024)
      +ROW_NUMBER() OVER (PARTITION BY o.created_at/1000 ORDER BY o.created_at,o.operation_id,c.ordinal)-1,
    o.input_key,c.part,c.ordinal,c.text,c.sha256,c.sha256,'original_text',c.part
  FROM sent_search_chunks c JOIN outbound_operations o ON o.operation_id=c.operation_id
  WHERE json_extract(o.body_search_json,'$.status')='ready';
INSERT INTO mail_search_documents(raw_key,manifest_key,status,coverage_json)
  SELECT o.input_key,'sent-v1','ready',json_object('version','text-v3',
    'chunks',json_extract(o.body_search_json,'$.chunks'),
    'omitted',json_extract(o.body_search_json,'$.omitted'),
    'composed',json_extract(o.body_search_json,'$.composed'))
  FROM outbound_operations o
  WHERE json_extract(o.body_search_json,'$.status')='ready'
    AND EXISTS (SELECT 1 FROM sent_search_chunks c WHERE c.operation_id=o.operation_id AND c.ordinal=0
      AND trim(c.text,' '||char(9,10,13))!='');

INSERT INTO mail_search_coverage(raw_key,indexed)
  SELECT raw_key,indexed FROM mail_search_current v
  WHERE NOT EXISTS (SELECT 1 FROM mail_search_coverage c WHERE c.raw_key=v.raw_key);
