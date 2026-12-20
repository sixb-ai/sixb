import type { DuckLakeStorageOptions } from "../types"
import type { DuckDbQueryRuntime } from "./duckdb-runtime"
import { duckLakeAlias, quoteIdentifier, quoteSqlString } from "./sql"

const OPTION = "parquet_row_group_size_bytes"

/**
 * DuckDB decodes a row group whole, and by default ends one after 122,880 rows, however wide: with
 * rows of 20 KB, a read of any page then needs more than 2 GB. Narrow rows never reach this size.
 */
const ROW_GROUP_SIZE = "32MB"

/**
 * Has every file the lake writes from now on, compacted ones included, end its row groups at
 * `ROW_GROUP_SIZE`. It is an option of the lake, kept in its catalog, and one set already stays.
 */
export async function limitRowGroupSize(
  runtime: DuckDbQueryRuntime,
  options: Pick<DuckLakeStorageOptions, "alias">
): Promise<void> {
  const alias = duckLakeAlias(options)
  const set = await runtime.query(
    `SELECT value FROM ducklake_options(${quoteSqlString(alias)})
      WHERE option_name = ${quoteSqlString(OPTION)} AND scope = 'GLOBAL'`
  )
  if (set.length > 0) {
    return
  }

  await runtime.run(
    `CALL ${quoteIdentifier(alias)}.set_option(${quoteSqlString(OPTION)}, ${quoteSqlString(ROW_GROUP_SIZE)})`
  )
}
