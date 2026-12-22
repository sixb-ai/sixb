import {
  comparePlaces,
  EVENT_CURSORS,
  type EventLogRow,
  eventLogRow,
  parseEventLogRow,
} from "@sixb/core/internal/storage"
import type {
  AppendEventsInput,
  EventCursor,
  EventLogEntry,
  EventLogPage,
  EventLogStorage,
  EventLogTransaction,
  EventReaderInput,
  EventReaderLag,
  EventReaderStorage,
  LastEventBeforeInput,
  LoggedEvent,
  ReadEventsInput,
  TrimEventsInput,
} from "@sixb/core/storage"
import { type PgStoreClient, runPgRead, runPgTransaction } from "./transactions"

/** How many events a read of some types looks at before it answers, however few match. */
const FILTERED_SCAN_EVENTS = 2_000

/** How many batches one transaction gives a position to. */
const PLACE_BATCHES = 10_000

/** About how many events one transaction of a trim deletes. */
const TRIM_EVENTS = 10_000

/** The two numbers of a cursor: the batch's position, then the event's rank in its batch. */
interface Place {
  /** BIGINT, which the client returns as text. */
  readonly position: string
  readonly rank: number
}

type StoredEventRow = EventLogRow & Place

interface PageRow extends Omit<StoredEventRow, "type"> {
  /** Null on the one row of a page that matched nothing. */
  readonly type: string | null
  readonly trimmedPosition: string | null
  readonly trimmedRank: number | null
  readonly endPosition: string | null
  readonly endRank: number | null
  readonly scannedPosition: string | null
  readonly scannedRank: number | null
}

/**
 * A page of the project ($1) after a place ($2, $3): of the next $4 events, the first $6 of these
 * types ($5).
 *
 * One statement, so one snapshot: what it calls the end is what its events were read against.
 * `batches` stops once the batches before one hold a whole scan, so a page costs what it reads
 * however far the log goes on, and however many events a batch holds. It is planned each time: a
 * plan kept from when the log was almost empty reads all of it for each batch.
 */
const PAGE = `
  WITH bounds AS MATERIALIZED (
    SELECT trimmed.position AS trimmed_position, trimmed.rank AS trimmed_rank,
      last.position AS end_position, last.events AS end_rank,
      coalesce($2::bigint, trimmed.position, 0) AS start_position,
      coalesce($3::integer, trimmed.rank, 0) AS start_rank
    FROM (SELECT 1) AS one
    LEFT JOIN event_log_trims AS trimmed ON trimmed.project_id = $1
    LEFT JOIN LATERAL (
      SELECT position, events FROM event_log_placements
      WHERE project_id = $1 AND position IS NOT NULL
      ORDER BY position DESC
      LIMIT 1
    ) AS last ON true
  ), batches AS (
    SELECT position, batch, from_rank, sum(events - from_rank) OVER (
        ORDER BY position ROWS UNBOUNDED PRECEDING
      ) - (events - from_rank) AS before
    FROM (
      SELECT position, batch, events,
        CASE WHEN position = (SELECT start_position FROM bounds)
          THEN (SELECT start_rank FROM bounds) ELSE 0 END AS from_rank
      FROM event_log_placements
      WHERE project_id = $1 AND position >= (SELECT start_position FROM bounds)
      ORDER BY position
      LIMIT $4::integer + 1
    ) AS following
  ), scanned AS MATERIALIZED (
    SELECT batches.position, event.rank, event.type, event.key, event.event, event.idempotency_key
    FROM batches
    CROSS JOIN LATERAL (
      SELECT * FROM event_log
      WHERE project_id = $1 AND batch = batches.batch AND rank > batches.from_rank
      ORDER BY rank
      LIMIT $4::integer
    ) AS event
    WHERE batches.before < $4::integer
    ORDER BY batches.position, event.rank
    LIMIT $4::integer
  )
  SELECT bounds.trimmed_position AS "trimmedPosition", bounds.trimmed_rank AS "trimmedRank",
    bounds.end_position AS "endPosition", bounds.end_rank AS "endRank",
    last_scanned.position AS "scannedPosition", last_scanned.rank AS "scannedRank",
    matching.position, matching.rank, matching.type, matching.key, matching.event,
    matching.idempotency_key AS "idempotencyKey"
  FROM bounds
  LEFT JOIN LATERAL (
    SELECT position, rank FROM scanned ORDER BY position DESC, rank DESC LIMIT 1
  ) AS last_scanned ON true
  LEFT JOIN LATERAL (
    SELECT * FROM scanned
    WHERE $5::text[] IS NULL OR type = ANY($5::text[])
    ORDER BY position, rank
    LIMIT $6::integer
  ) AS matching ON true
  ORDER BY matching.position, matching.rank`

