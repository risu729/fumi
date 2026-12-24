-- When the classifier first held this mail or SMS, under this policy, for a reason that
-- spends none of its three attempts (docs/routing-policy.md#mail-the-classifier-cannot-judge).
-- An hour later it is notified as a failure. NULL while there was no such hold.
ALTER TABLE routing_classifications ADD COLUMN held_since INTEGER;
ALTER TABLE sms_routing_classifications ADD COLUMN held_since INTEGER;
