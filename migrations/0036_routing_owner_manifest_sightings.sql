-- The last manifest each adopted owner returned that differs from its pinned copy
-- (ADR 0015). fumi pins new bytes only when two consecutive scheduled reads return
-- the same SHA-256, so a gradual owner deployment cannot flap the configuration. A row
-- is removed once the owner returns its pinned bytes again or the new bytes are pinned.
CREATE TABLE routing_owner_manifest_sightings (
  plugin_id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  seen_at INTEGER NOT NULL
);
