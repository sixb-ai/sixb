-- Workers claim runs and workflow agent nodes from their table instead of from a queue's jobs. A
-- queued row, or a running one whose lease ended, is ready unless a hand-back holds it back until
-- `available_at`. A waiting workflow run is ready once it is due (`wake_at`).
ALTER TABLE sync_runs ADD COLUMN available_at TIMESTAMPTZ;
ALTER TABLE pipeline_runs ADD COLUMN available_at TIMESTAMPTZ;
ALTER TABLE workflow_runs ADD COLUMN available_at TIMESTAMPTZ;
ALTER TABLE projection_runs ADD COLUMN available_at TIMESTAMPTZ;
ALTER TABLE workflow_agent_node_runs ADD COLUMN available_at TIMESTAMPTZ;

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
