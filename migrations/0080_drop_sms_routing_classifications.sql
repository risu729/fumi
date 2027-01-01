-- Last step of moving SMS into the source catalog (#787): drop the copied table of 0032
-- and the trigger of 0078. The Worker running since 0078 uses neither.
-- The Worker before it could write an answer to the old table after 0078 had copied it,
-- so a row that is only there is copied first. Of two rows for one SMS, a finished answer
-- beats an unfinished one, and the newer one wins otherwise.
INSERT INTO routing_classifications (
  raw_key, policy_sha256, source_sha256, manifest_key, state, attempts, lease_token, lease_until,
  next_attempt_at, result_json, failure_code, updated_at, held_since
)
SELECT raw_key, policy_sha256, source_sha256, manifest_key, state, attempts, lease_token, lease_until,
  next_attempt_at, result_json, failure_code, updated_at, held_since
FROM sms_routing_classifications WHERE true
ON CONFLICT (raw_key, policy_sha256) DO UPDATE SET
  source_sha256=excluded.source_sha256, manifest_key=excluded.manifest_key, state=excluded.state,
  attempts=excluded.attempts, lease_token=excluded.lease_token, lease_until=excluded.lease_until,
  next_attempt_at=excluded.next_attempt_at, result_json=excluded.result_json,
  failure_code=excluded.failure_code, updated_at=excluded.updated_at, held_since=excluded.held_since
WHERE (excluded.state = 'complete') > (routing_classifications.state = 'complete')
  OR ((excluded.state = 'complete') = (routing_classifications.state = 'complete')
    AND excluded.updated_at > routing_classifications.updated_at);

DROP TABLE sms_routing_classifications;
DROP TRIGGER sms_message_source;
