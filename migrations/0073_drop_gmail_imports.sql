-- Drop the retired Gmail API/connector import tables now that Release 1
-- (PR #826, deployed on 2027-01-01) removed all runtime code and health queries
-- (issue #792). Preserves gmail_messages for historical Gmail provenance.
DROP TABLE IF EXISTS gmail_import_items;
DROP TABLE IF EXISTS gmail_imports;
