import type { RunSpan, RunSpanStatus } from "@sixb/core/storage"
import type { SqlParameter } from "./pg-client"
import { type PgStoreClient, runPgRead } from "./transactions"

/** The conditions of a run listing, with their parameters from `$1` on. */
export interface RunFilters {
  readonly whereClauses: readonly string[]
  readonly params: SqlParameter[]
}

/** How each table names what ran, and when a run counts as started. */
const SPAN_COLUMNS = {
  action_runs: { definition: "action_id", startedAt: "started_at" },
  pipeline_runs: { definition: "pipeline_id", startedAt: "COALESCE(started_at, queued_at)" },
  projection_runs: { definition: "projection_id", startedAt: "COALESCE(started_at, queued_at)" },
  sync_runs: {
    definition: "sync_id",
    connection: "connection_id",
    startedAt: "COALESCE(started_at, queued_at)",
  },
  webhook_runs: { definition: "connector_id || '/' || webhook_id", startedAt: "started_at" },
  workflow_runs: { definition: "workflow_id", startedAt: "started_at" },
} as const

interface SpanRow {
  readonly definition_id: string
  readonly connection_id: string | null
  readonly status: RunSpanStatus
  readonly span_started_at: Date | string
  readonly finished_at: Date | string | null
}

export async function queryRunSpans(
  input: RunFilters & {
    readonly sql: PgStoreClient
    readonly tableName: keyof typeof SPAN_COLUMNS
    readonly limit?: number
  }
): Promise<readonly RunSpan[]> {
  const columns = SPAN_COLUMNS[input.tableName]
  const params = [...input.params]
  if (input.limit !== undefined) params.push(input.limit)

  const rows = await runPgRead(input.sql, "scan", (sql) =>
    sql.unsafe<SpanRow[]>(
      `
        SELECT
          ${columns.definition} AS definition_id,
          ${"connection" in columns ? columns.connection : "NULL"} AS connection_id,
          status,
          ${columns.startedAt} AS span_started_at,
          finished_at
        FROM ${input.tableName}
        WHERE ${input.whereClauses.join(" AND ")}
        ORDER BY ${columns.startedAt} DESC, id DESC
        ${input.limit === undefined ? "" : `LIMIT $${params.length}`}
      `,
      params
    )
  )

  return rows.map((row) => ({
    definitionId: row.definition_id,
    ...(row.connection_id === null ? {} : { connectionId: row.connection_id }),
    status: row.status,
    startedAt: new Date(row.span_started_at),
    ...(row.finished_at === null ? {} : { finishedAt: new Date(row.finished_at) }),
  }))
}
