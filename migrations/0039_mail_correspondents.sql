-- The senders and To addresses the web client suggests while a From or To filter is
-- typed (docs/web-client.md#filters). Rebuildable from mail_extractions.metadata_json;
-- a running Worker without these tables reads and writes the same rows as before.
--
-- One row per address a mail names in its From header or its To header, lower-cased,
-- with the display name it gave (NULL when none). Header values are untrusted claims by
-- the sender: a row only says what a mail named, never who sent it.
CREATE TABLE mail_correspondents (
  raw_key TEXT NOT NULL,
  field TEXT NOT NULL CHECK (field IN ('from', 'to')),
  address TEXT NOT NULL,
  name TEXT,
  PRIMARY KEY (raw_key, field, address)
) WITHOUT ROWID;
-- Covers the suggestions' count by address, name included, without reading the table.
CREATE INDEX mail_correspondents_address ON mail_correspondents (field, address, name);
-- The extraction each mail's rows were read from, also for mail that names no address,
-- so that a scheduled pass reads every mail once and again only after a new extraction.
CREATE TABLE mail_correspondent_sources (
  raw_key TEXT PRIMARY KEY,
  manifest_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
