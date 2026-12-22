-- What happened in each project, in one order every reader sees. One transaction writes at a time,
-- so an event's place is the next number, given as it is written.
CREATE TABLE event_log (
  position INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  type TEXT NOT NULL,
  key TEXT NOT NULL,
  event TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  idempotency_key TEXT,
  logged_at TEXT NOT NULL
);

CREATE INDEX event_log_project ON event_log (project_id, position);
CREATE INDEX event_log_key ON event_log (project_id, key, position);
CREATE UNIQUE INDEX event_log_idempotency ON event_log (project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- The last event each project's log forgot.
CREATE TABLE event_log_trims (
  project_id TEXT PRIMARY KEY,
  position INTEGER NOT NULL
);

-- How far each lane of each named reader got.
CREATE TABLE event_log_readers (
  project_id TEXT NOT NULL,
  reader TEXT NOT NULL,
  lane TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (project_id, reader, lane)
);
