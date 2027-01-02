-- The text of each SMS in the content index, beside that of mail, for search_mail_content
-- (docs/content-search.md#sms, issue #788). An SMS's text is in this database and never
-- changes, so triggers keep its entry and no scheduled pass looks for one that is missing. A
-- duplicate or malformed delivery has no row in `sms_messages`, so it gets no entry either.
--
-- The chunks are those of src/search/search-text.ts: 3,500 characters every 3,300. The ingest
-- route accepts at most 16 KiB, which five chunks hold. Their hash is the one of the stored
-- original (`raw_sha256`), which read_sms returns too.
CREATE TRIGGER mail_search_sms_insert AFTER INSERT ON sms_messages BEGIN
  INSERT INTO mail_search_chunks(raw_key,part,ordinal,text,sha256,original_sha256,representation,source_part)
    SELECT new.raw_key,'body',n.ordinal,substr(new.body,n.ordinal*3300+1,3500),new.raw_sha256,new.raw_sha256,'original_text','body'
    FROM (SELECT 0 AS ordinal UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4) n
    WHERE length(new.body)>CASE n.ordinal WHEN 0 THEN 0 ELSE n.ordinal*3300+200 END;
  INSERT INTO mail_search_documents(raw_key,manifest_key,status,coverage_json)
    VALUES(new.raw_key,'sms-v1','ready',json_object('version','sms-v1','omitted',json('[]'),
      'chunks',(SELECT COUNT(*) FROM mail_search_chunks WHERE raw_key=new.raw_key)));
END;
CREATE TRIGGER mail_search_sms_delete AFTER DELETE ON sms_messages BEGIN
  DELETE FROM mail_search_chunks WHERE raw_key=old.raw_key;
  DELETE FROM mail_search_documents WHERE raw_key=old.raw_key;
END;

-- The SMS stored before the trigger, oldest first: the search returns the newest entry first.
INSERT INTO mail_search_chunks(raw_key,part,ordinal,text,sha256,original_sha256,representation,source_part)
  SELECT m.raw_key,'body',n.ordinal,substr(m.body,n.ordinal*3300+1,3500),m.raw_sha256,m.raw_sha256,'original_text','body'
  FROM sms_messages m CROSS JOIN (SELECT 0 AS ordinal UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4) n
  WHERE length(m.body)>CASE n.ordinal WHEN 0 THEN 0 ELSE n.ordinal*3300+200 END
  ORDER BY m.received_at,m.sms_id,n.ordinal
  ON CONFLICT DO NOTHING;
INSERT INTO mail_search_documents(raw_key,manifest_key,status,coverage_json)
  SELECT m.raw_key,'sms-v1','ready',json_object('version','sms-v1','omitted',json('[]'),
    'chunks',(SELECT COUNT(*) FROM mail_search_chunks c WHERE c.raw_key=m.raw_key))
  FROM sms_messages m WHERE true ON CONFLICT DO NOTHING;
