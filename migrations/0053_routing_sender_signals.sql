-- The other sender signals routing reads from an original's header with its `authDomain`
-- (ADR 0021 decision 1): Cloudflare's DMARC result word ('' for none) and its spam score.
-- A row whose `dmarc` is NULL was written before them (or by a Worker that does not know
-- them) and is read again when a signal is needed. A running Worker without these columns
-- writes only the columns it names, which leaves them NULL.
ALTER TABLE routing_auth_domains ADD COLUMN dmarc TEXT;
ALTER TABLE routing_auth_domains ADD COLUMN spam_score INTEGER;
