-- What each project's runs logged.
CREATE TABLE log_lines (
  position INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  run_kind TEXT NOT NULL,
  run_id TEXT NOT NULL,
  level TEXT NOT NULL,
  line TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  logged_at TEXT NOT NULL
);

-- With what a trim weighs: it reads no line.
CREATE INDEX log_lines_project ON log_lines (project_id, position, bytes, logged_at);
CREATE INDEX log_lines_run ON log_lines (project_id, run_id, position);

-- The last line each project forgot.
CREATE TABLE log_trims (
  project_id TEXT PRIMARY KEY,
  position INTEGER NOT NULL
);
