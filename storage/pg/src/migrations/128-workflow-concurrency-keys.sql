-- The key a run shares its workflow's concurrency limit under, computed when it was requested:
-- empty for a workflow-wide limit, NULL when its workflow had no limit then. Runs already here had
-- none, so nothing waits for them and they wait for nothing.
ALTER TABLE workflow_runs ADD COLUMN concurrency_key TEXT;

-- A claim counts the runs of its key ahead of it, and a run that ends finds the next one queued,
-- from here alone: only runs with a key, and only those still to finish, however long the history.
CREATE INDEX idx_workflow_runs_project_concurrency_key
  ON workflow_runs (project_id, workflow_id, concurrency_key, status, queued_at, id)
  WHERE concurrency_key IS NOT NULL AND status IN ('queued', 'running', 'waiting');
