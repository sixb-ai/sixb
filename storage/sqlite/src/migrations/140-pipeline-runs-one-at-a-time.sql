-- A pipeline claim skips a pipeline whose run is running; each candidate looks that run up.
CREATE INDEX idx_pipeline_runs_project_pipeline_running ON pipeline_runs(project_id, pipeline_id)
  WHERE status = 'running';
