/** 30 days in milliseconds — the age bound for retained log lines. */
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000

/** The most a project keeps of what its runs logged, in bytes. */
export const DEFAULT_LOGS_MAX_BYTES = 256 * 1024 * 1024

/** What a project keeps of what its runs logged: the first limit reached decides. */
export const DEFAULT_LOGS_RETENTION = {
  maxAgeMs: THIRTY_DAYS_MS,
  maxRecords: 100_000,
  maxBytes: DEFAULT_LOGS_MAX_BYTES,
} as const

/** Maximum captured lines per worker execution, excluding its truncation marker. */
export const DEFAULT_MAX_LINES_PER_EXECUTION = 10_000

/** Maximum UTF-8 size of one serialized line. */
export const DEFAULT_MAX_LOG_RECORD_BYTES = 64 * 1024

/** Number of lines that triggers an immediate append. */
export const DEFAULT_LOG_BATCH_MAX_RECORDS = 64

/** Serialized bytes that trigger an immediate append. */
export const DEFAULT_LOG_BATCH_MAX_BYTES = 256 * 1024

/** Maximum time a partial batch waits before being appended. */
export const DEFAULT_LOG_BATCH_MAX_DELAY_MS = 10

/** Maximum pending bytes while a previous append is in flight. */
export const DEFAULT_LOG_MAX_BUFFERED_BYTES = 1024 * 1024
