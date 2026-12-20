import { comparePlaces, EventCursorExpiredError, formatEventCursor } from "./cursor"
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

/** Throws when events after `cursor` were trimmed, or when it lies past the log's end. */
export function assertEventCursorHeld(
  cursor: EventCursor,
  place: readonly number[],
  log: { readonly trimmed: readonly number[]; readonly end: readonly number[] }
): void {
  if (comparePlaces(place, log.trimmed) < 0 || comparePlaces(place, log.end) > 0) {
    throw new EventCursorExpiredError(cursor, formatEventCursor(...log.trimmed))
  }
}
