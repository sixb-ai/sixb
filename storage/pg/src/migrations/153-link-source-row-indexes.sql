-- A source's link rows are looked up by their source, to find who holds a place, and by their
-- target, to find the links waiting for an object. Both indexes had the same predicate, so either
-- could serve either lookup, the wrong one as a full scan filtering every link row. Statistics
-- taken before a project had link rows rate both indexes empty, and the planner took the target
-- index for source lookups: a chunk of a thousand links read every link row a thousand times, more
-- with each chunk, until the next ANALYZE.
--
-- Each predicate now names the column its own lookups compare, which the other lookups do not
-- imply. A link row has both ends, so each index holds the same rows as before.
--
-- Each also goes on to the far end of the link, as those on `links` do, and as the edits' index by
-- target does from here on, which starts with their kind like the one by source: the links around
-- one object are then read a page at a time, in the index's order, however many they are.
--
-- The tables wait while they build, for one read of each. Their lock gives way to a long query, as
-- in 149.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  FOR attempt IN 1..5 LOOP
    BEGIN
      LOCK TABLE ontology_source_rows, ontology_link_overrides IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(attempt * 0.5);
    END;
  END LOOP;

  DROP INDEX idx_ontology_source_rows_link_source;
  CREATE INDEX idx_ontology_source_rows_link_source
    ON ontology_source_rows (
      source_type_id, source_primary_id, link_id, target_type_id, target_primary_id
    )
    WHERE entity_kind = 'link' AND source_primary_id IS NOT NULL;

  DROP INDEX idx_ontology_source_rows_link_target;
  CREATE INDEX idx_ontology_source_rows_link_target
    ON ontology_source_rows (
      target_type_id, target_primary_id, link_id, source_type_id, source_primary_id
    )
    WHERE entity_kind = 'link' AND target_primary_id IS NOT NULL;

  DROP INDEX idx_ontology_link_overrides_target;
  CREATE INDEX idx_ontology_link_overrides_target
    ON ontology_link_overrides (
      project_id, identity_kind, target_type_id, target_primary_id, link_id, source_type_id,
      source_primary_id
    );
END $$;
