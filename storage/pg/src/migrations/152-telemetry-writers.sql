-- A telemetry run starts by finding the runs that wrote since the last complete one began.
--
-- Writes of runs wait while it builds, for one read of their table. Its lock gives way to a long
-- transaction, as in 149.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  FOR attempt IN 1..5 LOOP
    BEGIN
      LOCK TABLE projection_runs IN SHARE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(attempt * 0.5);
    END;
  END LOOP;

  CREATE INDEX idx_projection_runs_telemetry_finished
    ON projection_runs (project_id, projection_id, finished_at)
    WHERE materialization_protocol = 'telemetry';
END $$;
