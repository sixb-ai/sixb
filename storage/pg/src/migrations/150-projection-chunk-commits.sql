-- A projection run has one commit per chunk, told apart by its ordinal; the commit that ends the
-- run has none. A run still has one such commit: a commit locks its origin, then checks that no
-- other has it, so the unique index on a run's commits goes without another taking its place.
--
-- Nothing here reads `ontology_commits`, which may hold hundreds of millions of rows: the check
-- applies to the rows written from now on, and those before it passed a stricter one.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  FOR attempt IN 1..5 LOOP
    BEGIN
      LOCK TABLE ontology_commits IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(attempt * 0.5);
    END;
  END LOOP;

  DROP INDEX idx_ontology_commits_projection_origin;
  ALTER TABLE ontology_commits DROP CONSTRAINT ontology_commits_check;
  ALTER TABLE ontology_commits ADD CONSTRAINT ontology_commits_check CHECK (
    (origin_kind = 'action' AND origin_run_id IS NOT NULL AND origin_batch_ordinal IS NULL)
    OR (origin_kind = 'projection' AND origin_run_id IS NOT NULL)
    OR (
      origin_kind = 'telemetry'
      AND (origin_run_id IS NULL) = (origin_batch_ordinal IS NULL)
    )
    OR (origin_kind = 'runtime' AND origin_run_id IS NULL AND origin_batch_ordinal IS NULL)
  ) NOT VALID;
END $$;
