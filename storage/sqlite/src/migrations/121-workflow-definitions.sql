-- The shapes of the workflows workers run: nodes in order, their kinds, ids, keys and schemas, as
-- JSON. A worker registers its own when it starts, once per shape, and a run records the hash of the
-- one it last ran on, so a resume can tell what changed and a review can say which runs will fail.
-- `last_registered_at` moves on each start: a rolling deploy orders releases by it.
CREATE TABLE workflow_definitions (
  project_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  shape TEXT NOT NULL CHECK (json_valid(shape) AND json_type(shape) = 'object'),
  registered_at TEXT NOT NULL,
  last_registered_at TEXT NOT NULL,
  PRIMARY KEY (project_id, hash)
);

-- A run started by an older version has no hash until a worker resumes it or takes it back:
-- until then, only its node runs say what it did.
ALTER TABLE workflow_runs ADD COLUMN definition_hash TEXT;
ALTER TABLE workflow_runs ADD COLUMN current_node_index INTEGER CHECK (current_node_index >= 0);

-- Runs still in progress get the last node they started, so a review can tell which would fail.
UPDATE workflow_runs
SET current_node_index = (
  SELECT MAX(node.node_index)
  FROM workflow_node_runs AS node
  WHERE node.project_id = workflow_runs.project_id AND node.workflow_run_id = workflow_runs.id
)
WHERE status IN ('running', 'waiting');
