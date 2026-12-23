-- Unused attachment downloads (create_attachment_download, ADR 0028). A row holds only
-- the SHA-256 of its single-use token. The GET that presents the token deletes the row
-- before it reads the file; creating a download deletes the expired rows.
CREATE TABLE attachment_downloads (
  download_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  token_sha256 TEXT NOT NULL,
  message_id TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
