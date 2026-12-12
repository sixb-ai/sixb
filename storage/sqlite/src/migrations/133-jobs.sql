-- Work that belongs to no run: one row per project, kind and key, claimed and leased like a run.
-- A put while the job runs waits in `replacement` and takes its place once the claim lets go.
-- Finished rows are kept a day, so a repeat of a job that just ran is not run again, then purged.
CREATE TABLE jobs (
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
  key TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  state TEXT NOT NULL CHECK (state IN ('waiting', 'running', 'done', 'failed')),
  available_at TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  execution_token TEXT,
  execution_lease_expires_at TEXT,
  replacement TEXT CHECK (replacement IS NULL OR json_valid(replacement)),
  replacement_available_at TEXT,
  error TEXT,
  finished_at TEXT,
  PRIMARY KEY (project_id, kind, key),
  CHECK ((state = 'running') = (execution_token IS NOT NULL AND execution_lease_expires_at IS NOT NULL)),
  CHECK ((replacement IS NULL) = (replacement_available_at IS NULL)),
  CHECK (replacement IS NULL OR state = 'running'),
  CHECK ((state IN ('done', 'failed')) = (finished_at IS NOT NULL))
);

-- A claim reads the oldest waiting job, or running job whose lease ended, of the kinds its worker
-- handles; jobs no running worker handles must not slow it.
CREATE INDEX jobs_claimable ON jobs (project_id, kind, available_at)
  WHERE state IN ('waiting', 'running');

-- The purge reads finished jobs a day old.
CREATE INDEX jobs_finished ON jobs (project_id, finished_at) WHERE state IN ('done', 'failed');

-- Video generations still pending at the upgrade: the check each waited on in the queue, due now.
INSERT INTO jobs (project_id, kind, key, payload, state, available_at)
SELECT project_id, 'agent.model-call.check', call_id, json_object('callId', call_id), 'waiting',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM ai_model_call_operations
WHERE model_kind = 'video' AND status = 'pending';
