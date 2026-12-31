import type { RunSpan, RunSpanStatus } from "./run-listing"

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

export type RunSpanTable = keyof typeof SPAN_COLUMNS

export interface RunSpanRow {
  readonly id: string
  readonly definition_id: string
  readonly connection_id: string | null
  readonly status: RunSpanStatus
  readonly span_started_at: Date | string
  readonly finished_at: Date | string | null
}

/** The runs of a table as spans, the latest first, in SQL that PostgreSQL and SQLite both read. */
export function selectRunSpans(tableName: RunSpanTable, whereClauses: readonly string[]): string {
  const columns = SPAN_COLUMNS[tableName]
  return `
    SELECT
      id,
      ${columns.definition} AS definition_id,
      ${"connection" in columns ? columns.connection : "NULL"} AS connection_id,
      status,
      ${columns.startedAt} AS span_started_at,
      finished_at
    FROM ${tableName}
    WHERE ${whereClauses.join(" AND ")}
    ORDER BY ${columns.startedAt} DESC, id DESC
  `
}

export function rowToRunSpan(row: RunSpanRow): RunSpan {
  return {
    id: row.id,
    definitionId: row.definition_id,
    ...(row.connection_id === null ? {} : { connectionId: row.connection_id }),
    status: row.status,
    startedAt: new Date(row.span_started_at),
    ...(row.finished_at === null ? {} : { finishedAt: new Date(row.finished_at) }),
  }
}
