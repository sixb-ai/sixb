import { getInvalidJsonValueReason, type JsonValue } from "../json"
import type { LogCount, LogFilter, LogPage, LogStorage, Storage } from "../storage"
import { startStorageSubscription } from "../storage/subscription"
import { noopLoggerProvider } from "./console-logger"
import { LogFollower } from "./follower"
import {
  DEFAULT_LOG_BATCH_MAX_BYTES,
  DEFAULT_LOG_BATCH_MAX_DELAY_MS,
  DEFAULT_LOG_BATCH_MAX_RECORDS,
  DEFAULT_LOG_MAX_BUFFERED_BYTES,
  DEFAULT_LOGS_RETENTION,
  DEFAULT_MAX_LINES_PER_EXECUTION,
  DEFAULT_MAX_LOG_RECORD_BYTES,
} from "./limits"
import { type RunFailureLine, RunLogSession } from "./run-logger"
import type { LoggedRun, LoggerProvider, LogLevel, StoredLogLine } from "./types"
import { LogWriter } from "./writer"

export interface LogsPage {
  readonly lines: readonly StoredLogLine[]
  readonly cursor?: string
  readonly hasMore: boolean
}

export interface LogsReadInput extends LogFilter {
  readonly afterCursor?: string
  readonly limit?: number
}

export interface LogsTailInput extends LogFilter {
  readonly beforeCursor?: string
  readonly limit?: number
}

export interface LogsCountInput extends LogFilter {
  readonly from: Date
  readonly to: Date
  readonly everyMs: number
}

export interface LogsSubscribeInput extends Omit<LogFilter, "from" | "to"> {
  /** Where to start without a cursor. Defaults to the end. */
  readonly start?: "latest" | "earliest"
  readonly afterCursor?: string
  /** Lines were trimmed before they were delivered. Delivery continues with the oldest left. */
  readonly onTrimmed?: () => void
}

/** How much of what runs log is kept: the oldest lines past any of these limits go first. */
export interface LogsRetention {
  readonly maxAgeMs?: number
  readonly maxRecords?: number
  readonly maxBytes?: number
}

export interface LogsObservabilityOptions {
  /** Keep what handlers log, for the Console and the API. Defaults to `true`. */
  readonly enabled?: boolean
  /** Minimum level kept. Defaults to `"info"`. */
  readonly level?: LogLevel
  /** Retention overrides merged with the bounded defaults. */
  readonly retention?: LogsRetention
  /** Captured lines per worker execution. Defaults to 10,000. */
  readonly maxLinesPerExecution?: number
  readonly redact?: {
    /** Dot paths relative to `fields` (an optional `fields.` prefix is accepted). */
    readonly paths: readonly string[]
    /** Replacement value. Defaults to `"[REDACTED]"`. */
    readonly censor?: JsonValue
  }
}

export interface ObservabilityOptions {
  readonly logs?: LogsObservabilityOptions
}

export interface LoggingServiceOptions {
  readonly projectId: string
  /** Where lines are kept. Absent means output-only logging. */
  readonly storage?: Pick<Storage, "logs">
  /** Optional process-level output provider. */
  readonly logger?: LoggerProvider
  readonly observability?: LogsObservabilityOptions
}

/** The lines a read without a limit returns at most. */
const DEFAULT_PAGE_LINES = 1_000

/** The lines one look of a subscription reads. */
const SUBSCRIPTION_PAGE_LINES = 500

/** What a project's runs log: a logger for each, and the reading of what was kept. */
export class LoggingService {
  private readonly projectId: string
  private readonly logs?: LogStorage
  private readonly writer?: LogWriter
  private readonly provider: LoggerProvider
  private readonly captureLevel: LogLevel
  private readonly maxLinesPerExecution: number
  private readonly retention: Required<LogsRetention>
  private readonly redactPaths: readonly string[]
  private readonly redactCensor: JsonValue
  private readonly followers = new Set<LogFollower>()
  /** What each run is logging through, until it is flushed. */
  private readonly sessions = new Map<string, RunLogSession>()

