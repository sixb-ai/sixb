-- A step tries again on one node run: the node records the attempt it is on, the error of its
-- latest failed attempt in `error`, and the errors before it, the most recent ten, in
-- `earlier_errors`. A sleep is a node of its own. SQLite cannot alter a CHECK constraint, so the
-- table is rebuilt as `013-workflow-failure-record` and `124-workflow-run-waits` left it, with
-- 'sleep' added.
--
-- 'intervention' is no longer a node type: it stays in the list for the node runs recorded before
-- it was removed, which the rebuild copies.
CREATE TABLE workflow_node_runs_v2 (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  workflow_run_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  node_index INTEGER NOT NULL CHECK (node_index >= 0),
  node_type TEXT NOT NULL
    CHECK (node_type IN ('step', 'action', 'intervention', 'agent', 'sleep')),
  node_id TEXT NOT NULL,
  node_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'waiting', 'succeeded', 'failed', 'cancelled')),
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
  input, started_at, finished_at, output, error
)
SELECT
  project_id, id, workflow_run_id, workflow_id, node_index, node_type, node_id, node_key, status,
  input, started_at, finished_at, output, error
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
