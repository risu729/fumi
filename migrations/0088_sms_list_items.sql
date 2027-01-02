-- mail_list_items also holds the sender and the line of an SMS (#788), so a change of them
-- marks its item as out of date, as the triggers of 0083 do for the other tables. The SMS
-- itself needs no trigger for its insertion: its archive_sources row makes the item.
CREATE TRIGGER mail_list_item_sms_update
AFTER UPDATE OF sender, line_number ON sms_messages
WHEN old.sender IS NOT new.sender OR old.line_number IS NOT new.line_number
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
