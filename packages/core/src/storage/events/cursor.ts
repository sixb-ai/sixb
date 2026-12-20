import { CursorFormat, comparePlaces } from "../cursor"
import type { EventCursor } from "./types"

/** A storage decides how many numbers place an event: one is enough when it writes one at a time. */
export const EVENT_CURSORS = new CursorFormat("e1")

/** Orders two cursors of one log: negative when `left` comes first. */
export function compareEventCursors(left: EventCursor, right: EventCursor): number {
  return comparePlaces(placeOf(left), placeOf(right))
}

function placeOf(cursor: EventCursor): readonly number[] {
  return cursor.split(".").slice(1).map(Number)
}
