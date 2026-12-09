-- The key a run shares its workflow's concurrency limit under, computed when it was requested:
-- empty for a workflow-wide limit, NULL when its workflow had no limit then. Runs already here had
-- none, so nothing waits for them and they wait for nothing.
ALTER TABLE workflow_runs ADD COLUMN concurrency_key TEXT;

-- A claim counts the runs of its key ahead of it, and a run that ends finds the next one queued,
-- from here alone: only runs with a key, and only those still to finish, however long the history.
CREATE INDEX idx_workflow_runs_project_concurrency_key
  ON workflow_runs (project_id, workflow_id, concurrency_key, status, queued_at, id)
  WHERE concurrency_key IS NOT NULL AND status IN ('queued', 'running', 'waiting');

-- The runs pass reads when a key last had room, the end of its latest run, from here alone.
CREATE INDEX idx_workflow_runs_project_concurrency_key_ended
  ON workflow_runs (project_id, workflow_id, concurrency_key, finished_at)
  WHERE concurrency_key IS NOT NULL AND finished_at IS NOT NULL;

-- A request that joined a queued run of its key, by the run id it asked for: that id answers with
-- the joined run from then on, so a replayed trigger or a retried request starts nothing new. It
-- keeps who asked and through what, as the request's own execution would have.
CREATE TABLE workflow_run_joins (
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  joined_run_id TEXT NOT NULL,
  input JSONB NOT NULL CHECK (jsonb_typeof(input) = 'object'),
  requested_by JSONB,
  source JSONB NOT NULL,
  correlation_id TEXT NOT NULL,
  joined_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, run_id)
);
