import type { Database } from "bun:sqlite"
import {
  EVENT_CURSORS,
  type EventLogRow,
  eventLogRow,
  parseEventLogRow,
} from "@sixb/core/internal/storage"
import type {
  AppendEventsInput,
  EventCursor,
  EventLogPage,
  EventLogStorage,
  EventReaderInput,
  EventReaderLag,
  EventReaderStorage,
  LastEventBeforeInput,
  LoggedEvent,
  ReadEventsInput,
  TrimEventsInput,
} from "@sixb/core/storage"
import type { SqliteStoreConnection } from "./transactions"

const EVENT_COLUMNS = `position, type, key, event, idempotency_key AS "idempotencyKey"`

type StoredEventRow = EventLogRow & { readonly position: number }

/** The event log on SQLite, on this process's clock. Its cursors hold an event's number. */
export class SqliteEventLogStorage implements EventLogStorage {
  readonly readers: EventReaderStorage
  private readonly db: Database

  constructor(connection: SqliteStoreConnection) {
    this.db = connection.db
    this.readers = new SqliteEventReaderStorage(connection.db)
  }

  async append(input: AppendEventsInput): Promise<readonly LoggedEvent[]> {
    const loggedAt = new Date().toISOString()
    const insert = this.db.query(
      `INSERT INTO event_log (project_id, type, key, event, bytes, idempotency_key, logged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING ${EVENT_COLUMNS}`
    )
    const held = this.db.query(
      `SELECT ${EVENT_COLUMNS} FROM event_log WHERE project_id = ? AND idempotency_key = ?`
    )

    return this.db
      .transaction(() =>
        input.events.map((entry) => {
          const { type, key, event, idempotencyKey } = eventLogRow(entry)
          const bytes = Buffer.byteLength(event)
          const row =
            insert.get(input.projectId, type, key, event, bytes, idempotencyKey, loggedAt) ??
            held.get(input.projectId, idempotencyKey)
          return toLoggedEvent(row as StoredEventRow)
        })
      )
      .immediate()
  }

  async read(input: ReadEventsInput): Promise<EventLogPage> {
    // One snapshot: another process may append between the statements.
    return this.db.transaction(() => this.page(input))()
  }

  async lastBefore(input: LastEventBeforeInput): Promise<LoggedEvent | null> {
    const row = this.db
      .query(
        `SELECT ${EVENT_COLUMNS} FROM event_log
         WHERE project_id = ? AND key = ? AND position < ?
           AND type IN (${input.types.map(() => "?").join(", ")})
         ORDER BY position DESC
         LIMIT 1`
      )
      .get(input.projectId, input.key, parsePosition(input.before), ...input.types)
    return row ? toLoggedEvent(row as StoredEventRow) : null
  }

  async end(input: { readonly projectId: string }): Promise<EventCursor> {
    return EVENT_CURSORS.format(readBounds(this.db, input.projectId).end)
  }

  async trim(input: TrimEventsInput): Promise<number> {
    const before = new Date(Date.now() - input.maxAgeMs).toISOString()

    return this.db
      .transaction(() => {
        const oldest = this.db
          .query(
            `SELECT max(position) AS position FROM (
               SELECT position, logged_at, sum(bytes) OVER (
                 ORDER BY position DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
               ) AS newer_bytes
               FROM event_log WHERE project_id = ?1
             ) WHERE logged_at < ?2 OR newer_bytes >= iif(
               position > (SELECT min(position) FROM event_log_readers WHERE project_id = ?1), ?4, ?3
             )`
          )
          .get(input.projectId, before, input.maxBytes, input.maxUnreadBytes) as {
          readonly position: number | null
        }
        if (oldest.position === null) return 0

        this.db
          .query(
            `INSERT INTO event_log_trims (project_id, position) VALUES (?, ?)
             ON CONFLICT (project_id) DO UPDATE SET position = excluded.position`
          )
          .run(input.projectId, oldest.position)
        return this.db
          .query("DELETE FROM event_log WHERE project_id = ? AND position <= ?")
          .run(input.projectId, oldest.position).changes
      })
      .immediate()
  }

