import type { DuckDBResult } from "@duckdb/node-api"
import { sixbDuckDbValueConverter } from "./duckdb-value-converter"

/**
 * The rows of a query that ended. DuckDB holds them in its own compact form, and they become
 * JavaScript objects a batch at a time: reading them needs no connection, and only a batch of
 * objects is alive at once.
 */
export interface DuckDbRows {
  batches(): AsyncIterable<readonly Record<string, unknown>[]>
  /** Frees the rows, read or not. */
  close(): void
}

export class NodeDuckDbRows implements DuckDbRows {
  constructor(private readonly result: DuckDBResult) {}

  batches(): AsyncIterable<readonly Record<string, unknown>[]> {
    return this.result.yieldConvertedRowObjects(sixbDuckDbValueConverter)
  }

  close(): void {
    this.result.closeSync()
  }
}
