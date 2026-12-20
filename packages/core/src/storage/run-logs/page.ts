import type { StoredLogLine } from "../../logging/types"
import { LOG_CURSORS } from "./rows"
import type { LogPage } from "./types"

/** The last line trimmed and the last one written, by their places. */
export interface LogBounds {
  readonly trimmed: number
  readonly end: number
}

/** The place a page starts from: a cursor's, if every line past it is still here. */
export function logPageStart(
  cursor: string | undefined,
  otherwise: number,
  bounds: LogBounds
): number {
  if (cursor === undefined) return otherwise

  const place = LOG_CURSORS.parse(cursor, 1)
  LOG_CURSORS.assertHeld(cursor, place, { trimmed: [bounds.trimmed], end: [bounds.end] })
  return place[0]!
}

/**
 * The page a storage read: its matches in the order it looked, one more than the limit when there
 * was one. Nothing else matches past the last page, so the next one starts at the end it reached.
 */
export function logPage(
  direction: "forward" | "backward",
  matches: readonly StoredLogLine[],
  input: { readonly limit: number; readonly bounds: LogBounds }
): LogPage {
  const lines = matches.slice(0, input.limit)
  const hasMore = matches.length > lines.length
  const reached = direction === "forward" ? input.bounds.end : input.bounds.trimmed

  return {
    cursor: hasMore ? lines.at(-1)!.cursor : LOG_CURSORS.format(reached),
    lines: direction === "forward" ? lines : lines.reverse(),
    hasMore,
  }
}
