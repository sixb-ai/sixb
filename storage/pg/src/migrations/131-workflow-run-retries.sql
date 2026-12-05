-- A failed run can be retried: it restarts at the node that failed, under the same id, and that
-- node runs again on its next attempt.
-- - `restart_requested_at`: set by the retry on the node it restarts, and cleared when a worker
--   restarts it. Only such a node is restarted: a node that failed in a run a crash left running
--   ends that run, as it always did.
-- - `restart_attempt`: the attempt it restarted on, from which a step's retry policy counts its
--   attempts again.
-- Nullable, with no default: no table rewrite.
ALTER TABLE workflow_node_runs
  ADD COLUMN restart_requested_at TIMESTAMPTZ,
  ADD COLUMN restart_attempt INTEGER CHECK (restart_attempt IS NULL OR restart_attempt >= 2);
