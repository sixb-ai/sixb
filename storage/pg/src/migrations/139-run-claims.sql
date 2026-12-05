-- Workers claim runs from their table instead of from a queue's jobs. A queued run, or a running
-- run whose lease ended, is ready unless a hand-back holds it back until `available_at`.
ALTER TABLE sync_runs ADD COLUMN available_at TIMESTAMPTZ;
ALTER TABLE pipeline_runs ADD COLUMN available_at TIMESTAMPTZ;
ALTER TABLE workflow_runs ADD COLUMN available_at TIMESTAMPTZ;
