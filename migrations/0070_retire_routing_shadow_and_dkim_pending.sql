-- Drop the retired shadow routing tables (0 rows in production; all runtime code was
-- removed under ADR 0020) and add DEFAULT 0 to mail_sign_in_links.dkim_pending so the
-- new Worker can stop reading and writing the column before a follow-up migration drops
-- it without breaking the currently running Worker during deploy (issue #794).
DROP TABLE IF EXISTS routing_shadow_decisions;
DROP TABLE IF EXISTS routing_shadow_scan;

CREATE TABLE mail_sign_in_links_0070 (
  raw_key TEXT PRIMARY KEY,
  raw_sha256 TEXT NOT NULL,
  link_url TEXT,
  link_host TEXT,
  domain TEXT,
  addressed INTEGER NOT NULL,
  candidates_json TEXT,
  hosts_json TEXT NOT NULL,
  cross_device TEXT,
  expires_at INTEGER NOT NULL,
  lifetime_stated INTEGER NOT NULL,
  dkim_pending INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
INSERT INTO mail_sign_in_links_0070 (
  raw_key, raw_sha256, link_url, link_host, domain, addressed,
  candidates_json, hosts_json, cross_device, expires_at,
  lifetime_stated, dkim_pending, updated_at
)
SELECT
  raw_key, raw_sha256, link_url, link_host, domain, addressed,
  candidates_json, hosts_json, cross_device, expires_at,
  lifetime_stated, dkim_pending, updated_at
FROM mail_sign_in_links;
DROP TABLE mail_sign_in_links;
ALTER TABLE mail_sign_in_links_0070 RENAME TO mail_sign_in_links;
CREATE INDEX mail_sign_in_links_expires_at ON mail_sign_in_links (expires_at);
