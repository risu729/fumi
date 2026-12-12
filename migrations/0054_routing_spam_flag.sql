-- The spam flag (ADR 0021 decisions 2, 4 and 5).
--
-- routing_rules.spam: 1 for a rule that marks the mail it ignores as spam; NULL for any
-- other rule. Only an `ignore` rule may have it (checked by the router, as for push).
-- routing_policies.allow_spam_ignore: the classifier's spam answer closes the mail only
-- when 1; NULL or 0 leaves it, flagged.
-- routing_dispatch_jobs.spam: 1 when a spam rule or the classifier's spam answer
-- decided, 0 for any other decision, NULL while undecided and for decisions made
-- before the flag.
--
-- A running Worker without these columns names only its own: a rule set or policy it
-- writes leaves them NULL (no rule and no policy sets them during the rollout), and its
-- job updates leave `spam` as it is.
ALTER TABLE routing_rules ADD COLUMN spam INTEGER CHECK (spam IN (0, 1));
ALTER TABLE routing_policies ADD COLUMN allow_spam_ignore INTEGER CHECK (allow_spam_ignore IN (0, 1));
ALTER TABLE routing_dispatch_jobs ADD COLUMN spam INTEGER CHECK (spam IN (0, 1));
