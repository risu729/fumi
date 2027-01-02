-- The former index of sent mail (#931). Since 0093 sends are in mail_search_chunks, and the
-- running Worker neither reads nor writes any of this. The last two indexes served scheduled
-- steps that were removed earlier.
DROP TRIGGER sent_search_operation_delete;
DROP TRIGGER sent_search_chunk_insert;
DROP TRIGGER sent_search_chunk_delete;
DROP TABLE sent_search_fts;
DROP TABLE sent_search_chunks;
DROP INDEX outbound_operations_body_unindexed;
ALTER TABLE outbound_operations DROP COLUMN body_search_json;
DROP INDEX outbound_operations_unprojected;
DROP INDEX outbound_operations_reply_unprojected;
