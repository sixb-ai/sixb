import { isSixbApiError } from "@sixb/client"
import type { LogsBuilder, SixbLogLine } from "@sixb/client/logs"

const PAGE = 200
/** How many lines a reader who follows the latest ones keeps. */
const KEPT = 2000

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
  readonly loadOlder: () => void
  readonly loadNewer: () => void
  /** Whether the reader is at the latest lines, so those that scrolled far off can go. */
  readonly follow: (following: boolean) => void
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
  let paging = false
  // What an earlier place asked for is no longer wanted.
  let place = 0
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
        const lines = [line, ...current.lines]
        const kept = following && lines.length > KEPT
        update(kept ? { lines: lines.slice(0, KEPT), hasOlder: true } : { lines })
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
      if (here === place && change) update(change)
    } catch (error) {
      // Its place in the logs is past what they keep: nothing older is left.
      const gone = isSixbApiError(error) && error.status >= 400 && error.status < 500
      if (here === place && gone) update({ hasOlder: false })
    } finally {
      if (here === place) paging = false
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
    loadOlder: () => {
      const beforeCursor = current.lines.at(-1)?.cursor
      if (!current.hasOlder || !beforeCursor) return
      void page(async () => {
        const { lines, hasMore } = await builder.tail({ beforeCursor, limit: PAGE })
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
    follow: (value) => {
      following = value
    },
  }
}
