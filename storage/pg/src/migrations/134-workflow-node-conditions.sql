-- A node runs on a condition: one whose condition is false is recorded `skipped`, and `.endIf()`
-- adds an `end` node. Both checks are widened `NOT VALID`: a longer list cannot break a row that
-- exists, and validating would scan `workflow_node_runs` under this lock. 'intervention' is no
-- longer a node type: it stays in the list for the node runs recorded before it was removed.
ALTER TABLE workflow_node_runs DROP CONSTRAINT workflow_node_runs_status_check;
ALTER TABLE workflow_node_runs
  ADD CONSTRAINT workflow_node_runs_status_check
    CHECK (status IN ('running', 'waiting', 'succeeded', 'failed', 'cancelled', 'skipped')) NOT VALID;

ALTER TABLE workflow_node_runs DROP CONSTRAINT workflow_node_runs_node_type_check;
ALTER TABLE workflow_node_runs
  ADD CONSTRAINT workflow_node_runs_node_type_check
    CHECK (node_type IN ('step', 'action', 'intervention', 'agent', 'sleep', 'end')) NOT VALID;
