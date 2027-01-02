-- Whether a live mail answers one sent from fumi, from the authenticated domain that one was
-- sent to (https://github.com/risu729/fumi/issues/815), beside the sender signals of the same
-- bytes. NULL until it is needed, and for a mail that names no earlier mail or has no
-- authenticated domain.
ALTER TABLE routing_auth_domains ADD COLUMN answers_sent_mail INTEGER;
