-- An edit's link is looked up by its source, to find who holds a place, and by its target, to find
-- the links around an object. Since 153 both indexes start with the edit's kind and go on to the
-- far end, so either can serve either lookup, the wrong one by reading every edit of the kind.
-- Without statistics the planner rates them the same, and it took the target index for source
-- lookups: a batch of a thousand links read every link edit a thousand times, until autovacuum
-- analyzed the table.
--
-- Each predicate now names the type its own lookups compare, which the other lookups do not imply,
-- as 153 did for source rows. It is the type, not the id, because some reads take every edit of a
-- type. An edit has both ends, so each index holds the same rows as before.
--
-- The table waits while they build, for one read of it. The lock gives way to a long query, as in
-- 149.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  FOR attempt IN 1..5 LOOP
    BEGIN
      LOCK TABLE ontology_link_overrides IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(attempt * 0.5);
    END;
  END LOOP;

  DROP INDEX idx_ontology_link_overrides_source;
  CREATE INDEX idx_ontology_link_overrides_source
    ON ontology_link_overrides (
      project_id, identity_kind, source_type_id, source_primary_id, link_id, target_type_id,
      target_primary_id
    )
    WHERE source_type_id IS NOT NULL;

  DROP INDEX idx_ontology_link_overrides_target;
  CREATE INDEX idx_ontology_link_overrides_target
    ON ontology_link_overrides (
      project_id, identity_kind, target_type_id, target_primary_id, link_id, source_type_id,
      source_primary_id
    )
    WHERE target_type_id IS NOT NULL;
END $$;
