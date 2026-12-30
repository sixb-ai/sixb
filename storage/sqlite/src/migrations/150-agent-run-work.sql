-- What a running agent run did so far, a row per step, for whoever ends it when its runner no longer
-- can. Dropped as the run ends. Text, not JSON: it is only ever read whole.
CREATE TABLE agent_run_work (
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  messages TEXT NOT NULL,
  PRIMARY KEY (project_id, run_id, step),
  FOREIGN KEY (project_id, run_id) REFERENCES agent_runs (project_id, id) ON DELETE CASCADE
);