  constructor(options: LoggingServiceOptions) {
    const config = options.observability ?? {}
    this.projectId = options.projectId
    this.provider = options.logger ?? noopLoggerProvider
    this.captureLevel = logLevel(config.level ?? "info", "observability.logs.level")
    this.maxLinesPerExecution = nonNegativeInteger(
      config.maxLinesPerExecution ?? DEFAULT_MAX_LINES_PER_EXECUTION,
      "observability.logs.maxLinesPerExecution"
    )
    this.retention = resolveRetention(config.retention)
    this.redactPaths = normalizeRedactPaths(config.redact?.paths ?? [])
    this.redactCensor = config.redact?.censor ?? "[REDACTED]"
    const censorReason = getInvalidJsonValueReason(
      this.redactCensor,
      "observability.logs.redact.censor"
    )
    if (censorReason) {
      throw new TypeError(censorReason)
    }

    const logs = options.storage?.logs
    if (!logs) return

    this.logs = logs
    if (config.enabled ?? true) {
      this.writer = new LogWriter(async (lines) => {
        await logs.append({ projectId: this.projectId, lines })
        for (const follower of this.followers) follower.wake()
      })
    }
  }

  /** Start the single logger session owned by one worker execution. */
  startExecution(run: LoggedRun): RunLogSession {
    const writer = this.writer
    const key = `${run.kind}:${run.id}`
    const session: RunLogSession = new RunLogSession({
      run,
      provider: this.provider,
      capture: writer
        ? {
            publish: (lines) => writer.write(lines),
            level: this.captureLevel,
            maxLinesPerExecution: this.maxLinesPerExecution,
            maxRecordBytes: DEFAULT_MAX_LOG_RECORD_BYTES,
            maxBufferedBytes: DEFAULT_LOG_MAX_BUFFERED_BYTES,
            batchMaxRecords: DEFAULT_LOG_BATCH_MAX_RECORDS,
            batchMaxBytes: DEFAULT_LOG_BATCH_MAX_BYTES,
            batchMaxDelayMs: DEFAULT_LOG_BATCH_MAX_DELAY_MS,
            redactPaths: this.redactPaths,
            redactCensor: this.redactCensor,
          }
        : undefined,
      onClose: () => {
        if (this.sessions.get(key) === session) this.sessions.delete(key)
      },
    })
    this.sessions.set(key, session)
    return session
  }

  /**
   * Write why a run failed as its last line: through the session it still logs in, which its worker
   * flushes, or on its own when it has none. Resolves once its own line is stored.
   */
  async recordFailure(run: LoggedRun, failure: RunFailureLine): Promise<void> {
    const open = this.sessions.get(`${run.kind}:${run.id}`)
    if (open) {
      open.fail(failure)
      return
    }

    const session = this.startExecution(run)
    session.fail(failure)
    await session.flush()
  }

  async read(input: LogsReadInput = {}): Promise<LogsPage> {
    const { limit = DEFAULT_PAGE_LINES, afterCursor } = input
    if (!this.logs || limit <= 0) return { lines: [], cursor: afterCursor, hasMore: false }

    return this.logs.read({
      projectId: this.projectId,
      ...logFilter(input),
      ...(afterCursor === undefined ? {} : { after: afterCursor }),
      limit,
    })
  }

  async tail(input: LogsTailInput = {}): Promise<LogsPage> {
    const { limit = DEFAULT_PAGE_LINES, beforeCursor } = input
    if (!this.logs || limit <= 0) return { lines: [], cursor: beforeCursor, hasMore: false }

    return this.logs.tail({
      projectId: this.projectId,
      ...logFilter(input),
      ...(beforeCursor === undefined ? {} : { before: beforeCursor }),
      limit,
    })
  }

  /** How many lines match in each span of time, by level, oldest first. */
  async count(input: LogsCountInput): Promise<readonly LogCount[]> {
    const { from, to, everyMs } = input
    if (!this.logs) return []

    return this.logs.count({
      projectId: this.projectId,
      ...logFilter(input),
      from,
      to,
      everyMs,
    })
  }

