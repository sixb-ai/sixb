-- The shapes of the workflows workers run: nodes in order, their kinds, ids, keys and schemas, as
-- JSON. A worker registers its own when it starts, once per shape, and a run records the hash of the
-- one it last ran on, so a resume can tell what changed and a review can say which runs will fail.
-- `last_registered_at` moves on each start: a rolling deploy orders releases by it.
CREATE TABLE workflow_definitions (
  project_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  shape JSONB NOT NULL CHECK (jsonb_typeof(shape) = 'object'),
  registered_at TIMESTAMPTZ NOT NULL,
  last_registered_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, hash)
);

-- A run started by an older version has no hash until a worker resumes it or takes it back:
-- until then, only its node runs say what it did.
ALTER TABLE workflow_runs
  ADD COLUMN definition_hash TEXT,
  ADD COLUMN current_node_index INTEGER CHECK (current_node_index >= 0);

-- Runs still in progress get the last node they started, so a review can tell which would fail.
UPDATE workflow_runs AS run
SET current_node_index = started.node_index
FROM (
  SELECT project_id, workflow_run_id, MAX(node_index) AS node_index
  FROM workflow_node_runs
  GROUP BY project_id, workflow_run_id
) AS started
WHERE run.status IN ('running', 'waiting')
  AND run.project_id = started.project_id
  AND run.id = started.workflow_run_id;
