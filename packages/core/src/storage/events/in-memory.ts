import { formatEventCursor, parseEventCursor } from "./cursor"
import { assertEventCursorHeld } from "./rows"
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
} from "./types"

interface StoredEvent {
  readonly position: number
  readonly entry: EventLogEntry
  readonly bytes: number
  readonly loggedAt: Date
}

/** One project's log. Nothing in it is changed in place, so a snapshot shares what it holds. */
interface ProjectLog {
  readonly events: readonly StoredEvent[]
  /** The last position given, or trimmed. */
  readonly end: number
  readonly trimmed: number
  readonly readers: ReadonlyMap<string, number>
}

const EMPTY: ProjectLog = { events: [], end: 0, trimmed: 0, readers: new Map() }

/**
 * The log of a storage that runs one transaction at a time: an event's place is its number, given
 * as it is appended. The storage undoes it with the transaction.
 */
export class InMemoryEventLogStorage implements EventLogStorage {
  readonly readers: EventReaderStorage = {
    position: async (input) => {
      const position = this.log(input.projectId).readers.get(input.reader)
      return position === undefined ? null : formatEventCursor(position)
    },
    advance: async (input) => this.advance(input, input.cursor),
    lag: async (input) => this.lag(input),
  }

  private logs: ReadonlyMap<string, ProjectLog> = new Map()

  async append(input: AppendEventsInput): Promise<readonly LoggedEvent[]> {
    const log = this.log(input.projectId)
    const loggedAt = new Date()
    const added: StoredEvent[] = []

    const appended = input.events.map((event) => {
      const held = findByKey(log.events, event) ?? findByKey(added, event)
      if (held) return toLoggedEvent(held)

      const stored: StoredEvent = {
        position: log.end + added.length + 1,
        entry: structuredClone(event),
        bytes: Buffer.byteLength(JSON.stringify(event.event)),
        loggedAt,
      }
      added.push(stored)
      return toLoggedEvent(stored)
    })

    if (added.length > 0) {
      this.write(input.projectId, {
        ...log,
        events: [...log.events, ...added],
        end: log.end + added.length,
      })
    }
    return appended
  }

  async read(input: ReadEventsInput): Promise<EventLogPage> {
    const log = this.log(input.projectId)
    const after = input.after === undefined ? log.trimmed : this.position(log, input.after)

    const events: LoggedEvent[] = []
    let scanned = after
    for (const stored of eventsAfter(log, after)) {
      if (events.length === input.limit) {
        return { events, cursor: formatEventCursor(scanned), hasMore: true }
      }
      scanned = stored.position
      if (!input.types || input.types.includes(stored.entry.type))
        events.push(toLoggedEvent(stored))
    }
    return { events, cursor: formatEventCursor(scanned), hasMore: false }
  }

  async lastBefore(input: LastEventBeforeInput): Promise<LoggedEvent | null> {
    const [before = 0] = parseEventCursor(input.before, 1)
    const { events } = this.log(input.projectId)

    for (let index = events.length - 1; index >= 0; index -= 1) {
      const { position, entry } = events[index]!
      if (position >= before || entry.key !== input.key) continue
      if (input.types.includes(entry.type)) return toLoggedEvent(events[index]!)
    }
    return null
  }

  async end(input: { readonly projectId: string }): Promise<EventCursor> {
    return formatEventCursor(this.log(input.projectId).end)
  }

  async trim(input: TrimEventsInput): Promise<number> {
    const log = this.log(input.projectId)
    const oldest = Date.now() - input.maxAgeMs

    // From the newest: the first event past a limit goes, and every older one with it.
    let removed = log.events.length
    for (let newerBytes = 0; removed > 0; removed -= 1) {
      const stored = log.events[removed - 1]!
      if (stored.loggedAt.getTime() < oldest || newerBytes >= input.maxBytes) break
      newerBytes += stored.bytes
    }
    if (removed === 0) return 0

    this.write(input.projectId, {
      ...log,
      events: log.events.slice(removed),
      trimmed: log.events[removed - 1]!.position,
    })
    return removed
  }

  snapshot(): ReadonlyMap<string, ProjectLog> {
    return this.logs
  }

  restore(snapshot: ReadonlyMap<string, ProjectLog>): void {
    this.logs = snapshot
  }

  private advance(input: EventReaderInput, cursor: EventCursor): void {
    const log = this.log(input.projectId)
    const [position = 0] = parseEventCursor(cursor, 1)
    if (position < (log.readers.get(input.reader) ?? 0)) return

    this.write(input.projectId, {
      ...log,
      readers: new Map([...log.readers, [input.reader, position]]),
    })
  }

  private lag(input: EventReaderInput): EventReaderLag | null {
    const log = this.log(input.projectId)
    const position = log.readers.get(input.reader)
    if (position === undefined) return null

    const left = eventsAfter(log, position)
    return {
      events: left.length,
      since: left[0]?.loggedAt ?? null,
      missed: position < log.trimmed,
    }
  }

  /** The position a cursor names, if every event after it is still here. */
  private position(log: ProjectLog, cursor: EventCursor): number {
    const place = parseEventCursor(cursor, 1)
    assertEventCursorHeld(cursor, place, { trimmed: [log.trimmed], end: [log.end] })
    return place[0] ?? 0
  }

  private log(projectId: string): ProjectLog {
    return this.logs.get(projectId) ?? EMPTY
  }

  private write(projectId: string, log: ProjectLog): void {
    this.logs = new Map([...this.logs, [projectId, log]])
  }
}

/** The log as a transaction writes it: only `append`, which says nothing of where it will be. */
export function inMemoryEventLogTransaction(log: InMemoryEventLogStorage): EventLogTransaction {
  return {
    append: async (input) => {
      await log.append(input)
    },
  }
}

function findByKey(
  events: readonly StoredEvent[],
  { idempotencyKey }: EventLogEntry
): StoredEvent | undefined {
  if (idempotencyKey === undefined) return undefined
  return events.find(({ entry }) => entry.idempotencyKey === idempotencyKey)
}

function eventsAfter(log: ProjectLog, position: number): readonly StoredEvent[] {
  // Positions follow one another, so the first one left is found without a search.
  const first = log.events[0]?.position ?? 0
  return log.events.slice(Math.max(0, position - first + 1))
}

function toLoggedEvent({ position, entry }: StoredEvent): LoggedEvent {
  return { ...structuredClone(entry), cursor: formatEventCursor(position) }
}
