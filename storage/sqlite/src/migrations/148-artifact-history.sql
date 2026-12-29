-- A frame link can show a restore point: the revision it was kept at, empty for a link that shows
-- the version itself.
ALTER TABLE artifact_frame_grants
  ADD COLUMN restore_point INTEGER CHECK (restore_point > 0);

-- A restore point is also kept before a person's edits. Each artifact now keeps its newest 50.
CREATE TABLE artifact_restore_points_v2 (
  project_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  version INTEGER NOT NULL CHECK (version > 0),
  frozen INTEGER NOT NULL CHECK (frozen IN (0, 1)),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  entry TEXT NOT NULL CHECK (length(entry) > 0),
  files TEXT NOT NULL CHECK (json_type(files) = 'array'),
  outline TEXT NOT NULL CHECK (json_type(outline) = 'object'),
  refs TEXT NOT NULL CHECK (json_type(refs) = 'array'),
  author_principal_type TEXT NOT NULL
    CHECK (author_principal_type IN ('user', 'serviceAccount', 'system')),
  author_principal_id TEXT NOT NULL CHECK (length(author_principal_id) > 0),
  origin_thread_id TEXT,
  origin_run_id TEXT,
  updated_at TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('turn', 'restore', 'edit')),
  turn_run_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, artifact_id, revision),
  FOREIGN KEY (project_id, artifact_id) REFERENCES artifacts (project_id, id) ON DELETE CASCADE,
  CHECK ((origin_thread_id IS NULL) = (origin_run_id IS NULL)),
  CHECK ((reason = 'turn') = (turn_run_id IS NOT NULL))
);

INSERT INTO artifact_restore_points_v2 (
  project_id, artifact_id, revision, version, frozen, title, entry, files, outline, refs,
  author_principal_type, author_principal_id, origin_thread_id, origin_run_id, updated_at, reason,
  turn_run_id, created_at
)
SELECT
  project_id, artifact_id, revision, version, frozen, title, entry, files, outline, refs,
  author_principal_type, author_principal_id, origin_thread_id, origin_run_id, updated_at, reason,
  turn_run_id, created_at
FROM artifact_restore_points;

DROP TABLE artifact_restore_points;
ALTER TABLE artifact_restore_points_v2 RENAME TO artifact_restore_points;

CREATE UNIQUE INDEX idx_artifact_restore_points_turn
  ON artifact_restore_points (project_id, artifact_id, turn_run_id) WHERE turn_run_id IS NOT NULL;
