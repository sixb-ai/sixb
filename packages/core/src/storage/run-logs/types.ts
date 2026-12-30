import type {
  LogLevel,
  LogRecord,
  LogRunRef,
  SixbRunKind,
  StoredLogLine,
} from "../../logging/types"

/** A place in a project's logs, as its storage writes it. Opaque, like an `EventCursor`. */
export type LogCursor = string

/** Which lines a read wants. A field left out wants them all; an empty list wants none. */
export interface LogFilter {
  readonly kinds?: readonly SixbRunKind[]
  readonly levels?: readonly LogLevel[]
  readonly run?: LogRunRef
  /**
   * Lines that hold this text, in any case, in their message, in their fields or their names, or in
   * the ids of the run, the step and the definition that wrote them.
   */
  readonly search?: string
  /** Lines stored at this time or later, on the storage's clock. */
  readonly from?: Date
  /** Lines stored before this time. */
  readonly to?: Date
}

export interface AppendLogsInput {
  readonly projectId: string
  readonly lines: readonly LogRecord[]
}

export interface ReadLogsInput extends LogFilter {
  readonly projectId: string
  /** Only lines after it. Without it, from the oldest kept. */
  readonly after?: LogCursor
  readonly limit: number
}

export interface TailLogsInput extends LogFilter {
  readonly projectId: string
  /** Only lines before it. Without it, up to the newest. */
  readonly before?: LogCursor
  readonly limit: number
}

export interface LogPage {
  /** Oldest first, whichever way the page was read. */
  readonly lines: readonly StoredLogLine[]
  /** Where the next page in the same direction starts: past every line this one looked at. */
  readonly cursor: LogCursor
  /** Whether a line that matches was left in that direction when the page was read. */
  readonly hasMore: boolean
}

export interface CountLogsInput extends LogFilter {
  readonly projectId: string
  readonly from: Date
  readonly to: Date
  /** How long each span counted is, from `from` on. */
  readonly everyMs: number
}

/** The lines of one level stored in one span of time. */
export interface LogCount {
  /** When the span starts. */
  readonly from: Date
  readonly level: LogLevel
  readonly lines: number
}

export interface TrimLogsInput {
  readonly projectId: string
  /** Forgets lines older than this, on the storage's clock. */
  readonly maxAgeMs: number
  readonly maxLines: number
  /** Forgets a line once those after it hold this many bytes. */
  readonly maxBytes: number
}

/**
 * The lines a project's runs logged, in one order every reader sees: the order they were appended
 * in, so a reader at a cursor receives every line that comes later.
 *
 * Lines belong to no transaction: what a run logged before it failed is what explains the failure.
 */
export interface LogStorage {
  append(input: AppendLogsInput): Promise<void>

  /**
   * A page of lines after `after`. Throws `StorageCursorExpiredError` when lines after it were
   * trimmed, and for a cursor these logs did not give.
   */
  read(input: ReadLogsInput): Promise<LogPage>

  /** The last lines before `before`. Throws as `read` does. */
  tail(input: TailLogsInput): Promise<LogPage>

  /** Where the logs end: reading after it gives what comes next, and nothing else. */
  end(input: { readonly projectId: string }): Promise<LogCursor>

  /** How many lines match in each span of time, by level, oldest first. A span without one is left out. */
  count(input: CountLogsInput): Promise<readonly LogCount[]>

  /** Forgets the oldest lines, past an age, a number or a size, and returns how many. */
  trim(input: TrimLogsInput): Promise<number>
}
