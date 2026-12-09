-- A workflow runs another with `.then(childWorkflow)`, and one per item with `.forEach()`. A child
-- run names the run and the node that started it; a `.forEach()` child its item's place, how many
-- children of that node may be in progress at once, and when its node admitted it to start. Runs
-- already here have no parent.
ALTER TABLE workflow_runs ADD COLUMN parent_run_id TEXT;
ALTER TABLE workflow_runs ADD COLUMN parent_node_run_id TEXT;
ALTER TABLE workflow_runs ADD COLUMN item_index INTEGER CHECK (item_index IS NULL OR item_index >= 0);
ALTER TABLE workflow_runs ADD COLUMN sibling_limit INTEGER
  CHECK (sibling_limit IS NULL OR sibling_limit >= 1);
ALTER TABLE workflow_runs ADD COLUMN admitted_at TEXT;

-- A node counts its children, a claim reads the ones ahead of it, and the one that ends finds the
-- next to start, from here alone, by status and item, without reading a payload.
CREATE INDEX idx_workflow_runs_project_parent_node
  ON workflow_runs(project_id, parent_node_run_id, status, item_index)
  WHERE parent_node_run_id IS NOT NULL;

-- A child's end counts its node's admitted children still active, from here alone, however many
-- children wait to be admitted.
CREATE INDEX idx_workflow_runs_project_parent_node_admitted
  ON workflow_runs(project_id, parent_node_run_id)
  WHERE admitted_at IS NOT NULL AND status IN ('queued', 'running', 'waiting');

-- A cancel ends a run's children by parent, and the runs pass finds the ones a cancel left.
CREATE INDEX idx_workflow_runs_project_parent
  ON workflow_runs(project_id, parent_run_id, status)
  WHERE parent_run_id IS NOT NULL;

-- `.then(childWorkflow)` and `.forEach()` nodes. SQLite cannot alter a CHECK constraint, so the
-- table is rebuilt as `128-workflow-node-conditions` left it, with 'workflow' and 'forEach' added.
-- 'intervention' stays for the node runs recorded before it was removed, which the rebuild copies.
CREATE TABLE workflow_node_runs_v2 (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  workflow_run_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  node_index INTEGER NOT NULL CHECK (node_index >= 0),
  node_type TEXT NOT NULL
    CHECK (node_type IN ('step', 'action', 'intervention', 'agent', 'sleep', 'end', 'workflow', 'forEach')),
  node_id TEXT NOT NULL,
  node_key TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('running', 'waiting', 'succeeded', 'failed', 'cancelled', 'skipped')),
  input TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  output TEXT,
  error TEXT CHECK (error IS NULL OR json_valid(error)),
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  earlier_errors TEXT CHECK (earlier_errors IS NULL OR json_valid(earlier_errors)),
  PRIMARY KEY (project_id, id)
);

INSERT INTO workflow_node_runs_v2 (
  project_id, id, workflow_run_id, workflow_id, node_index, node_type, node_id, node_key, status,
  input, started_at, finished_at, output, error, attempt, earlier_errors
)
SELECT
  project_id, id, workflow_run_id, workflow_id, node_index, node_type, node_id, node_key, status,
  input, started_at, finished_at, output, error, attempt, earlier_errors
FROM workflow_node_runs;

DROP TABLE workflow_node_runs;
ALTER TABLE workflow_node_runs_v2 RENAME TO workflow_node_runs;

CREATE INDEX idx_workflow_node_runs_project_started
  ON workflow_node_runs(project_id, started_at DESC);
CREATE INDEX idx_workflow_node_runs_project_run_started
  ON workflow_node_runs(project_id, workflow_run_id, started_at DESC);
CREATE INDEX idx_workflow_node_runs_project_workflow_started
  ON workflow_node_runs(project_id, workflow_id, started_at DESC);
CREATE INDEX idx_workflow_node_runs_project_node_started
  ON workflow_node_runs(project_id, node_id, started_at DESC);
CREATE INDEX idx_workflow_node_runs_project_key_started
  ON workflow_node_runs(project_id, node_key, started_at DESC);
CREATE INDEX idx_workflow_node_runs_project_status_started
  ON workflow_node_runs(project_id, status, started_at DESC);
CREATE INDEX idx_workflow_node_runs_project_run_index
  ON workflow_node_runs(project_id, workflow_run_id, node_index);
