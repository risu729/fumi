-- Remote images of a live mail fetched at receipt (ADR 0019 decisions 2-4), one row per
-- image key the cleaned HTML names. The bytes of a stored image are in R2 under
-- `mail-images/<raw_key>/<image_key>`; the address is never stored. A row is written
-- once per key, so a retried step skips what it already did, and an image whose fetch at
-- receipt failed is not fetched again when the mail is opened. A running Worker without
-- this table never reads or writes it.
CREATE TABLE mail_remote_images (
  raw_key TEXT NOT NULL,
  -- The key of `/api/web/mail/<id>/image/<key>`: the first 128 bits of SHA-256 of the
  -- address, in hex (ADR 0016).
  image_key TEXT NOT NULL,
  -- `stored`, or why not: `http_404`, `not_an_image`, `too_large`, `mail_cap`…
  outcome TEXT NOT NULL,
  -- For `stored`: the type its first bytes show and its size in bytes.
  type TEXT,
  size INTEGER,
  -- Milliseconds since the epoch.
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (raw_key, image_key)
);
