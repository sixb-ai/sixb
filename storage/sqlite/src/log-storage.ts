import type { Database, SQLQueryBindings } from "bun:sqlite"
import {
  LOG_CURSORS,
  type LogBounds,
  LogCounter,
  logLineRow,
  logPage,
  logPageStart,
  LogSearch,
  parseLogLine,
} from "@sixb/core/internal/storage"
import type {
  AppendLogsInput,
  CountLogsInput,
  LogCount,
  LogCursor,
  LogFilter,
  LogLevel,
  LogPage,
  LogStorage,
  ReadLogsInput,
  StoredLogLine,
  TailLogsInput,
  TrimLogsInput,
} from "@sixb/core/storage"
import type { SqliteStoreConnection } from "./transactions"

interface StoredLineRow {
  readonly position: number
  readonly line: string
}

interface CountedLineRow {
  readonly level: LogLevel
  readonly logged_at: string
  /** Read only for a search. */
  readonly line: string | null
}

export class SqliteLogStorage implements LogStorage {
  private readonly db: Database

  constructor(connection: SqliteStoreConnection) {
    this.db = connection.db
  }

  async append(input: AppendLogsInput): Promise<void> {
    const loggedAt = new Date().toISOString()
    const insert = this.db.query(
      `INSERT INTO log_lines (project_id, run_kind, run_id, level, line, bytes, logged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )

    this.db
      .transaction(() => {
        for (const record of input.lines) {
          const { runKind, runId, level, line, bytes } = logLineRow(record)
          insert.run(input.projectId, runKind, runId, level, line, bytes, loggedAt)
        }
      })
      .immediate()
  }

  async read(input: ReadLogsInput): Promise<LogPage> {
    // One snapshot: another process may append between the statements.
    return this.db.transaction(() => {
      const bounds = this.bounds(input.projectId)
      const after = logPageStart(input.after, bounds.trimmed, bounds)

      const lines = this.lines(input, { than: ">", position: after, order: "ASC" })
      return logPage("forward", lines, { limit: input.limit, bounds })
    })()
  }

  async tail(input: TailLogsInput): Promise<LogPage> {
    return this.db.transaction(() => {
      const bounds = this.bounds(input.projectId)
      const before = logPageStart(input.before, bounds.end + 1, bounds)

      const lines = this.lines(input, { than: "<", position: before, order: "DESC" })
      return logPage("backward", lines, { limit: input.limit, bounds })
    })()
  }

  async end(input: { readonly projectId: string }): Promise<LogCursor> {
    return LOG_CURSORS.format(this.bounds(input.projectId).end)
  }

  async count(input: CountLogsInput): Promise<readonly LogCount[]> {
    const { conditions, values, finds } = matching(input)
    const rows = this.db
      .query(
        `SELECT level, logged_at, ${input.search ? "line" : "NULL AS line"} FROM log_lines
         WHERE ${conditions.join(" AND ")}`
      )
      .iterate(...values) as IterableIterator<CountedLineRow>

    const counter = new LogCounter(input)
    for (const { level, logged_at, line } of rows) {
      if (line === null || finds(parseLogLine(line, 0))) counter.add(Date.parse(logged_at), level)
    }
    return counter.result()
  }

  async trim(input: TrimLogsInput): Promise<number> {
    const before = new Date(Date.now() - input.maxAgeMs).toISOString()

    return this.db
      .transaction(() => {
        const oldest = this.db
          .query(
            `SELECT max(position) AS position FROM (
               SELECT position, logged_at,
                 row_number() OVER (ORDER BY position DESC) AS line,
                 sum(bytes) OVER (
                   ORDER BY position DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                 ) AS newer_bytes
               FROM log_lines WHERE project_id = ?
             ) WHERE logged_at < ? OR line > ? OR newer_bytes >= ?`
          )
          .get(input.projectId, before, input.maxLines, input.maxBytes) as {
          readonly position: number | null
        }
        if (oldest.position === null) return 0

        this.db
          .query(
            `INSERT INTO log_trims (project_id, position) VALUES (?, ?)
             ON CONFLICT (project_id) DO UPDATE SET position = excluded.position`
          )
          .run(input.projectId, oldest.position)
        return this.db
          .query("DELETE FROM log_lines WHERE project_id = ? AND position <= ?")
          .run(input.projectId, oldest.position).changes
      })
      .immediate()
  }

  private lines(
    input: LogFilter & { readonly projectId: string; readonly limit: number },
    page: {
      readonly than: "<" | ">"
      readonly position: number
      readonly order: "ASC" | "DESC"
    }
  ): readonly StoredLogLine[] {
    const { conditions, values, finds } = matching(input)
    const statement = this.db.prepare(
      `SELECT position, line FROM log_lines
       WHERE ${conditions.join(" AND ")} AND position ${page.than} ?
       ORDER BY position ${page.order}`
    )

    const lines: StoredLogLine[] = []
    try {
      const rows = statement.iterate(...values, page.position) as IterableIterator<StoredLineRow>
      for (const { position, line: stored } of rows) {
        const line = parseLogLine(stored, position)
        if (finds(line)) lines.push(line)
        if (lines.length > input.limit) break
      }
    } finally {
      // A statement left halfway keeps its snapshot, and the write-ahead log with it.
      statement.finalize()
    }
    return lines
  }

  private bounds(projectId: string): LogBounds {
    const row = this.db
      .query(
        `SELECT (SELECT position FROM log_trims WHERE project_id = ?1) AS trimmed,
           (SELECT max(position) FROM log_lines WHERE project_id = ?1) AS last`
      )
      .get(projectId) as { readonly trimmed: number | null; readonly last: number | null }

    const trimmed = row.trimmed ?? 0
    return { trimmed, end: row.last ?? trimmed }
  }
}

/** The rows that may match a filter, and whether the line one holds does. */
function matching(input: LogFilter & { readonly projectId: string }): {
  readonly conditions: readonly string[]
  readonly values: readonly SQLQueryBindings[]
  readonly finds: (line: StoredLogLine) => boolean
} {
  const conditions = ["project_id = ?"]
  const values: SQLQueryBindings[] = [input.projectId]
  const add = (condition: string, ...bound: SQLQueryBindings[]) => {
    conditions.push(condition)
    values.push(...bound)
  }

  const { kinds, levels, run, from, to } = input
  if (run) add("run_id = ? AND run_kind = ?", run.id, run.kind)
  if (kinds) add(`run_kind IN (${kinds.map(() => "?").join(", ")})`, ...kinds)
  if (levels) add(`level IN (${levels.map(() => "?").join(", ")})`, ...levels)
  if (from) add("logged_at >= ?", from.toISOString())
  if (to) add("logged_at < ?", to.toISOString())

  const search = input.search ? new LogSearch(input.search) : undefined
  if (search?.stored) add("instr(lower(line), ?) > 0", search.stored)

  return { conditions, values, finds: (line) => !search || search.finds(line) }
}
