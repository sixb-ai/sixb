-- A projection run applies a dataset version in several commits. Until the last one, its source
-- says which run is applying it, and which versions it holds part of.
--
-- Roots no longer follow each other in the order their run staged them, so nothing numbers them.
-- `staging_ordinal` stays for now: the next release's migration drops it with the rest of what
-- earlier releases left (`ontology-storage/source-cleanup.ts`).
--
-- Nothing here reads or rewrites a row, whatever the tables hold. Each lock gives way to a long
-- query, since every other query would wait behind it, and the migration fails cleanly if that
-- query outlasts every attempt.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  FOR attempt IN 1..5 LOOP
    BEGIN
      LOCK TABLE ontology_sources, ontology_source_roots IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(attempt * 0.5);
    END;
  END LOOP;

  ALTER TABLE ontology_sources ADD COLUMN applying JSONB;
  ALTER TABLE ontology_source_roots
    ALTER COLUMN staging_ordinal SET DEFAULT 0,
    DROP CONSTRAINT ontology_source_roots_ordinal;
END $$;
