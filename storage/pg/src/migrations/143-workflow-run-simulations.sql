-- What a run's request decided for the writebacks of its steps' actions on a branch, by step key:
-- an action step's `{ "writeback": <reply> }` or `{ "fail": "<message>" }`, or a child step's own
-- decision, nested. Part of the request as its input is. NULL when it decided nothing.
ALTER TABLE workflow_runs ADD COLUMN simulate JSONB;
