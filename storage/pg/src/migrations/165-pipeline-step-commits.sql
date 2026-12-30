-- When an execution last got as far as a step's commit to the lake. A cancel ends a run before that,
-- or not at all: past it, the step's rows may have landed.
ALTER TABLE pipeline_step_runs ADD COLUMN commit_prepared_at TIMESTAMPTZ;
