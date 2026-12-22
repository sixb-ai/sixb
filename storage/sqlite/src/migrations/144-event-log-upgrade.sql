-- What the last orchestrator of the previous version may not have read before it stopped: it read the
-- broker only, which this version does not.

-- A project that has one goes on from the start of the log, not from where the log ends once the
-- first orchestrator that reads it starts: the lanes that one opens, whose names only the project's
-- code knows, start where the lane '*' is. Before 0.2.3 it left no heartbeat, only its outbox.
INSERT INTO event_log_readers (project_id, reader, lane, position)
SELECT project_id, 'orchestrator', '*', 0
FROM (
  SELECT project_id FROM maintenance_heartbeats WHERE owner = 'orchestrator'
  UNION
  SELECT project_id FROM ontology_outbox
);

-- What stays in the outbox is moved into the log, published or not. Events published more than five
-- minutes before the orchestrator's last sign of life have been read.
DELETE FROM ontology_outbox
WHERE published_at < strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(
  (
    SELECT beat_at FROM maintenance_heartbeats AS heartbeat
    WHERE heartbeat.project_id = ontology_outbox.project_id AND heartbeat.owner = 'orchestrator'
  ),
  'now'
), '-5 minutes');
