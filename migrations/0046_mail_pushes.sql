-- Web Push of a new live mail's verification code or sign-in link (ADR 0017 items 14 and
-- 15, src/mail-push.ts): one row per mail pushed, written before the push is sent, so a
-- mail is pushed at most once. No sender is stored, and the code or link only as
-- part of message_key's hash.
CREATE TABLE mail_pushes (
  raw_key TEXT PRIMARY KEY,
  -- code or sign_in_link.
  reason TEXT NOT NULL,
  -- SHA-256 (hex) of the Message-ID, the reason and the code or link: a copy of the same
  -- message delivered to another address is not pushed again. NULL without a Message-ID.
  message_key TEXT,
  -- Milliseconds since the epoch.
  created_at INTEGER NOT NULL,
  -- Subscriptions sent to and accepted by the push service; NULL until the send ends.
  devices INTEGER,
  accepted INTEGER
);
CREATE UNIQUE INDEX mail_pushes_message ON mail_pushes(message_key)
  WHERE message_key IS NOT NULL;
