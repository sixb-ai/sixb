-- A sync or pipeline request that joined a run that had not started, by the run id it asked for:
-- that id answers with the joined run from then on, so a trigger replayed after a restart, or a
-- request retried, queues nothing new. It keeps who asked and through what, as the request's own
-- execution would have. Read by that id alone: the primary key is the only index it needs.
CREATE TABLE sync_run_joins (
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  joined_run_id TEXT NOT NULL,
  requested_by JSONB,
  source JSONB NOT NULL,
  correlation_id TEXT NOT NULL,
  joined_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, run_id)
);

CREATE TABLE pipeline_run_joins (
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  joined_run_id TEXT NOT NULL,
  requested_by JSONB,
  source JSONB NOT NULL,
  correlation_id TEXT NOT NULL,
  joined_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, run_id)
);
