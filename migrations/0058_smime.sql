-- S/MIME signature checks (ADR 0024, docs/smime.md): one record per checked original,
-- live or imported, kept as it held when checked.
CREATE TABLE mail_smime (
  -- archive_sources.raw_key.
  raw_key TEXT PRIMARY KEY,
  -- `signed`, `address_mismatch`, `revoked`, `expired`, `untrusted`, `weak_algorithm`,
  -- `bad_signature`, `content_changed`, `bad_structure`, `not_signed` or `check_failed`.
  result TEXT NOT NULL,
  -- The SHA-256 of the signature part's decoded bytes: the attachment it hides.
  signature_sha256 TEXT,
  -- The signer certificate's facts (JSON), when it was found.
  signer_json TEXT,
  -- `signingTime` as the sender wrote it (ISO 8601).
  signed_at TEXT,
  -- `good`, `revoked` or `unchecked` once the path passed.
  revocation TEXT CHECK (revocation IN ('good', 'revoked', 'unchecked')),
  -- The oldest CRL's thisUpdate (ISO 8601) when revocation is `good`.
  revocation_checked_at TEXT,
  -- 1 when a CRL could not be had for now: the scheduled pass checks again.
  revocation_retry INTEGER NOT NULL DEFAULT 0 CHECK (revocation_retry IN (0, 1)),
  -- 1 when a certificate of the path was revoked after receipt for key compromise.
  key_compromise_later INTEGER NOT NULL DEFAULT 0 CHECK (key_compromise_later IN (0, 1)),
  -- Milliseconds since the epoch.
  checked_at INTEGER NOT NULL,
  -- 1 for mail in the archive before the check started, checked by the scheduled pass.
  after_receipt INTEGER NOT NULL DEFAULT 0 CHECK (after_receipt IN (0, 1)),
  -- Checks begun, counted before the work, so one that never ends still counts.
  attempts INTEGER NOT NULL DEFAULT 0
);

-- CRLs read for S/MIME, checked against their issuer, kept until their nextUpdate.
CREATE TABLE smime_crls (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL,
  issuer_sha256 TEXT NOT NULL,
  this_update TEXT NOT NULL,
  next_update TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  UNIQUE (url, issuer_sha256)
);

-- The revoked serials of a kept CRL, with when and why.
CREATE TABLE smime_crl_entries (
  crl_id INTEGER NOT NULL,
  -- Serial number in lowercase hex, as the certificate encodes it.
  serial TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  -- RFC 5280 CRLReason code; NULL without one.
  reason INTEGER,
  PRIMARY KEY (crl_id, serial)
) WITHOUT ROWID;

-- When the check started: mail received from then on is checked on arrival; mail
-- received before it, live or imported, by the scheduled pass (owner, 2026-12-18 16:56
-- UTC), marked `after_receipt`.
CREATE TABLE smime_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  started_at TEXT NOT NULL,
  backfilled_at TEXT
);
INSERT INTO smime_settings (id, started_at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
