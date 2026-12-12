-- BIMI logos verified by fumi (ADR 0018, docs/bimi.md). A running Worker without these
-- tables never reads or writes them.
--
-- What held for each live mail when it was checked, never rewritten except a retry of a
-- temporary failure. `result` is `vmc`, `cmc` or `self_asserted` when a logo shows, else
-- the reason none does.
CREATE TABLE mail_bimi (
  -- archive_sources.raw_key of a live (email_routing) original.
  raw_key TEXT PRIMARY KEY,
  result TEXT NOT NULL,
  -- The From domain, and the domain whose `default._bimi` record applied (NULL: none).
  from_domain TEXT,
  record_domain TEXT,
  -- bimi_certificates.sha256 when a certificate was read (also when it failed a check).
  certificate_sha256 TEXT,
  -- Why the certificate did not count, for a self-asserted logo or none.
  certificate_failure TEXT,
  -- bimi_logos.sha256 when a logo shows.
  logo_sha256 TEXT,
  -- `good`, `revoked` or `unchecked` for a certificate that passed its other checks.
  revocation TEXT CHECK (revocation IN ('good', 'revoked', 'unchecked')),
  -- The DMARC facts used (JSON), NULL when the check stopped before DNS.
  dmarc_json TEXT,
  -- Milliseconds since the epoch.
  checked_at INTEGER NOT NULL,
  -- The CRLs' oldest thisUpdate (ISO 8601) when revocation is `good`.
  revocation_checked_at TEXT,
  -- 1 for live mail received before the check started, checked later with the DNS and
  -- certificates of that day (owner, 2026-12-12 04:42 UTC).
  after_receipt INTEGER NOT NULL DEFAULT 0 CHECK (after_receipt IN (0, 1)),
  -- Checks begun, counted before any DNS or fetch, so one that never ends (the isolate
  -- stopped) still counts; `check_failed` is retried only below a few attempts.
  attempts INTEGER NOT NULL DEFAULT 0,
  CHECK ((logo_sha256 IS NOT NULL) = (result IN ('vmc', 'cmc', 'self_asserted')))
);
CREATE INDEX mail_bimi_result ON mail_bimi(result, checked_at);

-- Each mark certificate read, keyed by its leaf's DER SHA-256 (hex), so a renewal adds a
-- row and older mail keeps what it was shown. `summary_json` is the summary fumi shows;
-- NULL while only a failing copy was read (a passing one later fills it, nothing else
-- changes a row).
CREATE TABLE bimi_certificates (
  sha256 TEXT PRIMARY KEY,
  pem TEXT NOT NULL,
  summary_json TEXT,
  created_at INTEGER NOT NULL
);

-- Logos drawn into PNG, keyed by the PNG's SHA-256 (hex).
CREATE TABLE bimi_logos (
  sha256 TEXT PRIMARY KEY,
  png BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

-- The DNS and fetch results per From domain (JSON), so mail of one domain is checked once a
-- day; separate from the per-mail records above.
CREATE TABLE bimi_domains (
  from_domain TEXT PRIMARY KEY,
  result_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Certificate revocation lists whose signature was checked, per address and issuer.
CREATE TABLE bimi_crls (
  url TEXT NOT NULL,
  issuer_sha256 TEXT NOT NULL,
  -- JSON array of revoked serial numbers in hex.
  serials_json TEXT NOT NULL,
  this_update TEXT NOT NULL,
  next_update TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (url, issuer_sha256)
);

-- When the check started: live mail received from then on is checked on arrival (and
-- retried by the scheduled pass); live mail received before it is checked by the
-- scheduled pass and marked `after_receipt`.
CREATE TABLE bimi_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  started_at TEXT NOT NULL,
  -- Set once no live mail received before started_at is left unchecked: the scheduled pass
  -- then stops looking for it.
  backfilled_at TEXT
);
INSERT INTO bimi_settings (id, started_at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