/**
 * The events of an append: its own, and those its keys named already. It is planned each time, as
 * `PAGE`, and finds each batch and each key on its own: statistics from when the log was almost empty
 * have one condition over both read the whole project.
 */
const APPENDED = `
  SELECT placed.position, event.rank, event.type, event.key, event.event,
    event.idempotency_key AS "idempotencyKey"
  FROM (
    SELECT own.* FROM unnest($2::bigint[]) AS appended (batch)
    CROSS JOIN LATERAL (
      SELECT * FROM event_log
      WHERE project_id = $1 AND batch = appended.batch AND idempotency_key IS NULL
      ORDER BY rank
      OFFSET 0
    ) AS own
    UNION ALL
    SELECT named.* FROM unnest($3::text[]) AS given (idempotency_key)
    CROSS JOIN LATERAL (
      SELECT * FROM event_log
      WHERE project_id = $1 AND idempotency_key = given.idempotency_key
      LIMIT 1
    ) AS named
  ) AS event
  CROSS JOIN LATERAL (
    SELECT position FROM event_log_placements
    WHERE project_id = $1 AND batch = event.batch
    LIMIT 1
  ) AS placed
  ORDER BY placed.position, event.rank`

/**
 * The event log on PostgreSQL. A transaction writes its events as batches, and a trigger notes the
 * order of commits (migration 154). Whoever reads first gives the batches their positions. See
 * README.md, "Event log".
 */
export class PgEventLogStorage implements EventLogStorage {
  readonly readers: EventReaderStorage

  /** `onAppended` is called once events are committed. */
  constructor(
    private readonly sql: PgStoreClient,
    private readonly onAppended: () => void
  ) {
    this.readers = new PgEventReaderStorage(sql)
  }

  async append(input: AppendEventsInput): Promise<readonly LoggedEvent[]> {
    if (input.events.length === 0) return []

    // One statement, so one transaction: it has committed once this returns.
    const batches = await appendEvents(this.sql, input)
    this.onAppended()
    await placeBatches(this.sql, input.projectId)

    const keys = input.events.flatMap(({ idempotencyKey }) => idempotencyKey ?? [])

    const rows = await this.sql.unsafe<StoredEventRow[]>(APPENDED, [
      input.projectId,
      [...batches],
      keys,
    ])

    // Those without a key are in the order they were given; the others are found by it.
    const byKey = new Map(rows.map((row) => [row.idempotencyKey, row]))
    const unkeyed = rows.filter((row) => row.idempotencyKey === null).values()
    return input.events.map(({ idempotencyKey }) => {
      const row = idempotencyKey === undefined ? unkeyed.next().value : byKey.get(idempotencyKey)
      if (!row) throw new Error("[SixbPg] An event was trimmed before its append returned.")
      return toLoggedEvent(row)
    })
  }

  async read(input: ReadEventsInput): Promise<EventLogPage> {
    const types = input.types ? [...input.types] : null
    const after = input.after === undefined ? null : EVENT_CURSORS.parse(input.after, 2)
    const scan = input.types ? Math.max(input.limit, FILTERED_SCAN_EVENTS) : input.limit
    await placeBatches(this.sql, input.projectId)

    const rows = await this.sql.unsafe<PageRow[]>(PAGE, [
      input.projectId,
      after?.[0] ?? null,
      after?.[1] ?? null,
      scan,
      types,
      input.limit + 1,
    ])

    const [bounds] = rows
    const trimmed = [Number(bounds?.trimmedPosition ?? 0), bounds?.trimmedRank ?? 0]
    const end = bounds?.endPosition ? [Number(bounds.endPosition), bounds.endRank ?? 0] : trimmed
    if (input.after !== undefined && after) {
      EVENT_CURSORS.assertHeld(input.after, after, { trimmed, end })
    }

    const matching = rows.filter((row): row is PageRow & StoredEventRow => row.type !== null)
    const events = matching.slice(0, input.limit).map(toLoggedEvent)

    // A match left for the next page is where it starts; otherwise it starts past the whole scan.
    if (matching.length > events.length) {
      return { events, cursor: events.at(-1)!.cursor, hasMore: true }
    }
    const scanned = bounds?.scannedPosition
      ? [Number(bounds.scannedPosition), bounds.scannedRank ?? 0]
      : (after ?? trimmed)
    return {
      events,
      cursor: EVENT_CURSORS.format(...scanned),
      hasMore: comparePlaces(scanned, end) < 0,
    }
  }

