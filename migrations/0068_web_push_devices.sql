-- The settings screen lists each device that gets notifications and can remove one
-- (docs/web-client.md, "Notifications"). An earlier Worker writes neither.
-- The device in words, as its browser gave them ("Pixel 8, Chrome"); NULL for a row of
-- before this, until that browser opens fumi again.
ALTER TABLE web_push_subscriptions ADD COLUMN name TEXT;

-- Devices that were removed. A browser whose subscription is not stored subscribes again as
-- it opens fumi; one that is listed here stays off until the owner turns it on there. For the
-- principal that removed it alone: another one's device is not its to put off.
CREATE TABLE web_push_removed (
  endpoint_sha256 TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  removed_at INTEGER NOT NULL,
  PRIMARY KEY (endpoint_sha256, principal_id)
);
