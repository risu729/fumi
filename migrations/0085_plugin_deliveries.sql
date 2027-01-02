-- What fumi gives to plugins (ADR 0032, src/plugins/): one row per source and plugin, built
-- in or external. Takes over from mail_observer_copies (0069) and mail_pushes (0046).
CREATE TABLE plugin_deliveries (
  -- SHA-256 (hex) of the source's key and the lane `observer:<plugin_id>`; for a row that
  -- came from mail_pushes, `mail_pushes:<raw_key>`.
  operation_id TEXT PRIMARY KEY,
  raw_key TEXT NOT NULL,
  -- The original the delivery was made from.
  raw_sha256 TEXT,
  plugin_id TEXT NOT NULL,
  -- The rule set that asked for it.
  rule_set_id INTEGER,
  -- The offer fields in the payload of an external plugin.
  grant_fields_json TEXT,
  -- The body, the same for every try. Only while it may be sent again, so mail text stays
  -- here no longer; NULL from the start for a delivery that is never retried.
  payload_json TEXT,
  request_sha256 TEXT,
  -- What the plugin delivers once for several sources, as copies of one message: a hash.
  dedupe_key TEXT,
  -- pending, then handled, not_applicable, rejected or dead.
  state TEXT NOT NULL,
  failure_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  -- Milliseconds since the epoch. Set when a try starts, so it also keeps a second Worker
  -- from making the same try.
  next_attempt_at INTEGER NOT NULL,
  -- Facts of the delivery without mail content, such as the devices a push went to.
  result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (raw_key, plugin_id),
  CHECK (state = 'pending' OR payload_json IS NULL)
);
CREATE INDEX plugin_deliveries_due ON plugin_deliveries(next_attempt_at)
  WHERE state = 'pending';
CREATE UNIQUE INDEX plugin_deliveries_dedupe ON plugin_deliveries(plugin_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,
  grant_fields_json,payload_json,request_sha256,state,failure_code,attempts,next_attempt_at,
  created_at,updated_at)
SELECT operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,grant_fields_json,payload_json,
  request_sha256,state,failure_code,attempts,next_attempt_at,created_at,updated_at
FROM mail_observer_copies;

INSERT INTO plugin_deliveries(operation_id,raw_key,plugin_id,dedupe_key,state,attempts,
  next_attempt_at,result_json,created_at,updated_at)
SELECT 'mail_pushes:'||raw_key,raw_key,'web-push',message_key,
  CASE WHEN devices IS NULL THEN 'pending' WHEN devices=0 THEN 'not_applicable'
    WHEN accepted=0 THEN 'rejected' ELSE 'handled' END,
  1,created_at+300000,json_object('reason',reason,'devices',devices,'accepted',accepted),
  created_at,created_at
FROM mail_pushes;

-- The Worker that runs until the next one is deployed, and after a rollback, knows only the
-- old tables. Until they are dropped, each side's rows are written to the other, so neither
-- delivers again what the other delivered and no mail text is left behind.
CREATE TRIGGER mail_observer_copies_inserted AFTER INSERT ON mail_observer_copies
WHEN NOT EXISTS(SELECT 1 FROM plugin_deliveries d
  WHERE d.raw_key=NEW.raw_key AND d.plugin_id=NEW.plugin_id)
BEGIN
  INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,
    grant_fields_json,payload_json,request_sha256,state,failure_code,attempts,next_attempt_at,
    created_at,updated_at)
  VALUES(NEW.operation_id,NEW.raw_key,NEW.raw_sha256,NEW.plugin_id,NEW.rule_set_id,
    NEW.grant_fields_json,NEW.payload_json,NEW.request_sha256,NEW.state,NEW.failure_code,
    NEW.attempts,NEW.next_attempt_at,NEW.created_at,NEW.updated_at);
END;
CREATE TRIGGER mail_observer_copies_updated AFTER UPDATE ON mail_observer_copies
BEGIN
  UPDATE plugin_deliveries SET payload_json=NEW.payload_json,state=NEW.state,
    failure_code=NEW.failure_code,attempts=NEW.attempts,next_attempt_at=NEW.next_attempt_at,
    updated_at=NEW.updated_at
  WHERE operation_id=NEW.operation_id AND (state,attempts,next_attempt_at,updated_at,failure_code)
    IS NOT (NEW.state,NEW.attempts,NEW.next_attempt_at,NEW.updated_at,NEW.failure_code);
