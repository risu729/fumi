-- A notification destination is a webhook only, without granted fields (#799). Nothing
-- has read or written the columns and the table of the retired adapters since #862.
DROP TABLE routing_destination_fields;
ALTER TABLE routing_rule_sets DROP COLUMN destination_offer_url;
ALTER TABLE routing_rule_sets DROP COLUMN destination_status_url;
ALTER TABLE routing_rule_sets DROP COLUMN destination_service_ref;
