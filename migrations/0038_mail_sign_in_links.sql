-- Sign-in links the owner's web client shows beside a live mail
-- (docs/sign-in-links.md#in-the-web-client, ADR 0014 amendment of 2026-12-11). Rows are
-- short-lived: the scheduled pass clears the URLs at expires_at and deletes the row 15
-- minutes later (at expires_at when the mail states no lifetime). Readers apply the
-- same times, so nothing waits for the pass. A running Worker without this table never
-- reads or writes it.
CREATE TABLE mail_sign_in_links (
  raw_key TEXT PRIMARY KEY,
  -- The original the row was read from: a reader uses it only while it is the source's.
  raw_sha256 TEXT NOT NULL,
  -- The one link the strict rule offers, when fumi's own DKIM check verified the From
  -- domain and the signed To holds the address the mail was delivered to; NULL
  -- otherwise or once expired.
  link_url TEXT,
  link_host TEXT,
  -- The From domain fumi's own DKIM check verified, NULL when it verified none.
  domain TEXT,
  -- 1 when the parsed To holds the address the mail was delivered to.
  addressed INTEGER NOT NULL,
  -- The mail page's candidates, JSON [{url,host,label,words,offered}]; NULL once expired.
  candidates_json TEXT,
  -- The same candidates' hosts, labels and words without URLs, for the expired line.
  hosts_json TEXT NOT NULL,
  cross_device TEXT,
  -- Milliseconds since the epoch: receipt plus the stated lifetime, or plus 30 minutes.
  expires_at INTEGER NOT NULL,
  -- 1 when the mail states the lifetime: only then is the link shown as expired.
  lifetime_stated INTEGER NOT NULL,
  -- 1 while a DKIM key lookup failed or timed out: the Workflow step tries again.
  dkim_pending INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX mail_sign_in_links_expires_at ON mail_sign_in_links (expires_at);
