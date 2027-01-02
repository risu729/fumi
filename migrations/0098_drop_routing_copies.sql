-- The Worker of before migration 0097 wrote and read a full copy of the rules, plugins and
-- sender notes of every set and policy. None runs or can be rolled back to any more, so its
-- views, the triggers and the copies go (#808). The views take their own triggers along.
DROP TRIGGER routing_rule_sets_end_versions;
DROP TRIGGER routing_policies_end_versions;
DROP VIEW routing_rules;
DROP VIEW routing_owners;
DROP VIEW routing_sender_notes;
DROP VIEW routing_sender_note_ignores;
DROP TABLE routing_sender_note_ignores_copies;
DROP TABLE routing_sender_notes_copies;
DROP TABLE routing_owners_copies;
DROP TABLE routing_rules_copies;
