-- Case and acknowledgement context for the notification gate (migration 0012) was
-- never written by any system: production held 0 rows on 2026-12-12. The Worker
-- stopped reading it in fumi#415, so this migration only drops the empty table.
DROP TABLE routing_context;
