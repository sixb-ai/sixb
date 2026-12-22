-- Work that may be ready to claim tells the processes that claim it, in the transaction that made it
-- ready: `pg_notify('sixb_work', '["<schema>", "<topic>"]')`. Each process listens on one connection
-- and wakes the workers of that topic. PostgreSQL sends one of each payload per transaction, however
-- many rows it wrote. See README.md, "Work wake-ups".
--
-- A claim that takes a run and a lease renewal notify nobody: neither leaves work ready.
CREATE FUNCTION notify_work_ready() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  topic TEXT := TG_ARGV[0];
BEGIN
  IF topic = 'job' THEN
    topic := 'job:' || NEW.kind;
  END IF;

  PERFORM pg_notify('sixb_work', json_build_array(TG_TABLE_SCHEMA, topic)::text);
  RETURN NULL;
END
$$;

-- Runs are queued by an insert; one statement may queue a batch.
CREATE TRIGGER sync_runs_queued AFTER INSERT ON sync_runs
  FOR EACH STATEMENT EXECUTE FUNCTION notify_work_ready('sync');
CREATE TRIGGER pipeline_runs_queued AFTER INSERT ON pipeline_runs
  FOR EACH STATEMENT EXECUTE FUNCTION notify_work_ready('pipeline');
CREATE TRIGGER projection_runs_queued AFTER INSERT ON projection_runs
  FOR EACH STATEMENT EXECUTE FUNCTION notify_work_ready('projection');
CREATE TRIGGER workflow_runs_queued AFTER INSERT ON workflow_runs
  FOR EACH STATEMENT EXECUTE FUNCTION notify_work_ready('workflow');
CREATE TRIGGER workflow_agent_node_runs_queued AFTER INSERT ON workflow_agent_node_runs
  FOR EACH STATEMENT EXECUTE FUNCTION notify_work_ready('agent.node');
CREATE TRIGGER agent_runs_queued AFTER INSERT ON agent_runs
  FOR EACH ROW WHEN (NEW.status = 'queued')
  EXECUTE FUNCTION notify_work_ready('agent.turn');
-- A turn queued for a computer that moves to the cloud: its spec says where it runs.
CREATE TRIGGER agent_runs_ready AFTER UPDATE ON agent_runs FOR EACH ROW
  WHEN (NEW.status = 'queued' AND NEW.spec IS DISTINCT FROM OLD.spec)
  EXECUTE FUNCTION notify_work_ready('agent.turn');

-- A lease that ends earlier than it said was handed back: the next claim may take the run, at once
-- or after `available_at`. A run that ends lets the next one of its sync, pipeline, projection or
-- concurrency key start, so any change of status but to `running` counts.
CREATE TRIGGER workflow_agent_node_runs_ready AFTER UPDATE ON workflow_agent_node_runs FOR EACH ROW
  WHEN (NEW.execution_lease_expires_at < OLD.execution_lease_expires_at)
  EXECUTE FUNCTION notify_work_ready('agent.node');
CREATE TRIGGER sync_runs_ready AFTER UPDATE ON sync_runs FOR EACH ROW
  WHEN (NEW.execution_lease_expires_at < OLD.execution_lease_expires_at
    OR (NEW.status <> OLD.status AND NEW.status <> 'running'))
  EXECUTE FUNCTION notify_work_ready('sync');
CREATE TRIGGER pipeline_runs_ready AFTER UPDATE ON pipeline_runs FOR EACH ROW
  WHEN (NEW.execution_lease_expires_at < OLD.execution_lease_expires_at
    OR (NEW.status <> OLD.status AND NEW.status <> 'running'))
  EXECUTE FUNCTION notify_work_ready('pipeline');
CREATE TRIGGER projection_runs_ready AFTER UPDATE ON projection_runs FOR EACH ROW
  WHEN (NEW.execution_lease_expires_at < OLD.execution_lease_expires_at
    OR (NEW.status <> OLD.status AND NEW.status <> 'running'))
  EXECUTE FUNCTION notify_work_ready('projection');

-- A waiting workflow run is due at `wake_at`, and a queued child may start once admitted.
--
-- A run that starts waiting frees nothing: it keeps its place under its key, and its children
-- theirs. Its `wake_at` notifies only when due within 10 s of its transaction's start: an idle
-- worker looks again within 5 s (`WATCHED_IDLE_MS`) and finds a later one then, through
-- `nextReadyMs`. Otherwise each run that falls asleep would wake every worker into a look that
-- finds nothing. A run woken while it ran parks on the `wake_at` it kept, unchanged, and notifies
-- by its change of status.
CREATE TRIGGER workflow_runs_ready AFTER UPDATE ON workflow_runs FOR EACH ROW
  WHEN (NEW.execution_lease_expires_at < OLD.execution_lease_expires_at
    OR (NEW.status <> OLD.status AND NEW.status NOT IN ('running', 'waiting'))
    OR (NEW.wake_at < now() + interval '10 seconds'
      AND (NEW.wake_at IS DISTINCT FROM OLD.wake_at OR NEW.status <> OLD.status))
    OR (NEW.admitted_at IS NOT NULL AND NEW.admitted_at IS DISTINCT FROM OLD.admitted_at))
  EXECUTE FUNCTION notify_work_ready('workflow');

-- A job waits for a worker of its kind once it is put, retried, handed back or asked for again.
CREATE TRIGGER jobs_queued AFTER INSERT ON jobs FOR EACH ROW
  WHEN (NEW.state = 'waiting')
  EXECUTE FUNCTION notify_work_ready('job');
CREATE TRIGGER jobs_ready AFTER UPDATE ON jobs FOR EACH ROW
  WHEN (NEW.state = 'waiting'
    AND (OLD.state <> 'waiting' OR NEW.available_at < OLD.available_at))
  EXECUTE FUNCTION notify_work_ready('job');
