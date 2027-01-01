-- Move SMS into the source catalog (ADR 0010, #787): each sms_messages row gets its
-- archive_sources row, and its classifier answers join those of mail. sms_messages stays
-- as the side table with what only SMS has. Migration 0076 admitted the kind, and the
-- Worker of that release already keeps every mail query off it.

-- The Worker running while this is applied stores an SMS in sms_messages alone. Until the
-- new one is live, this gives such a row its source, which routing_classifications needs.
-- The next release drops it.
CREATE TRIGGER sms_message_source AFTER INSERT ON sms_messages BEGIN
  INSERT INTO archive_sources (
    source_kind, source_namespace, external_id, raw_key, receipt_key, received_at,
    raw_state, receipt_state, raw_sha256, observed_pass, observed_revision
  ) VALUES (
    'sms', 'sms-v1', substr(new.sms_id, 5), new.raw_key,
    replace(new.raw_key, '/raw.json', '/receipt.json'), new.received_at,
    'present', 'valid', new.raw_sha256, 0, 0
  ) ON CONFLICT DO NOTHING;
END;

INSERT INTO archive_sources (
  source_kind, source_namespace, external_id, raw_key, receipt_key, received_at,
  raw_state, receipt_state, raw_sha256, observed_pass, observed_revision
)
SELECT 'sms', 'sms-v1', substr(sms_id, 5), raw_key, replace(raw_key, '/raw.json', '/receipt.json'),
  received_at, 'present', 'valid', raw_sha256, 0, 0
FROM sms_messages WHERE true ORDER BY received_at, sms_id
ON CONFLICT DO NOTHING;

-- That Worker may still write an answer to the old table after this copy, so the next
-- release copies the newer rows again before it drops the table.
INSERT INTO routing_classifications (
  raw_key, policy_sha256, source_sha256, manifest_key, state, attempts, lease_token, lease_until,
  next_attempt_at, result_json, failure_code, updated_at, held_since
)
SELECT raw_key, policy_sha256, source_sha256, manifest_key, state, attempts, lease_token, lease_until,
  next_attempt_at, result_json, failure_code, updated_at, held_since
FROM sms_routing_classifications WHERE true
ON CONFLICT DO NOTHING;
