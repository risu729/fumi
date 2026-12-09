-- Pending attachment uploads (create_attachment_upload, ADR 0009). A row holds only
-- the SHA-256 of its single-use upload token. A verified PUT moves it into
-- outbound_attachments in one batch; the scheduled cleanup deletes expired rows and any
-- R2 object they left.
CREATE TABLE outbound_uploads (
  attachment_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  token_sha256 TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX outbound_uploads_owner ON outbound_uploads (principal_id, expires_at);
CREATE INDEX outbound_uploads_expiry ON outbound_uploads (expires_at);
