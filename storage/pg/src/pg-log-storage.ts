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
import { type PgStoreClient, runPgRead, runPgTransaction } from "./transactions"

/** The most lines one transaction of a trim deletes. */
const TRIM_LINES = 10_000

/** The most lines one look of a search reads: it passes over some of what the database finds. */
const SEARCHED_LINES = 2_000

/** The bounds, on every row. A BIGINT, which the client returns as text. */
interface BoundsRow {
  readonly trimmed: string
  readonly end: string
}

interface PageRow extends BoundsRow {
  /** Null on the one row of a page that matched nothing. */
  readonly position: string | null
  readonly line: string
  readonly logged_at: Date
}

/** Where a page starts, and which way it goes. */
interface Direction {
  readonly start: number | null
  readonly beyond: "<" | ">"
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
    const { bounds, lines } = await this.page(input, { start: after, beyond: ">" })
    logPageStart(input.after, bounds.trimmed, bounds)

    return logPage("forward", lines, { limit: input.limit, bounds })
  }

  async tail(input: TailLogsInput): Promise<LogPage> {
    const before = input.before === undefined ? null : LOG_CURSORS.parse(input.before, 1)[0]!
    const { bounds, lines } = await this.page(input, { start: before, beyond: "<" })
    logPageStart(input.before, bounds.end, bounds)

    return logPage("backward", lines, { limit: input.limit, bounds })
  }

  async end(input: { readonly projectId: string }): Promise<LogCursor> {
    const [row] = await this.sql<BoundsRow[]>`${this.bounds(input.projectId)}`
    return LOG_CURSORS.format(toBounds(row).end)
  }

  async count(input: CountLogsInput): Promise<readonly LogCount[]> {
    const counter = new LogCounter(input)
    if (input.search) {
      const everything = { start: 0, beyond: ">" } as const
      await this.visit(input, everything, SEARCHED_LINES, (line, loggedAt) => {
        counter.add(loggedAt.getTime(), line.level)
        return true
      })
      return counter.result()
    }

    const rows = await runPgRead(
      this.sql,
      "scan",
      (sql) => sql<{ span: number; level: LogLevel; lines: number }[]>`
        SELECT
          floor(
            extract(epoch FROM logged_at - ${input.from}::timestamptz) * 1000
              / ${input.everyMs}::float8
          )::integer AS span,
          level,
          count(*)::integer AS lines
        FROM log_lines
        WHERE project_id = ${input.projectId} ${this.matching(input)}
        GROUP BY 1, 2
      `
    )
    for (const { span, level, lines } of rows) counter.addSpan(span, level, lines)
    return counter.result()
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

    for (let removed = 0; ;) {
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

  private async page(
    input: LogFilter & { readonly projectId: string; readonly limit: number },
    direction: Direction
  ): Promise<{ readonly bounds: LogBounds; readonly lines: readonly StoredLogLine[] }> {
    const wanted = input.limit + 1
    const atOnce = input.search ? Math.max(wanted, SEARCHED_LINES) : wanted

    const lines: StoredLogLine[] = []
    const bounds = await this.visit(input, direction, atOnce, (line) => {
      lines.push(line)
      return lines.length < wanted
    })
    return { bounds, lines }
  }

  /**
   * Visits the lines that match in order, reading some at once, until there is none left or `visit`
   * returns false. Resolves with the bounds the last look saw: every line visited is within them.
   */
  private visit(
    input: LogFilter & { readonly projectId: string },
    { start, beyond }: Direction,
    atOnce: number,
    visit: (line: StoredLogLine, loggedAt: Date) => boolean
  ): Promise<LogBounds> {
    const search = input.search ? new LogSearch(input.search) : undefined

    return runPgRead(this.sql, "scan", async (sql) => {
      for (let from = start; ;) {
        const rows = await this.look(sql, input, { start: from, beyond }, atOnce)
        const bounds = toBounds(rows[0])

        for (const { position, line: stored, logged_at } of rows) {
          if (position === null) return bounds
          from = Number(position)
          const line = parseLogLine(stored, from)
          if ((!search || search.finds(line)) && !visit(line, logged_at)) return bounds
        }
        if (rows.length < atOnce) return bounds
      }
    })
  }

  private look(
    sql: PgStoreClient,
    input: LogFilter & { readonly projectId: string },
    { start, beyond }: Direction,
    limit: number
  ) {
    const from =
      start === null
        ? this.sql``
        : beyond === ">"
          ? this.sql`AND position > ${start}::bigint`
          : this.sql`AND position < ${start}::bigint`
    const order = beyond === ">" ? this.sql`position` : this.sql`position DESC`

    return sql<PageRow[]>`
      WITH bounds AS (${this.bounds(input.projectId)})
      SELECT bounds.trimmed, bounds."end",
        matching.position, matching.line, matching.logged_at
      FROM bounds
      LEFT JOIN LATERAL (
        SELECT position, line, logged_at FROM log_lines
        WHERE project_id = ${input.projectId} ${from} ${this.matching(input)}
        ORDER BY ${order}
        LIMIT ${limit}
      ) AS matching ON true
      ORDER BY ${order}
    `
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

  /** The lines that may match: a search still reads each of them. */
  private matching({ kinds, levels, run, from, to, search }: LogFilter) {
    const ofRun = run ? this.sql`AND run_id = ${run.id} AND run_kind = ${run.kind}` : this.sql``
    const ofKinds = kinds ? this.sql`AND run_kind = ANY(${[...kinds]}::text[])` : this.sql``
    const ofLevels = levels ? this.sql`AND level = ANY(${[...levels]}::text[])` : this.sql``

    const since = from ? this.sql`AND logged_at >= ${from}::timestamptz` : this.sql``
    const until = to ? this.sql`AND logged_at < ${to}::timestamptz` : this.sql``
    const stored = search ? new LogSearch(search).stored : null
    const holding = stored ? this.sql`AND strpos(lower(line), ${stored}) > 0` : this.sql``

    return this.sql`${ofRun} ${ofKinds} ${ofLevels} ${since} ${until} ${holding}`
  }
}

function toBounds(row: BoundsRow | undefined): LogBounds {
  return { trimmed: Number(row?.trimmed ?? 0), end: Number(row?.end ?? 0) }
}
