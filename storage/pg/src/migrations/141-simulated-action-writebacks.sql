-- A branch simulates an Action's writeback and records the reply it used, with where that reply
-- came from: the action's `.simulate()` ('declared') or the run's request ('request'). The
-- writeback check was unnamed: drop the one that admits only 'succeeded' and 'failed', and name its
-- replacement. Both checks are `NOT VALID`: no existing row can break them, and validating would
-- scan `action_runs` under this lock.
DO $$
DECLARE writeback_constraint RECORD;
BEGIN
  FOR writeback_constraint IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'action_runs'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%writeback_status%'
  LOOP
    EXECUTE format('ALTER TABLE action_runs DROP CONSTRAINT %I', writeback_constraint.conname);
  END LOOP;
END $$;

ALTER TABLE action_runs
  ADD COLUMN writeback_source TEXT,
  ADD CONSTRAINT action_runs_writeback_status_check CHECK (
    writeback_status IS NULL OR writeback_status IN ('succeeded', 'failed', 'simulated')
  ) NOT VALID,
  ADD CONSTRAINT action_runs_writeback_source_check CHECK (
    CASE
      WHEN writeback_status = 'simulated'
        THEN writeback_source IS NOT NULL AND writeback_source IN ('declared', 'request')
      ELSE writeback_source IS NULL
    END
  ) NOT VALID;
