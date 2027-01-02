-- Notifications become deliveries of the built-in plugin tayori-webhook (ADR 0032). Until now
-- each was the routing_dispatch_outbox row with the lane `action`. The next Worker neither
-- reads nor writes those rows; they stay only for the Worker that runs while this applies and
-- are dropped, with the trigger below, in the last step of #806.

-- What left fumi at least once. A row that did not belongs to a decision that is made again,
-- with its job. The Worker of before keeps writing its rows for a moment, so this trigger
-- carries each over, and it also copies those that are there.
CREATE TRIGGER routing_dispatch_outbox_notified AFTER UPDATE ON routing_dispatch_outbox
WHEN NEW.lane = 'action' AND NEW.attempts > 0
BEGIN
  INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,
    payload_json,request_sha256,state,failure_code,attempts,next_attempt_at,result_json,
    created_at,updated_at)
  SELECT NEW.operation_id,NEW.raw_key,NEW.source_sha256,'tayori-webhook',NEW.revision,
    CASE WHEN NEW.state IN ('ready','sending','retry') THEN NEW.payload_json END,
    NEW.request_sha256,
    CASE WHEN NEW.state IN ('ready','sending','retry') THEN 'pending'
      WHEN NEW.state IN ('handled','accepted') THEN 'handled'
      WHEN NEW.state IN ('not_applicable','revoked') THEN 'not_applicable'
      ELSE 'dead' END,
    -- No code while a try is under way, as in plugin_deliveries.
    CASE WHEN NEW.state IN ('sending','handled','accepted') THEN NULL
      WHEN NEW.state IN ('ready','retry') THEN 'retryable_error'
      WHEN NEW.state = 'uncertain' THEN 'outcome_uncertain'
      ELSE NEW.failure_code END,
    NEW.attempts,
    CASE WHEN NEW.state = 'sending' THEN NEW.lease_until ELSE NEW.next_attempt_at END,
    json_object(
      'category', json_extract(NEW.payload_json, '$.classification.category'),
      'urgent', json(CASE json_extract(NEW.payload_json, '$.classification.urgent')
        WHEN 1 THEN 'true' ELSE 'false' END),
      'evidenceCode', json_extract(NEW.payload_json, '$.classification.evidenceCode'),
      'ruleId', NEW.rule_id),
    NEW.created_at,NEW.updated_at
  WHERE TRUE
  ON CONFLICT(operation_id) DO UPDATE SET payload_json=excluded.payload_json,
    request_sha256=excluded.request_sha256,state=excluded.state,
    failure_code=excluded.failure_code,attempts=excluded.attempts,
    next_attempt_at=excluded.next_attempt_at,result_json=excluded.result_json,
    updated_at=excluded.updated_at
  WHERE plugin_deliveries.state='pending' AND plugin_deliveries.attempts<=excluded.attempts;
END;
UPDATE routing_dispatch_outbox SET updated_at=updated_at WHERE lane='action' AND attempts>0;

-- The lists show a mail's notification (migration 0083): the items whose delivery changes
-- are computed again. Not for the rows above, which say what the lists say already.
CREATE TRIGGER mail_list_item_delivery_insert AFTER INSERT ON plugin_deliveries
WHEN NEW.plugin_id='tayori-webhook' BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = NEW.raw_key;
END;
CREATE TRIGGER mail_list_item_delivery_update
AFTER UPDATE OF plugin_id, state, failure_code, result_json ON plugin_deliveries
WHEN 'tayori-webhook' IN (OLD.plugin_id, NEW.plugin_id) AND (OLD.plugin_id IS NOT NEW.plugin_id
  OR OLD.state IS NOT NEW.state OR OLD.failure_code IS NOT NEW.failure_code
  OR OLD.result_json IS NOT NEW.result_json)
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = NEW.raw_key;
END;
CREATE TRIGGER mail_list_item_delivery_delete AFTER DELETE ON plugin_deliveries
WHEN OLD.plugin_id='tayori-webhook' BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = OLD.raw_key;
END;
