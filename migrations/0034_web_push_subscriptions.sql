-- Web Push subscriptions of the web client (ADR 0013, docs/web-client.md). One row per
-- browser subscription: the push service's endpoint URL and the two keys the browser
-- made for it. A push is encrypted to those keys and sent to that endpoint. A browser
-- that subscribes again under another principal moves its row to that principal.
CREATE TABLE web_push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX web_push_subscriptions_principal
  ON web_push_subscriptions (principal_id, created_at);