  async lastBefore(input: LastEventBeforeInput): Promise<LoggedEvent | null> {
    const [position = 0, rank = 0] = EVENT_CURSORS.parse(input.before, 2)
    const [row] = await this.sql<StoredEventRow[]>`
      SELECT placed.position, event.rank, event.type, event.key, event.event,
        event.idempotency_key AS "idempotencyKey"
      FROM event_log AS event
      JOIN event_log_placements AS placed USING (project_id, batch)
      WHERE event.project_id = ${input.projectId} AND event.key = ${input.key}
        AND event.type = ANY(${[...input.types]}::text[])
        AND (placed.position, event.rank) < (${position}::bigint, ${rank}::integer)
      ORDER BY placed.position DESC, event.rank DESC
      LIMIT 1
    `
    return row ? toLoggedEvent(row) : null
  }

  async end(input: { readonly projectId: string }): Promise<EventCursor> {
    await placeBatches(this.sql, input.projectId)
    return toCursor(await readEnd(this.sql, input.projectId))
  }

  /** Forgets whole batches, the oldest first, in transactions that each delete a bounded part. */
  async trim(input: TrimEventsInput): Promise<number> {
    await placeBatches(this.sql, input.projectId)
    const [oldest] = await runPgRead(
      this.sql,
      "scan",
      (sql) => sql<{ position: string | null }[]>`
        SELECT max(placed.position) AS position
        FROM (
          SELECT position, events, committed_at, sum(bytes) OVER (
            ORDER BY position DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ) AS newer_bytes
          FROM event_log_placements
          WHERE project_id = ${input.projectId} AND position IS NOT NULL
        ) AS placed
        LEFT JOIN (
          SELECT position, rank FROM event_log_readers
          WHERE project_id = ${input.projectId}
          ORDER BY position, rank
          LIMIT 1
        ) AS slowest ON true
        WHERE committed_at < clock_timestamp() - ${input.maxAgeMs}::float8 * interval '1 millisecond'
          OR newer_bytes >= CASE
            WHEN (placed.position, placed.events) > (slowest.position, slowest.rank)
            THEN ${input.maxUnreadBytes}::bigint
            ELSE ${input.maxBytes}::bigint
          END
      `
    )
    if (!oldest?.position) return 0

    let removed = 0
    for (;;) {
      const trimmed = await this.trimBatches(input.projectId, oldest.position)
      if (trimmed === 0) return removed
      removed += trimmed
    }
  }

  private trimBatches(projectId: string, through: string): Promise<number> {
    return runPgTransaction(this.sql, async (tx) => {
      const batches = await tx<{ position: string; batch: string; events: number }[]>`
        SELECT position, batch, events
        FROM (
          SELECT position, batch, events, sum(events) OVER (
            ORDER BY position ROWS UNBOUNDED PRECEDING
          ) - events AS before
          FROM (
            SELECT position, batch, events FROM event_log_placements
            WHERE project_id = ${projectId} AND position <= ${through}::bigint
            ORDER BY position
            LIMIT ${TRIM_EVENTS}
          ) AS oldest
        ) AS counted
        WHERE before < ${TRIM_EVENTS}
        ORDER BY position
      `
      const last = batches.at(-1)
      if (!last) return 0

      // First, so two trims of one project take turns, and the later one finds what is left.
      await tx`
        INSERT INTO event_log_trims (project_id, position, rank)
        VALUES (${projectId}, ${last.position}::bigint, ${last.events})
        ON CONFLICT (project_id) DO UPDATE
        SET position = EXCLUDED.position, rank = EXCLUDED.rank
        WHERE event_log_trims.position < EXCLUDED.position
      `
      const ids = batches.map(({ batch }) => batch)
      await tx`
        DELETE FROM event_log WHERE project_id = ${projectId} AND batch = ANY(${ids}::bigint[])
      `
      await tx`
        DELETE FROM event_log_placements
        WHERE project_id = ${projectId} AND position <= ${last.position}::bigint
      `
      return batches.reduce((events, batch) => events + batch.events, 0)
    })
  }
}

