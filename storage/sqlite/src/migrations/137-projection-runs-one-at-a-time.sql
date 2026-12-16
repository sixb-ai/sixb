-- A claim skips a replacement run whose projection has a run running; each candidate looks that
-- run up.
CREATE INDEX idx_projection_runs_project_projection_running
  ON projection_runs(project_id, projection_id)
  WHERE status = 'running' AND materialization_protocol = 'replacement';

-- When a run last read further than it had before, and in which attempt: a newer version's run
-- waits for a run that still gets further, and takes over from one that no longer does.
ALTER TABLE projection_runs ADD COLUMN last_progress_at TEXT;
ALTER TABLE projection_runs ADD COLUMN last_progress_attempt INTEGER;
