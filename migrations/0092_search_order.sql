-- The chunks of the content index get IDs by the time of their message (#802,
-- docs/content-search.md#order): its second times 1,024, plus a number within the second. The
-- search returns matches by descending ID, so the newest message comes first. The Worker gives
-- such IDs to mail (`insertChunk` in src/search/search-text.ts) and rebuilds the older entries.
-- This does the same for SMS, whose entries a trigger writes (migration 0090). OR IGNORE: if a
-- second ever holds more than its 1,024 chunks, the SMS is stored without that chunk.
DROP TRIGGER mail_search_sms_insert;
CREATE TRIGGER mail_search_sms_insert AFTER INSERT ON sms_messages BEGIN
  INSERT OR IGNORE INTO mail_search_chunks(id,raw_key,part,ordinal,text,sha256,original_sha256,representation,source_part)
    SELECT COALESCE((SELECT MAX(c.id)+1 FROM mail_search_chunks c
        WHERE c.id>=CAST(strftime('%s',new.received_at) AS INTEGER)*1024
          AND c.id<(CAST(strftime('%s',new.received_at) AS INTEGER)+1)*1024),
      CAST(strftime('%s',new.received_at) AS INTEGER)*1024)+n.ordinal,
      new.raw_key,'body',n.ordinal,substr(new.body,n.ordinal*3300+1,3500),new.raw_sha256,new.raw_sha256,'original_text','body'
    FROM (SELECT 0 AS ordinal UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4) n
    WHERE length(new.body)>CASE n.ordinal WHEN 0 THEN 0 ELSE n.ordinal*3300+200 END;
  INSERT INTO mail_search_documents(raw_key,manifest_key,status,coverage_json)
    VALUES(new.raw_key,'sms-v1','ready',json_object('version','sms-v1','omitted',json('[]'),
      'chunks',(SELECT COUNT(*) FROM mail_search_chunks WHERE raw_key=new.raw_key)));
END;

-- The SMS already here. No chunk has an ID of this form yet.
DELETE FROM mail_search_chunks WHERE raw_key IN (SELECT raw_key FROM sms_messages);
INSERT INTO mail_search_chunks(id,raw_key,part,ordinal,text,sha256,original_sha256,representation,source_part)
  SELECT CAST(strftime('%s',m.received_at) AS INTEGER)*1024
      +ROW_NUMBER() OVER (PARTITION BY strftime('%s',m.received_at) ORDER BY m.received_at,m.sms_id,n.ordinal)-1,
    m.raw_key,'body',n.ordinal,substr(m.body,n.ordinal*3300+1,3500),m.raw_sha256,m.raw_sha256,'original_text','body'
  FROM sms_messages m CROSS JOIN (SELECT 0 AS ordinal UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4) n
  WHERE length(m.body)>CASE n.ordinal WHEN 0 THEN 0 ELSE n.ordinal*3300+200 END;