/** The log inside a transaction: its events take their place once it commits. */
export class PgEventLogTransaction implements EventLogTransaction {
  /** Whether it wrote any, for the storage to announce them after the commit. */
  appended = false

  constructor(private readonly sql: PgStoreClient) {}

  async append(input: AppendEventsInput): Promise<void> {
    if (input.events.length === 0) return

    this.appended = true
    await appendEvents(this.sql, input)
  }
}

class PgEventReaderStorage implements EventReaderStorage {
  constructor(private readonly sql: PgStoreClient) {}

  async open(
    input: EventReaderInput & { readonly lanes: readonly string[] }
  ): Promise<ReadonlyMap<string, EventCursor>> {
    const { projectId, reader } = input
    const lanes = [...input.lanes]
    await placeBatches(this.sql, projectId)

    return runPgTransaction(this.sql, async (tx) => {
      // The lane migration 155 left: everything logged since the upgrade is still to be read.
      const [upgraded] = await tx<Place[]>`
        SELECT position, rank FROM event_log_readers
        WHERE project_id = ${projectId} AND reader = ${reader} AND lane = '*'
      `
      const start = upgraded ?? (await readEnd(tx, projectId))

      // A lane that is there is written as it is: it is returned like the others, and a process that
      // opens other lanes meanwhile does not forget it before this commits.
      const opened = await tx<(Place & { readonly lane: string })[]>`
        INSERT INTO event_log_readers (project_id, reader, lane, position, rank)
        SELECT ${projectId}, ${reader}, lane, ${start.position}::bigint, ${start.rank}::integer
        FROM unnest(${lanes}::text[]) AS lane
        ORDER BY lane
        ON CONFLICT (project_id, reader, lane) DO UPDATE SET position = event_log_readers.position
        RETURNING lane, position, rank
      `
      await tx`
        DELETE FROM event_log_readers
        WHERE project_id = ${projectId} AND reader = ${reader} AND lane <> ALL(${lanes}::text[])
      `
      return new Map(opened.map((row) => [row.lane, toCursor(row)]))
    })
  }

  async advance(
    input: EventReaderInput & { readonly places: ReadonlyMap<string, EventCursor> }
  ): Promise<void> {
    const places = [...input.places].map(([lane, cursor]) => {
      const [position = 0, rank = 0] = EVENT_CURSORS.parse(cursor, 2)
      return { lane, position, rank }
    })

    // Locked in one order: two processes that read under one name move the same lanes.
    await this.sql`
      WITH held AS MATERIALIZED (
        SELECT reached.* FROM event_log_readers AS lane
        JOIN unnest(
          ${places.map(({ lane }) => lane)}::text[],
          ${places.map(({ position }) => position)}::bigint[],
          ${places.map(({ rank }) => rank)}::integer[]
        ) AS reached (lane, position, rank) USING (lane)
        WHERE lane.project_id = ${input.projectId} AND lane.reader = ${input.reader}
        ORDER BY lane.lane
        FOR NO KEY UPDATE OF lane
      )
      UPDATE event_log_readers AS lane SET position = held.position, rank = held.rank
      FROM held
      WHERE lane.project_id = ${input.projectId} AND lane.reader = ${input.reader}
        AND lane.lane = held.lane
        AND (lane.position, lane.rank) < (held.position, held.rank)
    `
  }

