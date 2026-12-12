-- An operator re-extraction of a complete mail (docs/processing-workflows.md#operator-re-extraction):
-- a `mime-v1` attempt with `keep_routing = 1` rebuilds the extraction and what is read
-- from it, but keeps the mail's routing as decided. Every attempt before this column
-- reads 0, the normal processing that routes. The running Worker never names the column,
-- so adding it changes nothing for it.
ALTER TABLE processing_jobs ADD COLUMN keep_routing INTEGER NOT NULL DEFAULT 0 CHECK (keep_routing IN (0, 1));
