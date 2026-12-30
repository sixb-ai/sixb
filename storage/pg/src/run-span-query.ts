import {
  rowToRunSpan,
  type RunSpanRow,
  type RunSpanTable,
  selectRunSpans,
} from "@sixb/core/internal/storage"
import type { RunSpan } from "@sixb/core/storage"
import type { SqlParameter } from "./pg-client"
import { type PgStoreClient, runPgRead } from "./transactions"

/** The conditions of a run listing, with their parameters from `$1` on. */
export interface RunFilters {
  readonly whereClauses: readonly string[]
  readonly params: SqlParameter[]
}

export async function queryRunSpans(
  input: RunFilters & {
    readonly sql: PgStoreClient
    readonly tableName: RunSpanTable
    readonly limit?: number
  }
): Promise<readonly RunSpan[]> {
  const params = [...input.params]
  let query = selectRunSpans(input.tableName, input.whereClauses)
  if (input.limit !== undefined) {
    params.push(input.limit)
    query += ` LIMIT $${params.length}`
  }

  const rows = await runPgRead(input.sql, "scan", (sql) => sql.unsafe<RunSpanRow[]>(query, params))
  return rows.map(rowToRunSpan)
}
