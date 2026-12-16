-- Workers claim runs and workflow agent nodes from their table instead of from a queue's jobs. A
-- queued row, or a running one whose lease ended, is ready unless a hand-back holds it back until
-- `available_at`. A waiting workflow run is ready once it is due (`wake_at`).
ALTER TABLE sync_runs ADD COLUMN available_at TIMESTAMPTZ;
ALTER TABLE pipeline_runs ADD COLUMN available_at TIMESTAMPTZ;
ALTER TABLE workflow_runs ADD COLUMN available_at TIMESTAMPTZ;
ALTER TABLE projection_runs ADD COLUMN available_at TIMESTAMPTZ;
ALTER TABLE workflow_agent_node_runs ADD COLUMN available_at TIMESTAMPTZ;

-- A workflow claim walks the queued runs in line from here, oldest first, and stops at the first
-- it may take: in the order it compares them, so a backlog is never sorted.
CREATE INDEX idx_workflow_runs_project_claimable
  ON workflow_runs (project_id, queued_at, (COALESCE(item_index, 0)), id)
  WHERE status = 'queued' AND (sibling_limit IS NULL OR admitted_at IS NOT NULL);

-- The keys in use, which a claim reads once: from here alone, however many runs are queued.
CREATE INDEX idx_workflow_runs_project_key_active
  ON workflow_runs (project_id, workflow_id, concurrency_key)
  WHERE concurrency_key IS NOT NULL AND status IN ('running', 'waiting');

-- A sync claim skips a source whose run is running; each candidate looks that run up.
CREATE INDEX idx_sync_runs_project_sync_running ON sync_runs (project_id, sync_id)
  WHERE status = 'running';

-- A worker that stops gives its attempt back, so a running projection run may wait at attempt 0,
-- and may end there. Older versions marked a run that never reached its queue `failed` at attempt
-- 0 with `queue.enqueue_failed`; those rows stay valid. The new check is looser than the one it
-- replaces, so every row already meets it and it is added without a scan.
ALTER TABLE projection_runs
  DROP CONSTRAINT projection_runs_lifecycle_check,
  ADD CONSTRAINT projection_runs_lifecycle_check CHECK (
    (status = 'queued' AND attempt = 0 AND started_at IS NULL AND finished_at IS NULL
      AND error IS NULL)
    OR (status = 'running' AND started_at IS NOT NULL AND finished_at IS NULL)
    OR (
      status IN ('succeeded', 'failed', 'cancelled', 'superseded')
      AND finished_at IS NOT NULL
      AND (
        (error->>'code' = 'queue.enqueue_failed'
          AND status = 'failed' AND attempt = 0 AND started_at IS NULL)
        OR (COALESCE(error->>'code', '') != 'queue.enqueue_failed' AND started_at IS NOT NULL)
      )
    )
  ) NOT VALID;

-- Older versions dispatched again, through the sweeper, a projection run that never reached its
-- queue and could be retried. Nothing does now, and dispatching its dataset version again finds
-- the failed run by its id, so the run goes back to the queue: the claim takes it, or ends it
-- superseded when a newer version came since.
UPDATE projection_runs
SET status = 'queued', finished_at = NULL, error = NULL
WHERE status = 'failed'
  AND error->>'code' = 'queue.enqueue_failed'
  AND (error->>'retryable')::boolean;

-- A run's lease is its own, not a queue's. Constraints and indexes on the column follow it.
ALTER TABLE sync_runs RENAME COLUMN execution_queue_lease_expires_at TO execution_lease_expires_at;
ALTER TABLE pipeline_runs RENAME COLUMN execution_queue_lease_expires_at TO execution_lease_expires_at;
ALTER TABLE projection_runs
  RENAME COLUMN execution_queue_lease_expires_at TO execution_lease_expires_at;
ALTER TABLE workflow_runs RENAME COLUMN execution_queue_lease_expires_at TO execution_lease_expires_at;
ALTER TABLE workflow_agent_node_runs
  RENAME COLUMN execution_queue_lease_expires_at TO execution_lease_expires_at;
ALTER TABLE agent_runs RENAME COLUMN execution_queue_lease_expires_at TO execution_lease_expires_at;
