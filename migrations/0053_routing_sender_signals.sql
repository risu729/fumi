-- The other sender signals routing reads from an original's header with its `authDomain`
-- (ADR 0021 decision 1): Cloudflare's DMARC result word ('' for none) and its spam score.
-- A row whose `dmarc` is NULL was written before them (or inserted by a Worker that does
-- not know them) and is read again when a signal is needed. A running Worker without
-- these columns names only its own: a new row leaves them NULL, while its upsert of an
-- existing row keeps them, which matters only if an original's bytes change during the
-- rollout (originals are immutable once routed).
ALTER TABLE routing_auth_domains ADD COLUMN dmarc TEXT;
ALTER TABLE routing_auth_domains ADD COLUMN spam_score INTEGER;
