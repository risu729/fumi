-- Drop the retired Managed AI Search triggers and tables now that Release 1
-- (PR #824, deployed on 2026-12-31) removed all runtime code and bindings
-- (issue #800). Drop triggers on mail_extractions before dropping the target table.
DROP TRIGGER IF EXISTS managed_mail_extraction_delete;
DROP TRIGGER IF EXISTS managed_mail_extraction_update;
DROP TABLE IF EXISTS managed_mail_documents;
DROP TABLE IF EXISTS managed_mail_calls;
