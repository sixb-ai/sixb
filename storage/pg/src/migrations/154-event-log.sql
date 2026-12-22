-- What happened in each project, in one order every reader sees, written in the transaction that
-- caused it. See README.md, "Event log".
CREATE SEQUENCE event_log_batches;

-- `batch` groups events appended together. Only a batch's last event has `batch_bytes`, the size of
-- the whole batch: storing it is what has the batch placed at COMMIT.
CREATE TABLE event_log (
  project_id TEXT NOT NULL,
  batch BIGINT NOT NULL,
  rank INTEGER NOT NULL CHECK (rank > 0),
  type TEXT NOT NULL,
  key TEXT NOT NULL,
  event TEXT NOT NULL,
  idempotency_key TEXT,
  batch_bytes BIGINT,
  PRIMARY KEY (project_id, batch, rank)
);

CREATE UNIQUE INDEX event_log_idempotency ON event_log (project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
-- The key first: on the project first, statistics older than a burst make this index look as good as
-- the primary key to find a batch, and it reads the whole project.
CREATE INDEX event_log_key ON event_log (key, project_id);

-- Where each batch is in its project's log: a row is added as its transaction commits, and its
-- position is set once, by the first reader that looks after.
CREATE TABLE event_log_placements (
  project_id TEXT NOT NULL,
  batch BIGINT NOT NULL,
  ticket BIGINT NOT NULL,
  position BIGINT,
  events INTEGER NOT NULL,
  bytes BIGINT NOT NULL,
  committed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, batch)
);

CREATE UNIQUE INDEX event_log_placed ON event_log_placements (project_id, position)
  WHERE position IS NOT NULL;
CREATE INDEX event_log_unplaced ON event_log_placements (project_id, ticket, batch)
  WHERE position IS NULL;

-- The last event each project's log forgot.
CREATE TABLE event_log_trims (
  project_id TEXT PRIMARY KEY,
  position BIGINT NOT NULL,
  rank INTEGER NOT NULL
);

-- How far each lane of each named reader got.
CREATE TABLE event_log_readers (
  project_id TEXT NOT NULL,
  reader TEXT NOT NULL,
  lane TEXT NOT NULL,
  position BIGINT NOT NULL,
  rank INTEGER NOT NULL,
  PRIMARY KEY (project_id, reader, lane)
);

-- Each transaction that logs draws one number. The sequence keeps no cache: a number drawn later is
-- always larger, whichever connection draws it.
CREATE SEQUENCE event_log_tickets;

-- Runs inside COMMIT, once the transaction has done all its work, and waits for nobody. A ticket
-- drawn any sooner would put a transaction that then waited for another one before it.
CREATE FUNCTION add_event_batch() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  drawn BIGINT := nullif(current_setting('sixb.event_log_ticket', true), '')::bigint;
BEGIN
  IF drawn IS NULL THEN
    drawn := nextval('event_log_tickets');
    PERFORM set_config('sixb.event_log_ticket', drawn::text, true);
  END IF;

  INSERT INTO event_log_placements (project_id, batch, ticket, events, bytes)
  VALUES (NEW.project_id, NEW.batch, drawn, NEW.rank, NEW.batch_bytes);
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER event_log_committed AFTER INSERT ON event_log
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.batch_bytes IS NOT NULL)
  EXECUTE FUNCTION add_event_batch();

-- Gives a position to every batch that committed and has none, in the order of their tickets, at
-- most `step` in each transaction. Those that commit meanwhile may be left for the next call.
CREATE PROCEDURE place_event_batches(of_project TEXT, step INTEGER) LANGUAGE plpgsql AS $$
DECLARE
  last BIGINT;
  next BIGINT;
  placed INTEGER := step;
BEGIN
  -- Plans are kept for the life of a connection, and one made while the log was almost empty would
  -- read all of it: each statement goes by an index, whatever the size of the table.
  SET LOCAL enable_seqscan = off;
  WHILE placed = step AND (
    SELECT min(ticket) FROM event_log_placements WHERE project_id = of_project AND position IS NULL
  ) IS NOT NULL LOOP
    COMMIT;
    SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
    SET LOCAL enable_seqscan = off;
    PERFORM pg_advisory_xact_lock(
      hashtextextended(json_build_array('event_log', current_schema(), of_project)::text, 0)
    );

    -- From here on, statements see the positions given by whoever held the lock before.
    last := greatest(
      (SELECT max(position) FROM event_log_placements WHERE project_id = of_project),
      (SELECT position FROM event_log_trims WHERE project_id = of_project),
      0
    );

    -- One row at a time, each found by its key: one statement for all could be planned to compare
    -- every row with every other.
    placed := 0;
    FOR next IN
      SELECT batch FROM event_log_placements
      WHERE project_id = of_project AND position IS NULL
      ORDER BY ticket, batch
      LIMIT step
    LOOP
      placed := placed + 1;
      UPDATE event_log_placements SET position = last + placed
      WHERE project_id = of_project AND batch = next;
    END LOOP;
    COMMIT;
    -- The commit undid it, and the loop's condition is planned here too.
    SET LOCAL enable_seqscan = off;
  END LOOP;
END
$$;
