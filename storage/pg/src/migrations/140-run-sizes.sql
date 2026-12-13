-- The size of worker that claims a run: a sync's or a pipeline's resources, rounded up to a size
-- when the run is queued. Every run before this ran small.
ALTER TABLE sync_runs
  ADD COLUMN size TEXT NOT NULL DEFAULT 'small'
  CHECK (size IN ('small', 'medium', 'large', 'xlarge'));

ALTER TABLE pipeline_runs
  ADD COLUMN size TEXT NOT NULL DEFAULT 'small'
  CHECK (size IN ('small', 'medium', 'large', 'xlarge'));
