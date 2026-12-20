import type { Database, SQLQueryBindings } from "bun:sqlite"
import {
  LOG_CURSORS,
  type LogBounds,
  logLineRow,
  logPage,
  logPageStart,
  parseLogLine,
} from "@sixb/core/internal/storage"
import type {
  AppendLogsInput,
  LogCursor,
  LogFilter,
  LogPage,
  LogStorage,
  ReadLogsInput,
  TailLogsInput,
  TrimLogsInput,
} from "@sixb/core/storage"
import type { SqliteStoreConnection } from "./transactions"

interface StoredLineRow {
  readonly position: number
  readonly line: string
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
  ) {
    const { kinds, levels, run } = input
    const conditions = ["project_id = ?", `position ${page.than} ?`]
    const values: SQLQueryBindings[] = [input.projectId, page.position]
    if (run) {
      conditions.push("run_id = ?", "run_kind = ?")
      values.push(run.id, run.kind)
    }
    if (kinds) {
      conditions.push(`run_kind IN (${kinds.map(() => "?").join(", ")})`)
      values.push(...kinds)
    }
    if (levels) {
      conditions.push(`level IN (${levels.map(() => "?").join(", ")})`)
      values.push(...levels)
    }

    const rows = this.db
      .query(
        `SELECT position, line FROM log_lines
         WHERE ${conditions.join(" AND ")}
         ORDER BY position ${page.order}
         LIMIT ?`
      )
      .all(...values, input.limit + 1) as StoredLineRow[]
    return rows.map(({ position, line }) => parseLogLine(line, position))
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
