-- Drop the obsolete mail_sign_in_links.dkim_pending column now that Release 1
-- (PR #822, deployed on 2026-12-31) stopped reading and writing it (issue #794).
ALTER TABLE mail_sign_in_links DROP COLUMN dkim_pending;
