-- The model that must also decide to close a mail before the classifier's `ignore` closes
-- it (docs/routing-policy.md#second-model-before-closing). NULL asks no second model.
ALTER TABLE routing_policies ADD COLUMN close_check_model TEXT;
