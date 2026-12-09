-- A link opens an object or, with `target_artifact_id`, an artifact; a link to an artifact lasts
-- until it is revoked, so `expires_at` may be null, and keeps its secret in `link_secret`, so whoever
-- may change the artifact can copy its link again.
ALTER TABLE share_grants
  ALTER COLUMN target_object_type_id DROP NOT NULL,
  ALTER COLUMN target_primary_id DROP NOT NULL,
  ALTER COLUMN expires_at DROP NOT NULL,
  ADD COLUMN target_artifact_id TEXT CHECK (length(trim(target_artifact_id)) > 0),
  ADD COLUMN link_secret TEXT CHECK (link_secret ~ '^[0-9A-Za-z]{22}$'),
  ADD CONSTRAINT share_grants_link_secret CHECK ((link_secret IS NULL) = (target_artifact_id IS NULL)),
  ADD CONSTRAINT share_grants_one_target CHECK (
    (
      target_artifact_id IS NULL
      AND target_object_type_id IS NOT NULL
      AND target_primary_id IS NOT NULL
    )
    OR
    (
      target_artifact_id IS NOT NULL
      AND target_object_type_id IS NULL
      AND target_primary_id IS NULL
    )
  );

CREATE INDEX idx_share_grants_artifact
  ON share_grants (project_id, target_artifact_id, created_at DESC, id DESC)
  WHERE target_artifact_id IS NOT NULL;
