-- The sender notes of each classifier policy (ADR 0017 items 11 and 12). A note is
-- administrator text the classifier reads only for mail it matches: by `authDomain`
-- (the From domain Cloudflare's verdict authenticates), From or To (for an SMS, its
-- sender or line number). Only a note matched by `authDomain` may allow `ignore`, with
-- the reason codes listed for it. Like the policy, notes are written with a new policy
-- and never changed; values are checked in code by the policy validator, so the CHECK
-- constraints here are structural only. A running Worker without these tables neither
-- reads nor copies notes, and no policy had notes before them.
CREATE TABLE routing_sender_notes (
  policy_id INTEGER NOT NULL REFERENCES routing_policies(id),
  position INTEGER NOT NULL CHECK (position >= 0),
  note_id TEXT NOT NULL,
  -- authDomain, from or to.
  match_field TEXT NOT NULL,
  -- Compared with the mail's value, lowercase.
  match_value TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (policy_id, position),
  UNIQUE (policy_id, note_id)
) WITHOUT ROWID;

-- The reason codes a note allows the classifier to `ignore` mail for, in order.
CREATE TABLE routing_sender_note_ignores (
  policy_id INTEGER NOT NULL,
  note_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  reason_code TEXT NOT NULL,
  PRIMARY KEY (policy_id, note_id, position),
  UNIQUE (policy_id, note_id, reason_code),
  FOREIGN KEY (policy_id, note_id) REFERENCES routing_sender_notes(policy_id, note_id)
) WITHOUT ROWID;
