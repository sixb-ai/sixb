import type { Database } from "bun:sqlite"
import {
  rowToRunSpan,
  type RunSpanRow,
  type RunSpanTable,
  selectRunSpans,
} from "@sixb/core/internal/storage"
import type { RunSpan } from "@sixb/core/storage"
import type { SqliteValue } from "./run-list-query"

/** The conditions of a run listing, with their arguments in placeholder order. */
export interface RunFilters {
  readonly whereClauses: readonly string[]
  readonly args: readonly SqliteValue[]
}

export function queryRunSpans(
  input: RunFilters & {
    readonly db: Database
    readonly tableName: RunSpanTable
    readonly limit?: number
  }
): readonly RunSpan[] {
  const args = [...input.args]
  let query = selectRunSpans(input.tableName, input.whereClauses)
  if (input.limit !== undefined) {
    args.push(input.limit)
    query += " LIMIT ?"
  }

  const rows = input.db.query(query).all(...args) as RunSpanRow[]
  return rows.map(rowToRunSpan)
}
