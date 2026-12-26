-- The copies of production a branch's runtimes run on: one row for each, its preview's, each
-- person's and each conversation's, written whole and compared by revision as a branch is. A branch
-- keeps its row while it has copies: their data would be left behind otherwise.
CREATE TABLE hosted_branch_copies (
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  branch TEXT NOT NULL,
  -- `preview`, `person:<user id>` or `agent:<thread id>`.
  holder TEXT NOT NULL CHECK (holder = 'preview' OR holder ~ '^(person|agent):.'),
  revision INTEGER NOT NULL CHECK (revision > 0),
  record JSONB NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  PRIMARY KEY (project_id, name),
  UNIQUE (project_id, branch, holder),
  FOREIGN KEY (project_id, branch) REFERENCES hosted_branches (project_id, name)
);

-- A branch had one copy, which its preview and one computer took turns on. It stays the preview's,
-- under the name production's providers hold it by. No runtime is kept: a computer that still runs
-- on it spoke to a route that is gone, and starts again on a copy of its own.
INSERT INTO hosted_branch_copies (project_id, name, branch, holder, revision, record)
SELECT project_id, name, name, 'preview', 1, jsonb_build_object(
  'requestedBy', record->'createdBy',
  'wanted', CASE WHEN record->>'wanted' = 'deleted' THEN 'deleted' ELSE 'kept' END,
  'takenAt', CASE
    WHEN (record->>'copyRequestedAt')::timestamptz <= (record#>>'{data,takenAt}')::timestamptz
    THEN record#>'{data,takenAt}'
  END,
  'attempt', NULL,
  'error', record->'copyError',
  'runtime', NULL,
  'createdAt', record->'createdAt',
  'updatedAt', record->'updatedAt',
  'lastUsedAt', record->'lastSeenAt'
)
FROM hosted_branches;

UPDATE hosted_branches
SET record = record - ARRAY['data', 'copyRequestedAt', 'copyError', 'attachment'];
