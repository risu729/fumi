-- List preview and verification code of each live mail for the owner's web client
-- (ADR 0011, docs/verification-codes.md). One row per email_routing original, built
-- from its current MIME extraction (manifest_key) by the extractor version that wrote
-- it. preview is NULL when that extraction's body object was missing. A reader uses a
-- row only while manifest_key still names the current extraction.
CREATE TABLE mail_previews (
  raw_key TEXT PRIMARY KEY,
  manifest_key TEXT NOT NULL,
  extractor_version INTEGER NOT NULL,
  preview TEXT,
  code_value TEXT,
  code_display TEXT,
  updated_at INTEGER NOT NULL,
  CHECK ((code_value IS NULL) = (code_display IS NULL)),
  CHECK (preview IS NOT NULL OR code_value IS NULL)
);