END;
CREATE TRIGGER mail_observer_copies_deleted AFTER DELETE ON mail_observer_copies
BEGIN
  DELETE FROM plugin_deliveries WHERE operation_id=OLD.operation_id;
END;
CREATE TRIGGER mail_pushes_inserted AFTER INSERT ON mail_pushes
WHEN NOT EXISTS(SELECT 1 FROM plugin_deliveries d WHERE d.plugin_id='web-push'
  AND (d.raw_key=NEW.raw_key OR d.dedupe_key=NEW.message_key))
BEGIN
  INSERT INTO plugin_deliveries(operation_id,raw_key,plugin_id,dedupe_key,state,attempts,
    next_attempt_at,result_json,created_at,updated_at)
  VALUES('mail_pushes:'||NEW.raw_key,NEW.raw_key,'web-push',NEW.message_key,'pending',1,
    NEW.created_at+300000,json_object('reason',NEW.reason),NEW.created_at,NEW.created_at);
END;
CREATE TRIGGER mail_pushes_updated AFTER UPDATE ON mail_pushes
WHEN NEW.devices IS NOT NULL
BEGIN
  UPDATE plugin_deliveries SET
    state=CASE WHEN NEW.devices=0 THEN 'not_applicable' WHEN NEW.accepted=0 THEN 'rejected'
      ELSE 'handled' END,
    result_json=json_object('reason',NEW.reason,'devices',NEW.devices,'accepted',NEW.accepted)
  WHERE raw_key=NEW.raw_key AND plugin_id='web-push' AND state='pending';
END;

CREATE TRIGGER plugin_deliveries_inserted AFTER INSERT ON plugin_deliveries
WHEN NEW.plugin_id<>'web-push' AND NEW.grant_fields_json IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM mail_observer_copies c
    WHERE c.raw_key=NEW.raw_key AND c.plugin_id=NEW.plugin_id)
BEGIN
  INSERT INTO mail_observer_copies(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,
    grant_fields_json,payload_json,request_sha256,state,failure_code,attempts,next_attempt_at,
    created_at,updated_at)
  VALUES(NEW.operation_id,NEW.raw_key,NEW.raw_sha256,NEW.plugin_id,NEW.rule_set_id,
    NEW.grant_fields_json,NEW.payload_json,NEW.request_sha256,NEW.state,NEW.failure_code,
    NEW.attempts,NEW.next_attempt_at,NEW.created_at,NEW.updated_at);
END;
CREATE TRIGGER plugin_deliveries_pushed AFTER INSERT ON plugin_deliveries
WHEN NEW.plugin_id='web-push' AND NOT EXISTS(SELECT 1 FROM mail_pushes p
  WHERE p.raw_key=NEW.raw_key OR p.message_key=NEW.dedupe_key)
BEGIN
  INSERT INTO mail_pushes(raw_key,reason,message_key,created_at)
  VALUES(NEW.raw_key,json_extract(NEW.result_json,'$.reason'),NEW.dedupe_key,NEW.created_at);
END;
CREATE TRIGGER plugin_deliveries_updated AFTER UPDATE ON plugin_deliveries
BEGIN
  UPDATE mail_observer_copies SET payload_json=NEW.payload_json,state=NEW.state,
    failure_code=NEW.failure_code,attempts=NEW.attempts,next_attempt_at=NEW.next_attempt_at,
    updated_at=NEW.updated_at
  WHERE operation_id=NEW.operation_id AND (state,attempts,next_attempt_at,updated_at,failure_code)
    IS NOT (NEW.state,NEW.attempts,NEW.next_attempt_at,NEW.updated_at,NEW.failure_code);
END;
CREATE TRIGGER plugin_deliveries_deleted AFTER DELETE ON plugin_deliveries
BEGIN
  DELETE FROM mail_observer_copies WHERE operation_id=OLD.operation_id;
END;
