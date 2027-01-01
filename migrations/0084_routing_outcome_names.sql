-- The names routing outcomes had before ADR 0017, rewritten to today's (#771): `review` is
-- `notify`, `hold` is `unknown`, and an `ignore` of the classifier that nothing allowed to
-- close the mail is `leave`. The Worker that runs while this applies reads both names, and
-- the next one reads only today's.

-- The newest rule set is in force and its digest fences dispatch (docs/routing-dispatch.md,
-- "The digests"), so it is never changed in place. A rule tool writes today's name only in
-- the rule it changes, and every rule that wakes the bot has been changed since. If the
-- newest set still holds an old name, this CHECK stops the whole migration: change each
-- such rule (`update_routing_rule`) and the fallback (`update_routing_settings`) first.
CREATE TABLE routing_outcome_names_guard (old_names INTEGER NOT NULL CHECK (old_names = 0));
INSERT INTO routing_outcome_names_guard
SELECT (SELECT COUNT(*) FROM routing_rules
    WHERE rule_set_id = (SELECT MAX(id) FROM routing_rule_sets) AND outcome = 'review')
  + (SELECT COUNT(*) FROM routing_rule_sets
    WHERE id = (SELECT MAX(id) FROM routing_rule_sets) AND fallback = 'review');
DROP TABLE routing_outcome_names_guard;

UPDATE routing_rules SET outcome = 'notify' WHERE outcome = 'review';
UPDATE routing_rule_sets SET fallback = 'notify' WHERE fallback = 'review';

-- The classifier's `ignore` closes a mail only with a sender note's reason (ADR 0017 item
-- 12) or as spam (ADR 0021).
UPDATE routing_classifications SET result_json = json_set(result_json, '$.outcome',
  CASE json_extract(result_json, '$.outcome')
    WHEN 'review' THEN 'notify' WHEN 'hold' THEN 'unknown' ELSE 'leave' END)
WHERE json_valid(result_json) AND (
  json_extract(result_json, '$.outcome') IN ('review', 'hold')
  OR (json_extract(result_json, '$.outcome') = 'ignore'
    AND COALESCE(json_extract(result_json, '$.evidenceCode'), '') <> 'model_spam'
    AND substr(COALESCE(json_extract(result_json, '$.evidenceCode'), ''), 1, 11) <> 'model_note_'));

-- Jobs written before migration 0048 have no outcome; readers derived it from the state and
-- code. The lists show the same outcome before and after, so their items are not marked:
-- the trigger of migration 0083 is dropped for this one update and created again unchanged.
DROP TRIGGER mail_list_item_job_update;
UPDATE routing_dispatch_jobs SET outcome = CASE
  WHEN state = 'held' THEN 'unknown'
  WHEN failure_code = 'static_rule' THEN 'ignore'
  ELSE 'leave' END
WHERE outcome IS NULL AND state IN ('held', 'ignored');
CREATE TRIGGER mail_list_item_job_update
AFTER UPDATE OF source_sha256, state, failure_code, rule_id, outcome, spam ON routing_dispatch_jobs
WHEN old.source_sha256 IS NOT new.source_sha256 OR old.state IS NOT new.state
  OR old.failure_code IS NOT new.failure_code OR old.rule_id IS NOT new.rule_id
  OR old.outcome IS NOT new.outcome OR old.spam IS NOT new.spam
BEGIN
  UPDATE mail_list_items SET revision = revision + 1, projection_version = 0
  WHERE raw_key = new.raw_key;
END;
