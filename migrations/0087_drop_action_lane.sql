-- The Worker of before (#806, migration 0086) neither reads nor writes the rows with the
-- lane `action`: what left fumi is in plugin_deliveries. The trigger only carried what a
-- still older Worker wrote, and the rows go with it, so that the outbox holds the offers to
-- owners alone.
DROP TRIGGER routing_dispatch_outbox_notified;
DELETE FROM routing_dispatch_outbox WHERE lane = 'action';
