-- A rule's `push` (ADR 0017 item 16): new mail the rule decides is pushed to the owner's
-- devices, with any outcome (src/mail-push.ts). NULL leaves it out of the rule, as for
-- every rule written before this column, so the configuration hash of an existing rule
-- set does not change. A running Worker that does not know the column writes NULL.
-- mail_pushes.reason (migration 0046) gains `rule` for such a push.
ALTER TABLE routing_rules ADD COLUMN push INTEGER CHECK (push IN (0, 1));
