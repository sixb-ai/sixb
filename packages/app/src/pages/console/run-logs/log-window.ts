import { isSixbApiError } from "@sixb/client"
import type { LogsBuilder, SixbLogLine } from "@sixb/client/logs"

const PAGE = 200
/** The most lines a request asks for. */
const LONGEST_PAGE = 1000
/** How many lines the list loads by itself. Past them the reader asks for older ones. */
export const LOADED_ALONE = 10_000
/** How many lines a reader who follows the latest ones keeps. */
const KEPT = 2000
/** And how many it may come to for one who has scrolled down, whose lines stay where they are. */
const KEPT_AWAY = 2 * KEPT

/** The lines on the page: a run of them without a gap, which grows at both ends. */
export interface LogWindow {
  /** Newest first. */
  readonly lines: readonly SixbLogLine[]
  readonly loaded: boolean
  readonly hasOlder: boolean
  /** It is at an earlier time, so lines it does not have are newer. */
  readonly hasNewer: boolean
  /** Undefined while it is at an earlier time. */
  readonly connection?: "connecting" | "live" | "disconnected"
  /** Why the lines could not be loaded. */
  readonly error?: unknown
  /** The line the last jump went to, for the list to scroll to: a new object for each jump. */
  readonly target?: { readonly cursor: string }
}

export interface LogWindowStore {
  readonly get: () => LogWindow
  readonly subscribe: (listener: () => void) => () => void
  /** Loads the latest lines and follows them, until the function it returns is called. */
  readonly open: () => () => void
  /** Goes to the last line stored before a time, or to the latest one. */
  readonly goTo: (time?: Date) => void
  /** Goes again to the place that could not be loaded. */
  readonly retry: () => void
  /** `lines` is how many it takes to fill the page, where many of them are one row. */
  readonly loadOlder: (lines?: number) => void
  readonly loadNewer: () => void
  /**
   * Whether the reader is at the latest lines, so those that scrolled far off can go: all but the
   * first `needed`, which fill the page.
   */
  readonly follow: (following: boolean, needed?: number) => void
}

const EMPTY: LogWindow = { lines: [], loaded: false, hasOlder: false, hasNewer: false }

/**
 * The lines of one filter around a place in the logs. It begins at the latest and follows them.
 * At an earlier time it holds what is on both sides of it, and follows again once the reader has
 * scrolled back up to the latest.
 */