  private page(input: ReadEventsInput): EventLogPage {
    const { trimmed, end } = readBounds(this.db, input.projectId)
    const after = input.after === undefined ? trimmed : parsePosition(input.after)
    if (input.after !== undefined) {
      EVENT_CURSORS.assertHeld(input.after, [after], { trimmed: [trimmed], end: [end] })
    }

    const types = input.types ?? []
    const ofTypes = input.types ? `AND type IN (${types.map(() => "?").join(", ")})` : ""
    const rows = this.db
      .query(
        `SELECT ${EVENT_COLUMNS} FROM event_log
         WHERE project_id = ? AND position > ? ${ofTypes}
         ORDER BY position
         LIMIT ?`
      )
      .all(input.projectId, after, ...types, input.limit + 1) as StoredEventRow[]

    const events = rows.slice(0, input.limit).map(toLoggedEvent)
    if (rows.length > events.length) {
      return { events, cursor: events.at(-1)!.cursor, hasMore: true }
    }
    // Nothing else matches up to the end, so the next page starts there.
    return { events, cursor: EVENT_CURSORS.format(end), hasMore: false }
  }
}

class SqliteEventReaderStorage implements EventReaderStorage {
  constructor(private readonly db: Database) {}

  async open(
    input: EventReaderInput & { readonly lanes: readonly string[] }
  ): Promise<ReadonlyMap<string, EventCursor>> {
    const { projectId, reader, lanes } = input
    const add = this.db.query(
      `INSERT INTO event_log_readers (project_id, reader, lane, position) VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id, reader, lane) DO NOTHING`
    )

    return this.db
      .transaction(() => {
        // The lane migration 144 left: everything logged since the upgrade is still to be read.
        const start = this.places(input).get("*") ?? readBounds(this.db, projectId).end
        for (const lane of lanes) add.run(projectId, reader, lane, start)

        this.db
          .query(
            `DELETE FROM event_log_readers
             WHERE project_id = ? AND reader = ?
               AND lane NOT IN (${lanes.map(() => "?").join(", ")})`
          )
          .run(projectId, reader, ...lanes)
        return new Map(
          [...this.places(input)].map(([lane, position]) => [lane, EVENT_CURSORS.format(position)])
        )
      })
      .immediate()
  }

  async advance(
    input: EventReaderInput & { readonly places: ReadonlyMap<string, EventCursor> }
  ): Promise<void> {
    const move = this.db.query(
      `UPDATE event_log_readers SET position = ?4
       WHERE project_id = ?1 AND reader = ?2 AND lane = ?3 AND position < ?4`
    )
    this.db
      .transaction(() => {
        for (const [lane, cursor] of input.places) {
          move.run(input.projectId, input.reader, lane, parsePosition(cursor))
        }
      })
      .immediate()
  }

  async lag(input: EventReaderInput): Promise<EventReaderLag | null> {
    const [furthestBehind] = this.places(input)
    if (!furthestBehind) return null
    const [lane, position] = furthestBehind

    const left = this.db
      .query(
        `SELECT count(*) AS events, min(logged_at) AS since,
           EXISTS (
             SELECT 1 FROM event_log_trims WHERE project_id = ?1 AND position > ?2
           ) AS missed
         FROM event_log
         WHERE project_id = ?1 AND position > ?2`
      )
      .get(input.projectId, position) as {
      readonly events: number
      readonly since: string | null
      readonly missed: number
    }
    return {
      lane,
      events: left.events,
      since: left.since === null ? null : new Date(left.since),
      missed: left.missed === 1,
    }
  }

  /** Where each lane is, the one furthest behind first. */
  private places(input: EventReaderInput): ReadonlyMap<string, number> {
    const rows = this.db
      .query(
        `SELECT lane, position FROM event_log_readers
         WHERE project_id = ? AND reader = ?
         ORDER BY position, lane`
      )
      .all(input.projectId, input.reader) as { readonly lane: string; readonly position: number }[]
    return new Map(rows.map(({ lane, position }) => [lane, position]))
  }
}

/** The last event the log forgot, and the last one it holds. */
function readBounds(
  db: Database,
  projectId: string
): { readonly trimmed: number; readonly end: number } {
  const row = db
    .query(
      `SELECT (SELECT position FROM event_log_trims WHERE project_id = ?1) AS trimmed,
         (SELECT max(position) FROM event_log WHERE project_id = ?1) AS last`
    )
    .get(projectId) as { readonly trimmed: number | null; readonly last: number | null }

  const trimmed = row.trimmed ?? 0
  return { trimmed, end: row.last ?? trimmed }
}

function parsePosition(cursor: EventCursor): number {
  return EVENT_CURSORS.parse(cursor, 1)[0]!
}

function toLoggedEvent(row: StoredEventRow): LoggedEvent {
  return parseEventLogRow(row, EVENT_CURSORS.format(row.position))
}
