-- ADR 0017 item 7: the routing outcome of a dispatch job that decided (`notify`,
-- `leave`, `ignore` or `unknown`). The job state keeps the dispatch's own mechanics
-- (`ignored` holds both `leave` and `ignore`); this column says which. Jobs written
-- before it keep NULL and are read from their state and code (`jobOutcome`). No CHECK,
-- as on the routing configuration tables (migration 0044): the values are fumi's own.
-- The running Worker never names the column, so adding it changes nothing for it.
ALTER TABLE routing_dispatch_jobs ADD COLUMN outcome TEXT;
