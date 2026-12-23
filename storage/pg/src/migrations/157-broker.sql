-- The broker's streams: what is only worth seeing live, such as an agent's reply as it is written.
-- UNLOGGED: they cost no WAL, and a crash that empties them loses nothing a run needs. See README.md,
-- "Broker".
--
-- `id` is drawn at random for each stream, and cursors name it: one made before a crash, or before
-- an idle stream was forgotten, can never point into the stream that took its place.
CREATE UNLOGGED TABLE broker_streams (
  project_id TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  id BIGINT NOT NULL DEFAULT floor(random() * 9007199254740991)::bigint,
  max_age_ms BIGINT,
  max_records BIGINT,
  max_bytes BIGINT,
  -- The newest record, and the bytes of every record there ever was.
  last BIGINT NOT NULL DEFAULT 0,
  bytes BIGINT NOT NULL DEFAULT 0,
  -- The newest record deleted.
  trimmed BIGINT NOT NULL DEFAULT 0,
  appended_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, stream_id)
  -- Every append updates its stream's row: room on the page keeps the index out of it.
) WITH (fillfactor = 50);

CREATE UNLOGGED TABLE broker_records (
  stream BIGINT NOT NULL,
  position BIGINT NOT NULL,
  name TEXT,
  key TEXT,
  payload TEXT NOT NULL,
  idempotency_key TEXT,
  -- The stream's bytes before this record.
  bytes_before BIGINT NOT NULL,
  published_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (stream, position)
);

-- The key first: a plan made before a stream filled up would find the key by reading the stream.
CREATE UNIQUE INDEX broker_records_idempotency ON broker_records (idempotency_key, stream)
  WHERE idempotency_key IS NOT NULL;

-- The newest record of a stream its retention has discarded, deleted yet or not. Age, count and
-- bytes all grow with the position, so what is retained starts at the first record within them all.
-- It returns a set of one: PostgreSQL makes that part of the query that calls it, where a function
-- of one value would be planned again at every call.
CREATE FUNCTION broker_floor(of broker_streams) RETURNS SETOF BIGINT LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    (
      SELECT position - 1 FROM broker_records
      WHERE stream = of.id
        AND position > greatest(of.trimmed, of.last - coalesce(of.max_records, of.last))
        AND (of.max_age_ms IS NULL
          OR published_at > statement_timestamp() - of.max_age_ms * interval '1 millisecond')
        AND (of.max_bytes IS NULL OR of.bytes - bytes_before <= of.max_bytes)
      ORDER BY position
      LIMIT 1
    ),
    of.last
  )
$$;

-- Appends to a stream, made if it is not there, and answers each record as stored: the first one,
-- for a key it already holds. Holding the stream's row to the end gives positions in the order they
-- become visible, so a reader past one never finds a smaller one later. It notifies nobody: the
-- process that appended does, after.
CREATE FUNCTION append_broker_records(
  of_project TEXT, of_stream TEXT, age_ms BIGINT, records BIGINT, stream_bytes BIGINT,
  names TEXT[], keys TEXT[], payloads TEXT[], idempotency_keys TEXT[]
) RETURNS SETOF broker_records LANGUAGE plpgsql
-- One plan for the life of a connection, instead of one for each call's values. It may be made while
-- the tables are empty, so it must not scan them.
SET plan_cache_mode = force_generic_plan
SET enable_seqscan = off
AS $$
DECLARE
  held broker_streams;
  stored broker_records;
  first BIGINT;
BEGIN
  LOOP
    SELECT * INTO held FROM broker_streams
    WHERE project_id = of_project AND stream_id = of_stream
    FOR NO KEY UPDATE;
    EXIT WHEN FOUND;

    INSERT INTO broker_streams (project_id, stream_id) VALUES (of_project, of_stream)
    ON CONFLICT DO NOTHING;
  END LOOP;
  first := held.last;
  held.max_age_ms := age_ms;
  held.max_records := records;
  held.max_bytes := stream_bytes;

  FOR entry IN 1..array_length(payloads, 1) LOOP
    IF idempotency_keys[entry] IS NOT NULL THEN
      SELECT * INTO stored FROM broker_records
      WHERE stream = held.id AND idempotency_key = idempotency_keys[entry];

      IF FOUND AND stored.published_at > clock_timestamp() - interval '2 minutes' THEN
        RETURN NEXT stored;
        CONTINUE;
      ELSIF FOUND THEN
        -- Past the window in which a key names one record: the key passes to the new one.
        UPDATE broker_records SET idempotency_key = NULL
        WHERE stream = held.id AND position = stored.position;
      END IF;
    END IF;

    INSERT INTO broker_records VALUES (
      held.id, held.last + 1, names[entry], keys[entry], payloads[entry], idempotency_keys[entry],
      held.bytes, clock_timestamp()
    )
    RETURNING * INTO stored;
    held.last := held.last + 1;
    held.bytes := held.bytes + octet_length(payloads[entry])
      + coalesce(octet_length(names[entry]), 0) + coalesce(octet_length(keys[entry]), 0);
    RETURN NEXT stored;
  END LOOP;

  -- Readers leave out what retention discarded, so it is deleted a few records at a time.
  IF held.last / 64 > first / 64 THEN
    SELECT * INTO held.trimmed FROM broker_floor(held);
    DELETE FROM broker_records WHERE stream = held.id AND position <= held.trimmed;
  END IF;

  UPDATE broker_streams
  SET max_age_ms = age_ms, max_records = records, max_bytes = stream_bytes, last = held.last,
    bytes = held.bytes, trimmed = held.trimmed, appended_at = clock_timestamp()
  WHERE project_id = of_project AND stream_id = of_stream;
END
$$;

-- One page of a stream: after a position, or backward from before one. A row says where the stream
-- was even when no record is left to read; a stream that is not there gives none. STABLE: each of
-- its statements sees what the caller's does, so the page and its bounds are of one moment.
CREATE FUNCTION read_broker_records(
  of_project TEXT, of_stream TEXT, start BIGINT, records INTEGER, backward BOOLEAN
) RETURNS TABLE (
  last BIGINT, floor BIGINT, stream BIGINT, "position" BIGINT, name TEXT, key TEXT, payload TEXT,
  published_at TIMESTAMPTZ
) LANGUAGE plpgsql STABLE
SET plan_cache_mode = force_generic_plan
SET enable_seqscan = off
AS $$
#variable_conflict use_column
DECLARE
  held broker_streams;
  discarded BIGINT;
BEGIN
  SELECT * INTO held FROM broker_streams
  WHERE project_id = of_project AND stream_id = of_stream;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT * INTO discarded FROM broker_floor(held);

  IF backward THEN
    RETURN QUERY
      SELECT held.last, discarded, held.id, record.*
      FROM (VALUES (true)) AS always LEFT JOIN (
        SELECT position, name, key, payload, published_at FROM broker_records
        WHERE stream = held.id AND position > discarded AND position < start
        ORDER BY position DESC
        LIMIT records
      ) AS record ON true
      ORDER BY record.position DESC;
  ELSE
    RETURN QUERY
      SELECT held.last, discarded, held.id, record.*
      FROM (VALUES (true)) AS always LEFT JOIN (
        SELECT position, name, key, payload, published_at FROM broker_records
        WHERE stream = held.id AND position > greatest(discarded, start)
        ORDER BY position
        LIMIT records
      ) AS record ON true
      ORDER BY record.position;
  END IF;
END
$$;
