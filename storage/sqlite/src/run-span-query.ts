import type { Database } from "bun:sqlite"
import type { RunSpan, RunSpanStatus } from "@sixb/core/storage"
import type { SqliteValue } from "./run-list-query"

/** The conditions of a run listing, with their arguments in placeholder order. */
export interface RunFilters {
  readonly whereClauses: readonly string[]
  readonly args: readonly SqliteValue[]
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
  readonly span_started_at: string
  readonly finished_at: string | null
}

export function queryRunSpans(
  input: RunFilters & {
    readonly db: Database
    readonly tableName: keyof typeof SPAN_COLUMNS
    readonly limit?: number
  }
): readonly RunSpan[] {
  const columns = SPAN_COLUMNS[input.tableName]
  const args = [...input.args]
  if (input.limit !== undefined) args.push(input.limit)

  const rows = input.db
    .query(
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
        ${input.limit === undefined ? "" : "LIMIT ?"}
      `
    )
    .all(...args) as SpanRow[]

  return rows.map((row) => ({
    definitionId: row.definition_id,
    ...(row.connection_id === null ? {} : { connectionId: row.connection_id }),
    status: row.status,
    startedAt: new Date(row.span_started_at),
    ...(row.finished_at === null ? {} : { finishedAt: new Date(row.finished_at) }),
  }))
}