  async lag(input: EventReaderInput): Promise<EventReaderLag | null> {
    await placeBatches(this.sql, input.projectId)
    const [row] = await runPgRead(
      this.sql,
      "scan",
      (sql) => sql<
        { lane: string; events: string; since: Date | string | null; missed: boolean }[]
      >`
        SELECT slowest.lane,
          coalesce(sum(
            placed.events - CASE WHEN placed.position = slowest.position THEN slowest.rank ELSE 0 END
          ), 0) AS events,
          min(placed.committed_at) AS since,
          EXISTS (
            SELECT FROM event_log_trims AS trimmed
            WHERE trimmed.project_id = slowest.project_id
              AND (trimmed.position, trimmed.rank) > (slowest.position, slowest.rank)
          ) AS missed
        FROM (
          SELECT * FROM event_log_readers
          WHERE project_id = ${input.projectId} AND reader = ${input.reader}
          ORDER BY position, rank, lane
          LIMIT 1
        ) AS slowest
        LEFT JOIN event_log_placements AS placed ON placed.project_id = slowest.project_id
          AND (placed.position, placed.events) > (slowest.position, slowest.rank)
        GROUP BY slowest.project_id, slowest.lane, slowest.position, slowest.rank
      `
    )
    if (!row) return null
    return {
      lane: row.lane,
      events: Number(row.events),
      since: row.since === null ? null : new Date(row.since),
      missed: row.missed,
    }
  }
}

/** Where a project's log ends, among the batches that have a position. */
async function readEnd(sql: PgStoreClient, projectId: string): Promise<Place> {
  const [end] = await sql<Place[]>`
    (SELECT position, events AS rank FROM event_log_placements
      WHERE project_id = ${projectId} AND position IS NOT NULL
      ORDER BY position DESC LIMIT 1)
    UNION ALL
    SELECT position, rank FROM event_log_trims WHERE project_id = ${projectId}
    ORDER BY position DESC
    LIMIT 1
  `
  return end ?? { position: "0", rank: 0 }
}

/** Gives their positions to the batches that committed since the last time somebody read. */
async function placeBatches(sql: PgStoreClient, projectId: string): Promise<void> {
  await sql`CALL place_event_batches(${projectId}, ${PLACE_BATCHES})`
}

/**
 * Inserts events in one statement and returns the batches it wrote. An event with an idempotency
 * key is a batch of its own: the key may already be held, and a batch that lost its last event
 * would never be placed.
 */
async function appendEvents(
  sql: PgStoreClient,
  input: AppendEventsInput
): Promise<readonly string[]> {
  const batches = eventBatches(input.events)
  const rows = batches.flatMap((batch, index) => {
    const events = batch.map(eventLogRow)
    const bytes = events.reduce((total, row) => total + Buffer.byteLength(row.event), 0)
    return events.map((row, position) => ({
      ...row,
      batch: index + 1,
      rank: position + 1,
      batchBytes: position === events.length - 1 ? bytes : null,
    }))
  })

  const inserted = await sql<{ batch: string }[]>`
    WITH batches AS MATERIALIZED (
      SELECT number, nextval('event_log_batches') AS batch
      FROM generate_series(1, ${batches.length}::integer) AS number
    )
    INSERT INTO event_log (
      project_id, batch, rank, type, key, event, idempotency_key, batch_bytes
    )
    SELECT ${input.projectId}, batches.batch, entry.rank, entry.type, entry.key, entry.event,
      entry.idempotency_key, entry.batch_bytes
    FROM unnest(
      ${rows.map(({ batch }) => batch)}::integer[],
      ${rows.map(({ rank }) => rank)}::integer[],
      ${rows.map(({ type }) => type)}::text[],
      ${rows.map(({ key }) => key)}::text[],
      ${rows.map(({ event }) => event)}::text[],
      ${rows.map(({ idempotencyKey }) => idempotencyKey)}::text[],
      ${rows.map(({ batchBytes }) => batchBytes)}::bigint[]
    ) AS entry(number, rank, type, key, event, idempotency_key, batch_bytes)
    JOIN batches USING (number)
    -- Batches are placed in the order their last events are inserted.
    ORDER BY entry.number, entry.rank
    ON CONFLICT (project_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
    RETURNING batch
  `
  return [...new Set(inserted.map(({ batch }) => batch))]
}

function eventBatches(events: readonly EventLogEntry[]): readonly (readonly EventLogEntry[])[] {
  const batches: EventLogEntry[][] = []
  for (const event of events) {
    const last = batches.at(-1)
    const joins = event.idempotencyKey === undefined && last?.[0]?.idempotencyKey === undefined

    if (last && joins) last.push(event)
    else batches.push([event])
  }
  return batches
}

function toLoggedEvent(row: StoredEventRow): LoggedEvent {
  return parseEventLogRow(row, toCursor(row))
}

function toCursor({ position, rank }: Place): EventCursor {
  return EVENT_CURSORS.format(Number(position), rank)
}
