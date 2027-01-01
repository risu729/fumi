-- Drop the retired draft MCP Events tables now that Release 1 (PR #823, deployed on
-- 2026-12-31) removed all runtime code, scheduled delivery, and mail_events writes
-- (issue #790). Preserves archive_sources.notify_events for routing dispatch.
DROP TABLE IF EXISTS event_subscriptions;
DROP TABLE IF EXISTS event_callback_verifications;
DROP TABLE IF EXISTS mail_events;
