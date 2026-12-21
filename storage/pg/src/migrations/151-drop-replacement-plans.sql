-- A projection applies its dataset version in small commits. Nothing builds a whole version beside
-- the active one any more, nor plans the commit that would replace it: a candidate in progress is
-- abandoned, and its run reads its version again.
--
-- The versions earlier releases replaced stay: the live roots they hold are still the source's.
-- What nothing reads, theirs and the candidates', goes in the background, a batch at a time
-- (`purgeRetired` in `ontology-storage/sources.ts`).
--
-- Nothing here depends on how much the tables hold: the plans' files are unlinked, a dropped column
-- stays where it is in the rows written with it, and a project has few candidates. The locks give
-- way to a long query, as in 149.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  FOR attempt IN 1..5 LOOP
    BEGIN
      LOCK TABLE ontology_sources, ontology_commits, ontology_replacement_plans,
        ontology_replacement_plan_identities, ontology_replacement_plan_work,
        ontology_commit_touches, ontology_commit_touch_horizons IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(attempt * 0.5);
    END;
  END LOOP;

  UPDATE ontology_sources
  SET status = 'abandoned', execution_token = NULL,
    terminal_at = GREATEST(now(), updated_at), updated_at = GREATEST(now(), updated_at)
  WHERE status IN ('staging', 'ready');

  -- Every commit of the previous release writes to `ontology_commit_touches`: one of its processes
  -- that was not stopped fails from now on, instead of writing beside this release unseen.
  DROP TABLE ontology_replacement_plan_work, ontology_replacement_plan_identities,
    ontology_replacement_plans, ontology_commit_touches, ontology_commit_touch_horizons;
  ALTER TABLE ontology_commits DROP COLUMN xact_id;

  -- They found the versions their cleanup had emptied through it.
  DROP INDEX idx_ontology_sources_drained;
END $$;
