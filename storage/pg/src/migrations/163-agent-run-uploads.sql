-- What each Agent run has uploaded, so a run stores no more than its limit, whichever API replica
-- takes the file. A row is dropped a day after its run last uploaded.
CREATE TABLE agent_run_uploads (
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, run_id)
);

CREATE INDEX idx_agent_run_uploads_updated ON agent_run_uploads (updated_at);
