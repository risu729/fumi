-- The inbox list reads mail and SMS with one statement (#788), so its indexes no longer start
-- with the kind. Newest first, a mail before an SMS of the same time, then by ID: read
-- backwards, `source_kind DESC` gives that order.
--
-- mail_list_items_order stays for the reads of one kind: SMS alone, and the count of mail
-- being read.
CREATE INDEX mail_list_items_time ON mail_list_items (
  COALESCE(received_at, ''), source_kind DESC, external_id
);
DROP INDEX mail_list_items_state;
CREATE INDEX mail_list_items_state ON mail_list_items (
  stored_state, COALESCE(received_at, ''), source_kind DESC, external_id
);
DROP INDEX mail_list_items_outcome;
CREATE INDEX mail_list_items_outcome ON mail_list_items (
  outcome, COALESCE(received_at, ''), source_kind DESC, external_id
);
