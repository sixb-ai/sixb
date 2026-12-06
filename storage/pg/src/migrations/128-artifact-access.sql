-- Whom an artifact is shared with directly: one user, the members of one group, or everyone in the
-- project (`principal_id` empty), each as a viewer or an editor.
CREATE TABLE artifact_access (
  project_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'group', 'project')),
  principal_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
  added_by_type TEXT NOT NULL,
  added_by_id TEXT NOT NULL CHECK (length(added_by_id) > 0),
  added_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, artifact_id, principal_type, principal_id),
  FOREIGN KEY (project_id, artifact_id) REFERENCES artifacts (project_id, id) ON DELETE CASCADE,
  CHECK ((principal_type = 'project') = (principal_id = ''))
);

-- What is shared with someone: by them, by each of their groups, and with the project.
CREATE INDEX idx_artifact_access_principal
  ON artifact_access (project_id, principal_type, principal_id, artifact_id);
