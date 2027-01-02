-- What fumi read in a live mail that a rule, a manifest and the classifier may know of its
-- code and sign-in links (https://github.com/risu729/fumi/issues/809), beside the sender
-- signals of the same bytes. Never the code or a link's address. `has_code` is NULL until
-- they are read; a running Worker without these columns leaves them so, and they are read
-- again when one is needed.
ALTER TABLE routing_auth_domains ADD COLUMN has_code INTEGER;
ALTER TABLE routing_auth_domains ADD COLUMN has_sign_in_link INTEGER;
ALTER TABLE routing_auth_domains ADD COLUMN sign_in_link_host TEXT;
