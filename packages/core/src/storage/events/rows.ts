import type { EventCursor, EventLogEntry, LoggedEvent } from "./types"

/** How a SQL storage holds an entry: the event is JSON text, as it was written. */
export interface EventLogRow {
  readonly type: string
  readonly key: string
  readonly event: string
  readonly idempotencyKey: string | null
}

export function eventLogRow(entry: EventLogEntry): EventLogRow {
  return {
    type: entry.type,
    key: entry.key,
    event: JSON.stringify(entry.event),
    idempotencyKey: entry.idempotencyKey ?? null,
  }
}

export function parseEventLogRow(row: EventLogRow, cursor: EventCursor): LoggedEvent {
  return {
    cursor,
    type: row.type,
    key: row.key,
    event: JSON.parse(row.event),
    ...(row.idempotencyKey === null ? {} : { idempotencyKey: row.idempotencyKey }),
  }
}
