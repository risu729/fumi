-- When a mail's verification code stops working (docs/verification-codes.md#expiry):
-- code_expires_at is epoch milliseconds, receipt plus the lifetime the mail states or
-- plus 30 minutes, and code_lifetime_stated is 1 when the mail stated it. Both are NULL
-- on rows without a code and on rows built before this migration, whose readers take
-- receipt plus 30 minutes. The running Worker does not write them, and readers ignore
-- them until the new version is live.
ALTER TABLE mail_previews ADD COLUMN code_expires_at INTEGER;
ALTER TABLE mail_previews ADD COLUMN code_lifetime_stated INTEGER;
