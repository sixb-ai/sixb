-- What each project's runs logged. An append holds its project's lock until it has committed, so
-- places are given in the order lines become visible.
CREATE TABLE log_lines (
  project_id TEXT NOT NULL,
  position BIGINT GENERATED ALWAYS AS IDENTITY,
  run_kind TEXT NOT NULL,
  run_id TEXT NOT NULL,
  level TEXT NOT NULL,
  line TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  logged_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  -- With what a trim weighs: it reads no line.
  PRIMARY KEY (project_id, position) INCLUDE (bytes, logged_at)
);

CREATE INDEX log_lines_run ON log_lines (project_id, run_id, position);

-- The last line each project forgot.
CREATE TABLE log_trims (
  project_id TEXT PRIMARY KEY,
  position BIGINT NOT NULL
);
