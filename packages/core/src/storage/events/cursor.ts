import type { EventCursor } from "./types"

/** Names the format, so a cursor kept from a broker never reads as a place in the log. */
const VERSION = "e1"

/**
 * Raised when a cursor no longer says what comes after it: the events after it were trimmed, or it
 * is not a cursor of this log. Whoever held it missed events, and reads the current state instead.
 */
export class EventCursorExpiredError extends Error {
  override readonly name = "EventCursorExpiredError"

  constructor(
    readonly cursor: EventCursor,
    /** The last event the log forgot, when the cursor is one of its own. */
    readonly lastTrimmed?: EventCursor
  ) {
    super(
      `[Sixb] Event cursor '${cursor}' has expired: events after it may be gone from the log. Read the current state, then continue from the log's latest cursor.`
    )
  }
}

/** A cursor made of the numbers that place an event in its storage, most significant first. */
export function formatEventCursor(...place: readonly (number | bigint)[]): EventCursor {
  return [VERSION, ...place].join(".")
}

/** The `count` numbers of a cursor `formatEventCursor` wrote; any other cursor is expired. */
export function parseEventCursor(cursor: EventCursor, count: number): readonly number[] {
  const [version, ...parts] = cursor.split(".")
  const place = parts.map(Number)
  const valid =
    version === VERSION &&
    parts.length === count &&
    parts.every((part, index) => /^\d+$/.test(part) && Number.isSafeInteger(place[index]))
  if (!valid) throw new EventCursorExpiredError(cursor)

  return place
}

/** Orders two cursors of one log: negative when `left` comes first. */
export function compareEventCursors(left: EventCursor, right: EventCursor): number {
  return comparePlaces(placeOf(left), placeOf(right))
}

/** Orders two places in a log, most significant number first. */
export function comparePlaces(left: readonly number[], right: readonly number[]): number {
  const differs = left.findIndex((value, index) => value !== right[index])
  return differs === -1 ? 0 : left[differs]! - right[differs]!
}

function placeOf(cursor: EventCursor): readonly number[] {
  return cursor.split(".").slice(1).map(Number)
}
