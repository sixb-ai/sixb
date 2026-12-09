-- A step tries again on one node run: the node records the attempt it is on, the error of its
-- latest failed attempt in `error`, and the errors before it, the most recent ten, in
-- `earlier_errors`. A sleep is a node of its own.
--
-- Nothing here reads the table under its lock: a column with a constant default is added without
-- a rewrite, and the widened node type check is `NOT VALID`, since a longer list cannot break a
-- row that exists. The store only ever moves `attempt` up from 1, so it has no check of its own.
--
-- 'intervention' is no longer a node type: it stays in the list for the node runs recorded before
-- it was removed.
ALTER TABLE workflow_node_runs
  ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN earlier_errors JSONB;

ALTER TABLE workflow_node_runs DROP CONSTRAINT workflow_node_runs_node_type_check;
ALTER TABLE workflow_node_runs
  ADD CONSTRAINT workflow_node_runs_node_type_check
    CHECK (node_type IN ('step', 'action', 'intervention', 'agent', 'sleep')) NOT VALID;