  /** Where the logs end: what a reader that starts now goes on from. */
  async latestCursor(): Promise<string | undefined> {
    return this.logs?.end({ projectId: this.projectId })
  }

  /** Resolves once it is in place: every line logged from then on is delivered, in order. */
  async subscribe(
    input: LogsSubscribeInput,
    handler: (lines: readonly StoredLogLine[]) => unknown
  ): Promise<() => void> {
    const { logs, projectId } = this
    if (!logs) return () => undefined

    const filter = logFilter(input)
    const read = (after: string | undefined) =>
      logs.read({
        projectId,
        ...filter,
        ...(after === undefined ? {} : { after }),
        limit: SUBSCRIPTION_PAGE_LINES,
      })

    const fromEnd = input.afterCursor === undefined && input.start !== "earliest"
    const first: LogPage = fromEnd
      ? { lines: [], cursor: await logs.end({ projectId }), hasMore: false }
      : await read(input.afterCursor)

    const follower = new LogFollower(read)
    this.followers.add(follower)
    const stop = startStorageSubscription({
      follower,
      first,
      deliver: ({ lines }) => (lines.length > 0 ? handler(lines) : undefined),
      onTrimmed: () => input.onTrimmed?.(),
    })

    return () => {
      this.followers.delete(follower)
      stop()
    }
  }

  /** Forgets what is past the project's retention. The project's maintenance calls it. */
  async trim(): Promise<void> {
    const { maxAgeMs, maxRecords, maxBytes } = this.retention
    await this.logs?.trim({
      projectId: this.projectId,
      maxAgeMs,
      maxLines: maxRecords,
      maxBytes,
    })
  }

  /** Flush the process provider. Execution sessions never call this globally. */
  async flush(): Promise<void> {
    await this.provider.flush?.()
  }

  /** Close the process provider. Lifecycle ownership stays outside handler loggers. */
  async close(): Promise<void> {
    if (this.provider.close) {
      await this.provider.close()
      return
    }
    await this.provider.flush?.()
  }
}

/** Resolve the logging service, falling back to a silent output-only service. */
export function resolveLoggingService(projectId: string, logging?: LoggingService): LoggingService {
  return logging ?? new LoggingService({ projectId, logger: noopLoggerProvider })
}

function normalizeRedactPaths(paths: readonly string[]): readonly string[] {
  const normalized = new Set<string>()
  for (const path of paths) {
    if (typeof path !== "string" || path.trim().length === 0) {
      throw new TypeError("observability.logs.redact.paths must contain non-empty strings")
    }
    normalized.add(path.trim())
  }
  return [...normalized]
}

function resolveRetention(retention: LogsRetention | undefined): Required<LogsRetention> {
  return {
    maxAgeMs: nonNegativeInteger(
      retention?.maxAgeMs ?? DEFAULT_LOGS_RETENTION.maxAgeMs,
      "observability.logs.retention.maxAgeMs"
    ),
    maxRecords: nonNegativeInteger(
      retention?.maxRecords ?? DEFAULT_LOGS_RETENTION.maxRecords,
      "observability.logs.retention.maxRecords"
    ),
    maxBytes: nonNegativeInteger(
      retention?.maxBytes ?? DEFAULT_LOGS_RETENTION.maxBytes,
      "observability.logs.retention.maxBytes"
    ),
  }
}

function logLevel(value: LogLevel, path: string): LogLevel {
  if (value !== "debug" && value !== "info" && value !== "warn" && value !== "error") {
    throw new TypeError(`${path} must be one of: debug, info, warn, error`)
  }
  return value
}

function nonNegativeInteger(value: number, path: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${path} must be a non-negative safe integer`)
  }
  return value
}

/** An empty list of kinds or levels asks for all of them, and an empty search for anything. */
function logFilter({ kinds, levels, run, search, from, to }: LogFilter): LogFilter {
  return {
    ...(kinds && kinds.length > 0 ? { kinds } : {}),
    ...(levels && levels.length > 0 ? { levels } : {}),
    ...(run ? { run } : {}),
    ...(search ? { search } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  }
}
