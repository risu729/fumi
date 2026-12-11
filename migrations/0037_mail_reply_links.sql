-- Reply links for the conversation shown on the web client's mail page
-- (docs/web-client.md#conversation). Rebuildable from mail_extractions.metadata_json and
-- each sent operation's input.json; a running Worker without these tables or the column
-- reads and writes the same rows as before.
--
-- One row per Message-ID a mail names in its In-Reply-To or References header, parsed ID
-- by ID: the expression index of migration 0020 holds In-Reply-To as one raw string, so a
-- reply whose In-Reply-To names two IDs could not be found from either parent.
-- Rows stay when a mail's source goes missing or is extracted again: a reader uses a
-- mail's links only while mail_reply_link_sources.manifest_key names its current
-- extraction, as for mail_previews.
CREATE TABLE mail_reply_links (
  raw_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (raw_key, message_id)
) WITHOUT ROWID;
CREATE INDEX mail_reply_links_message_id ON mail_reply_links (message_id);
-- The extraction each mail's links were parsed from, also for mail that names no ID, so
-- that a scheduled pass reads every mail once and again only after a new extraction.
CREATE TABLE mail_reply_link_sources (
  raw_key TEXT PRIMARY KEY,
  manifest_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- The Message-ID a fumi-sent reply answers (its In-Reply-To), '' for a send that is not a
-- reply or whose input could not be verified, NULL until projected. A running Worker
-- without the column inserts NULL; the scheduled projection fills those rows.
ALTER TABLE outbound_operations ADD COLUMN reply_parent_message_id TEXT;
CREATE INDEX outbound_operations_reply_parent ON outbound_operations (
  reply_parent_message_id, principal_id
) WHERE reply_parent_message_id IS NOT NULL;
CREATE INDEX outbound_operations_reply_unprojected ON outbound_operations (created_at)
  WHERE reply_parent_message_id IS NULL;
