-- The static rule that decided a source's ordinary routing, for the web client's list
-- (docs/web-client.md, "Outcome"). A notification keeps it on its lane, beside the
-- payload that was built under that rule; an outcome without a notification (ignored,
-- held) keeps it on the job. NULL when no rule decided: the classifier, an owner's
-- claim, a hold before routing, the configuration's default, and every row written
-- before these columns existed.
ALTER TABLE routing_dispatch_jobs ADD COLUMN rule_id TEXT;
ALTER TABLE routing_dispatch_outbox ADD COLUMN rule_id TEXT;
