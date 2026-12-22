-- A projection run's execution token is a key of its row. PostgreSQL counts a column as a key when
-- a plain unique index (not partial, not on an expression) holds it; `(project_id, id)` is already
-- unique, so this one never rejects a row.
--
-- A fenced commit then holds its run row `FOR KEY SHARE`: a claim, a finish or a delete changes the
-- key, needs `FOR UPDATE` and waits for the commit, while the run's lease renewal, an update of
-- other columns (`FOR NO KEY UPDATE`), goes on beside it. See README.md, "Run fences".
CREATE UNIQUE INDEX idx_projection_runs_execution_key
  ON projection_runs (project_id, id, execution_token);

-- A pipeline claim skips a pipeline whose run is running; each candidate looks that run up.
CREATE INDEX idx_pipeline_runs_project_pipeline_running ON pipeline_runs (project_id, pipeline_id)
  WHERE status = 'running';
