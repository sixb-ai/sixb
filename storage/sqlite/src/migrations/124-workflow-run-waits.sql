-- A waiting run records why it waits, on which node, and when it is due. Whatever makes it due
-- sets wake_at in the transaction that does so, so the runs pass finds a run whose resume job was
-- lost. The reasons are every wait the engine knows, so a new kind of wait needs no table rebuild.
ALTER TABLE workflow_runs ADD COLUMN wait_reason TEXT
  CHECK (wait_reason IN ('agent', 'sleep', 'retry', 'children'));
ALTER TABLE workflow_runs ADD COLUMN wait_node_run_id TEXT;
ALTER TABLE workflow_runs ADD COLUMN wake_at TEXT;

-- A run already waiting waits on its last node, an agent step. One whose agent step ended was due
-- then: its resume job may be the one that was lost. The runs pass resumes it, or ends it
-- `cancelled` if that was more than a week ago. A run whose last node is anything else is left
-- as it is: nothing this version runs parked it.
UPDATE workflow_runs AS run
SET
  wait_reason = 'agent',
  wait_node_run_id = parked.id,
  wake_at = CASE
    WHEN parked.status = 'succeeded'
      THEN COALESCE(parked.finished_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  END
FROM (
  SELECT node.project_id, node.workflow_run_id, node.id, node.node_type, node.status,
    node.finished_at
  FROM workflow_node_runs AS node
  WHERE node.node_index = (
    SELECT MAX(latest.node_index) FROM workflow_node_runs AS latest
    WHERE latest.project_id = node.project_id
      AND latest.workflow_run_id = node.workflow_run_id
  )
) AS parked
WHERE run.status = 'waiting'
  AND parked.node_type = 'agent'
  AND run.project_id = parked.project_id
  AND run.id = parked.workflow_run_id;

-- The runs pass reads due runs from here alone, however many runs wait with no wake time.
CREATE INDEX idx_workflow_runs_project_wake
  ON workflow_runs(project_id, wake_at)
  WHERE status = 'waiting' AND wake_at IS NOT NULL;

-- A run's node runs are read in node order, never by when they started.
CREATE INDEX idx_workflow_node_runs_project_run_index
  ON workflow_node_runs(project_id, workflow_run_id, node_index);
