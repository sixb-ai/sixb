-- A workflow runs another with `.then(childWorkflow)`, and one per item with `.forEach()`. A child
-- run names the run and the node that started it; a `.forEach()` child its item's place, how many
-- children of that node may be in progress at once, and when its node admitted it to start. Runs
-- already here have no parent.
ALTER TABLE workflow_runs
  ADD COLUMN parent_run_id TEXT,
  ADD COLUMN parent_node_run_id TEXT,
  ADD COLUMN item_index INTEGER CHECK (item_index IS NULL OR item_index >= 0),
  ADD COLUMN sibling_limit INTEGER CHECK (sibling_limit IS NULL OR sibling_limit >= 1),
  ADD COLUMN admitted_at TIMESTAMPTZ;

-- A node that starts children counts them, under its row's lock: the ones not ended, and the
-- admitted ones not ended. The child that ends takes them down, so the last one, and the slots it
-- frees, are decided at any isolation. A constant default: no table rewrite.
ALTER TABLE workflow_node_runs
  ADD COLUMN children_active INTEGER NOT NULL DEFAULT 0 CHECK (children_active >= 0),
  ADD COLUMN children_admitted INTEGER NOT NULL DEFAULT 0 CHECK (children_admitted >= 0);

-- A node counts its children, a claim reads the ones ahead of it, and the one that ends finds the
-- next to start, from here alone, by status and item, without reading a payload.
CREATE INDEX idx_workflow_runs_project_parent_node
  ON workflow_runs (project_id, parent_node_run_id, status, item_index)
  WHERE parent_node_run_id IS NOT NULL;

-- A cancel ends a run's children by parent, and the runs pass finds the ones a cancel left.
CREATE INDEX idx_workflow_runs_project_parent
  ON workflow_runs (project_id, parent_run_id, status)
  WHERE parent_run_id IS NOT NULL;

-- `.then(childWorkflow)` and `.forEach()` nodes. Widened `NOT VALID`, as before: a longer list
-- cannot break a row that exists. 'intervention' stays for the node runs recorded before it was
-- removed.
ALTER TABLE workflow_node_runs DROP CONSTRAINT workflow_node_runs_node_type_check;
ALTER TABLE workflow_node_runs
  ADD CONSTRAINT workflow_node_runs_node_type_check
    CHECK (node_type IN ('step', 'action', 'intervention', 'agent', 'sleep', 'end', 'workflow', 'forEach')) NOT VALID;
