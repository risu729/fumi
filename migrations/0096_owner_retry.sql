-- How often an owner is offered a message again: `retry` of its manifest at the last attempt
-- (https://github.com/risu729/fumi/issues/809). NULL is `short`, what every owner had before.
-- A running Worker without this column leaves it NULL.
ALTER TABLE routing_dispatch_outbox ADD COLUMN retry TEXT;
