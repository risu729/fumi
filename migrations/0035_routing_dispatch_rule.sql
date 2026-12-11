-- The static rule that decided a source's ordinary routing, for the web client's list
-- (docs/web-client.md, "Outcome"). NULL when no rule did: a model decision, an owner's
-- claim, a hold before routing, the configuration's default, and every job written
-- before this column existed.
ALTER TABLE routing_dispatch_jobs ADD COLUMN rule_id TEXT;