export function createLogWindow(builder: LogsBuilder): LogWindowStore {
  const listeners = new Set<() => void>()
  let current = EMPTY
  let following = true
  let needed = 0
  /** How many lines a reader who scrolled away may come to have. */
  let keptAway = KEPT_AWAY
  let paging = false
  // What an earlier place asked for is no longer wanted.
  let place = 0
  let asked: Date | undefined
  let stop: (() => void) | undefined

  const update = (change: Partial<LogWindow>) => {
    current = { ...current, ...change }
    for (const listener of listeners) listener()
  }

  const leave = () => {
    place += 1
    paging = false
    stop?.()
    stop = undefined
  }

  const listen = (afterCursor: string | undefined) => {
    stop = builder.subscribe(
      (line) => {
        // What comes in from here on is loaded once they scroll back up to it.
        if (!following && current.lines.length >= keptAway) {
          stop?.()
          stop = undefined
          update({ hasNewer: true, connection: undefined })
          return
        }
        const lines = [line, ...current.lines]
        const kept = Math.max(KEPT, needed + 1)
        // Not while older ones load: they go on from the last line here.
        const cut = following && !paging && lines.length > kept
        update(cut ? { lines: lines.slice(0, kept), hasOlder: true } : { lines })
      },
      {
        ...(afterCursor === undefined ? {} : { afterCursor }),
        onStateChange: ({ connected, error }) =>
          update({ connection: connected ? "live" : error ? "disconnected" : "connecting" }),
        // Lines were removed before they arrived here: what is on the page has a gap after it.
        onReset: () => goTo(),
      }
    )
  }

  const goTo = async (time?: Date) => {
    leave()
    asked = time
    const here = place
    try {
      const [older, newer] = await Promise.all([
        builder.tail({ limit: PAGE, ...(time ? { to: time } : {}) }),
        time ? builder.read({ limit: PAGE, from: time }) : undefined,
      ])
      if (here !== place) return

      const lines = [...older.lines, ...(newer?.lines ?? [])]
      const cursor = (older.lines.at(-1) ?? lines[0])?.cursor
      const hasNewer = newer?.hasMore ?? false
      update({
        lines: lines.reverse(),
        loaded: true,
        hasOlder: older.hasMore,
        hasNewer,
        connection: hasNewer ? undefined : "connecting",
        error: undefined,
        target: cursor === undefined ? undefined : { cursor },
      })
      if (!hasNewer) listen(lines[0]?.cursor ?? newer?.cursor ?? older.cursor)
    } catch (error) {
      if (here !== place) return
      update({ loaded: true, connection: "disconnected", error })
    }
  }

  const page = async (load: () => Promise<Partial<LogWindow> | undefined>) => {
    if (paging) return
    paging = true
    const here = place
    try {
      const change = await load()
      if (here !== place) return
      // First, since the list may ask for more as soon as it has these.
      paging = false
      if (change) update(change)
    } catch (error) {
      if (here !== place) return
      paging = false
      // Its place in the logs is past what they keep: nothing older is left.
      const gone = isSixbApiError(error) && error.status >= 400 && error.status < 500
      if (gone) update({ hasOlder: false })
    }
  }

  return {
    get: () => current,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    open: () => {
      void goTo()
      return leave
    },
    goTo: (time) => void goTo(time),
    retry: () => void goTo(asked),
    loadOlder: (wanted = PAGE) => {
      const beforeCursor = current.lines.at(-1)?.cursor
      if (!current.hasOlder || !beforeCursor) return
      void page(async () => {
        const limit = Math.min(LONGEST_PAGE, Math.max(PAGE, Math.ceil(wanted)))
        const { lines, hasMore } = await builder.tail({ beforeCursor, limit })
        return { lines: [...current.lines, ...[...lines].reverse()], hasOlder: hasMore }
      })
    },
    loadNewer: () => {
      const afterCursor = current.lines[0]?.cursor
      if (!current.hasNewer || !afterCursor) return
      const here = place
      void page(async () => {
        const { lines, hasMore, cursor } = await builder.read({ afterCursor, limit: PAGE })
        if (here !== place) return undefined
        if (!hasMore) listen(lines.at(-1)?.cursor ?? cursor ?? afterCursor)
        return { lines: [...[...lines].reverse(), ...current.lines], hasNewer: hasMore }
      })
    },
    follow: (value, count = 0) => {
      if (following && !value) keptAway = Math.max(KEPT_AWAY, current.lines.length + KEPT)
      following = value
      needed = count
    },
  }
}

/** A stretch of the logs around a line, oldest first. */
export interface LogPart {
  readonly lines: readonly SixbLogLine[]
  /** There are more, before or after these. How many is not known. */
  readonly moreBefore: boolean
  readonly moreAfter: boolean
}

/** Up to `limit` lines on both sides of a place, with the one at that place if it is still there. */
export async function linesAround(
  builder: LogsBuilder,
  cursor: string,
  limit: number
): Promise<LogPart> {
  const before = await builder.tail({ beforeCursor: cursor, limit: limit / 2 })
  // Read from the line before it, since a read leaves out the line it starts at.
  const afterCursor = before.lines.at(-1)?.cursor
  const from = await builder.read({
    limit: limit / 2,
    ...(afterCursor === undefined ? {} : { afterCursor }),
  })
  return {
    lines: [...before.lines, ...from.lines],
    moreBefore: before.hasMore,
    moreAfter: from.hasMore,
  }
}
