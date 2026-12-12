-- What a run's request decided for its writeback on a branch: `{ "writeback": <reply> }` or
-- `{ "fail": "<message>" }`, part of the request as its params are. NULL when it decided nothing.
ALTER TABLE action_runs ADD COLUMN simulate JSONB;
