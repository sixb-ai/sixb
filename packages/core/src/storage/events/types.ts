import type { ReadonlyJsonObject } from "../../json"

/**
 * A place in a project's event log, as its storage writes it. It is opaque to whoever keeps one,
 * and means something only to the log it came from.
 */
export type EventCursor = string

/** An event as it is stored: what readers receive, but for the cursor the log gives it. */
export interface EventLogEntry {
  readonly type: string
  /** What the event is about, such as `Order:o-1`: `lastBefore` finds events by it. */
  readonly key: string
  readonly event: ReadonlyJsonObject
  /** Keeps the event once, for as long as the log holds it. */
  readonly idempotencyKey?: string
}

export interface LoggedEvent extends EventLogEntry {
  readonly cursor: EventCursor
}

export interface AppendEventsInput {
  readonly projectId: string
  readonly events: readonly EventLogEntry[]
}

export interface ReadEventsInput {
  readonly projectId: string
  /** Only events after it. Without it, from the oldest the log holds. */
  readonly after?: EventCursor
  /** Only events of these types. Without it, every event. */
  readonly types?: readonly string[]
  /** The most events a page holds. */
  readonly limit: number
}

export interface EventLogPage {
  /** Oldest first. With `types`, it may hold fewer than `limit`, even none, and have more after. */
  readonly events: readonly LoggedEvent[]
  /** Where the next page starts: past every event this one looked at, match or not. */
  readonly cursor: EventCursor
  /** Whether the log held events after `cursor` when the page was read. */
  readonly hasMore: boolean
}

export interface LastEventBeforeInput {
  readonly projectId: string
  readonly key: string
  readonly types: readonly string[]
  readonly before: EventCursor
}

export interface TrimEventsInput {
  readonly projectId: string
  /** Forgets events older than this, on the storage's clock. */
  readonly maxAgeMs: number
  /** Forgets an event once those after it hold this many bytes. */
  readonly maxBytes: number
}

export interface EventReaderInput {
  readonly projectId: string
  readonly reader: string
}

/** What a named reader has left to read. */
export interface EventReaderLag {
  readonly events: number
  /** When the oldest of them was committed. Null when there is none. */
  readonly since: Date | null
  /** The log forgot events this reader had not read: they are not among those it has left. */
  readonly missed: boolean
}

/** How far each named reader got, kept with the log so a restart continues where it was. */
export interface EventReaderStorage {
  /** Null until the reader first advances. */
  position(input: EventReaderInput): Promise<EventCursor | null>
  /** Never goes back: an earlier cursor changes nothing. */
  advance(input: EventReaderInput & { readonly cursor: EventCursor }): Promise<void>
  /** Null until the reader first advances. */
  lag(input: EventReaderInput): Promise<EventReaderLag | null>
}

/**
 * The log, inside a transaction: the events exist if, and only if, it commits. They have no place in
 * the log before, so this says nothing of it, and a transaction cannot read the log.
 */
export interface EventLogTransaction {
  /** An event whose `idempotencyKey` the log already holds is left out. */
  append(input: AppendEventsInput): Promise<void>
}

/**
 * A project's events, in one order every reader sees.
 *
 * - Events appended in a transaction exist if, and only if, it commits.
 * - They are ordered as their transactions committed: what one wrote before another began comes
 *   first. Within a transaction, in the order they were appended.
 * - A reader at a cursor receives every event that commits later, however long its transaction
 *   lasted, and no transaction delays the events of another.
 */
export interface EventLogStorage {
  /**
   * Appends events in a transaction of its own, and returns them where the log holds them, in the
   * order given. One whose `idempotencyKey` the log already holds is not stored again: the first
   * one is returned.
   */
  append(input: AppendEventsInput): Promise<readonly LoggedEvent[]>

  /**
   * A page after `after`, oldest first. Throws `StorageCursorExpiredError` when events after it were
   * trimmed, and for a cursor this log did not give.
   */
  read(input: ReadEventsInput): Promise<EventLogPage>

  /** The newest event of `key`, of these types, before `before`; null when the log holds none. */
  lastBefore(input: LastEventBeforeInput): Promise<LoggedEvent | null>

  /** Where the log ends: reading after it gives what comes next, and nothing else. */
  end(input: { readonly projectId: string }): Promise<EventCursor>

  readonly readers: EventReaderStorage

  /**
   * Forgets the oldest events, past an age or a size, and returns how many. A storage may keep the
   * events of one transaction together, until the last of them goes.
   */
  trim(input: TrimEventsInput): Promise<number>
}
