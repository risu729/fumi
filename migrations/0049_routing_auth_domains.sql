-- The `authDomain` rule input of each live original (ADR 0017 item 9), read once from the
-- original's header so routing passes, the push step and rule usage do not read it again.
-- A row names the original's bytes: another SHA-256 is read anew. A running Worker
-- without this table never reads or writes it.
CREATE TABLE routing_auth_domains (
  raw_key TEXT PRIMARY KEY,
  raw_sha256 TEXT NOT NULL,
  -- The From domain Cloudflare's verdict authenticates, lowercase punycode, or '' for none.
  auth_domain TEXT NOT NULL,
  -- Milliseconds since the epoch.
  checked_at INTEGER NOT NULL
);
