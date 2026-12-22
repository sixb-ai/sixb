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
  StoredLogLine,
  TailLogsInput,
  TrimLogsInput,
} from "@sixb/core/storage"
import { type PgStoreClient, runPgRead, runPgTransaction } from "./transactions"

/** The most lines one transaction of a trim deletes. */
const TRIM_LINES = 10_000

/** The bounds, on every row. A BIGINT, which the client returns as text. */
interface BoundsRow {
  readonly trimmed: string
  readonly end: string
}

interface PageRow extends BoundsRow {
  /** Null on the one row of a page that matched nothing. */
  readonly position: string | null
  readonly line: string
}

export class PgLogStorage implements LogStorage {
  constructor(private readonly sql: PgStoreClient) {}

  /**
   * One statement, so one transaction, that waits for its project's lock before it gives a place:
   * a reader that has seen a place never finds a smaller one later.
   */
  async append(input: AppendLogsInput): Promise<void> {
    if (input.lines.length === 0) return

    const rows = input.lines.map(logLineRow)
    await this.sql`
      WITH turn AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(
          hashtextextended(
            json_build_array('log_lines', current_schema(), ${input.projectId}::text)::text, 0
          )
        )
      )
      INSERT INTO log_lines (project_id, run_kind, run_id, level, line, bytes)
      SELECT ${input.projectId}, entry.run_kind, entry.run_id, entry.level, entry.line, entry.bytes
      FROM turn
      CROSS JOIN unnest(
        ${rows.map(({ runKind }) => runKind)}::text[],
        ${rows.map(({ runId }) => runId)}::text[],
        ${rows.map(({ level }) => level)}::text[],
        ${rows.map(({ line }) => line)}::text[],
        ${rows.map(({ bytes }) => bytes)}::integer[]
      ) WITH ORDINALITY AS entry(run_kind, run_id, level, line, bytes, rank)
      ORDER BY entry.rank
    `
  }

  async read(input: ReadLogsInput): Promise<LogPage> {
    const after = input.after === undefined ? 0 : LOG_CURSORS.parse(input.after, 1)[0]!
    const rows = await runPgRead(
      this.sql,
      "scan",
      (sql) => sql<PageRow[]>`
        WITH bounds AS (${this.bounds(input.projectId)})
        SELECT bounds.trimmed, bounds."end", matching.position, matching.line
        FROM bounds
        LEFT JOIN LATERAL (
          SELECT position, line FROM log_lines
          WHERE project_id = ${input.projectId} AND position > ${after}::bigint
            ${this.matching(input)}
          ORDER BY position
          LIMIT ${input.limit + 1}
        ) AS matching ON true
        ORDER BY matching.position
      `
    )
    const bounds = toBounds(rows[0])
    logPageStart(input.after, bounds.trimmed, bounds)

    return logPage("forward", toLines(rows), { limit: input.limit, bounds })
  }

  async tail(input: TailLogsInput): Promise<LogPage> {
    const before = input.before === undefined ? null : LOG_CURSORS.parse(input.before, 1)[0]!
    const rows = await runPgRead(
      this.sql,
      "scan",
      (sql) => sql<PageRow[]>`
        WITH bounds AS (${this.bounds(input.projectId)})
        SELECT bounds.trimmed, bounds."end", matching.position, matching.line
        FROM bounds
        LEFT JOIN LATERAL (
          SELECT position, line FROM log_lines
          WHERE project_id = ${input.projectId}
            ${before === null ? this.sql`` : this.sql`AND position < ${before}::bigint`}
            ${this.matching(input)}
          ORDER BY position DESC
          LIMIT ${input.limit + 1}
        ) AS matching ON true
        ORDER BY matching.position DESC
      `
    )
    const bounds = toBounds(rows[0])
    logPageStart(input.before, bounds.end, bounds)

    return logPage("backward", toLines(rows), { limit: input.limit, bounds })
  }

  async end(input: { readonly projectId: string }): Promise<LogCursor> {
    const [row] = await this.sql<BoundsRow[]>`${this.bounds(input.projectId)}`
    return LOG_CURSORS.format(toBounds(row).end)
  }

  async trim(input: TrimLogsInput): Promise<number> {
    const [oldest] = await runPgRead(
      this.sql,
      "scan",
      (sql) => sql<{ position: string | null }[]>`
        SELECT max(position) AS position
        FROM (
          SELECT position, logged_at,
            row_number() OVER (ORDER BY position DESC) AS line,
            sum(bytes) OVER (
              ORDER BY position DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ) AS newer_bytes
          FROM log_lines
          WHERE project_id = ${input.projectId}
        ) AS kept
        WHERE logged_at < clock_timestamp() - ${input.maxAgeMs}::float8 * interval '1 millisecond'
          OR line > ${input.maxLines}
          OR newer_bytes >= ${input.maxBytes}
      `
    )
    if (!oldest?.position) return 0

    for (let removed = 0; ; ) {
      const trimmed = await this.trimSome(input.projectId, oldest.position)
      if (trimmed === 0) return removed
      removed += trimmed
    }
  }

  private trimSome(projectId: string, through: string): Promise<number> {
    return runPgTransaction(this.sql, async (tx) => {
      const [last] = await tx<{ position: string | null }[]>`
        SELECT max(position) AS position
        FROM (
          SELECT position FROM log_lines
          WHERE project_id = ${projectId} AND position <= ${through}::bigint
          ORDER BY position
          LIMIT ${TRIM_LINES}
        ) AS oldest
      `
      if (!last?.position) return 0

      // First, so two trims of one project take turns.
      await tx`
        INSERT INTO log_trims (project_id, position) VALUES (${projectId}, ${last.position}::bigint)
        ON CONFLICT (project_id) DO UPDATE SET position = EXCLUDED.position
        WHERE log_trims.position < EXCLUDED.position
      `
      const { count } = await tx`
        DELETE FROM log_lines
        WHERE project_id = ${projectId} AND position <= ${last.position}::bigint
      `
      return count
    })
  }

  private bounds(projectId: string) {
    return this.sql`
      SELECT trimmed.position AS trimmed, greatest(trimmed.position, last.position) AS "end"
      FROM (
        SELECT coalesce(max(position), 0) AS position FROM log_trims
        WHERE project_id = ${projectId}
      ) AS trimmed
      CROSS JOIN (SELECT max(position) AS position FROM log_lines WHERE project_id = ${projectId})
        AS last
    `
  }

  private matching({ kinds, levels, run }: LogFilter) {
    const ofRun = run ? this.sql`AND run_id = ${run.id} AND run_kind = ${run.kind}` : this.sql``
    const ofKinds = kinds ? this.sql`AND run_kind = ANY(${[...kinds]}::text[])` : this.sql``
    const ofLevels = levels ? this.sql`AND level = ANY(${[...levels]}::text[])` : this.sql``

    return this.sql`${ofRun} ${ofKinds} ${ofLevels}`
  }
}

function toBounds(row: BoundsRow | undefined): LogBounds {
  return { trimmed: Number(row?.trimmed ?? 0), end: Number(row?.end ?? 0) }
}

function toLines(rows: readonly PageRow[]): readonly StoredLogLine[] {
  return rows.flatMap(({ position, line }) =>
    position === null ? [] : parseLogLine(line, Number(position))
  )
}
