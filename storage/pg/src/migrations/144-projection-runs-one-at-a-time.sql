-- A claim skips a replacement run whose projection has a run running; each candidate looks that
-- run up.
CREATE INDEX idx_projection_runs_project_projection_running
  ON projection_runs (project_id, projection_id)
  WHERE status = 'running' AND materialization_protocol = 'replacement';
