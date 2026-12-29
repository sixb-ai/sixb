-- A frame link can show a restore point: the revision it was kept at, empty for a link that shows
-- the version itself.
ALTER TABLE artifact_frame_grants
  ADD COLUMN restore_point INTEGER CHECK (restore_point > 0);

-- A restore point is also kept before a person's edits. Each artifact now keeps its newest 50.
ALTER TABLE artifact_restore_points
  DROP CONSTRAINT artifact_restore_points_reason_check,
  ADD CONSTRAINT artifact_restore_points_reason_check
    CHECK (reason IN ('turn', 'restore', 'edit'));
