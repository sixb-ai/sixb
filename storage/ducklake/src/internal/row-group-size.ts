import type { DuckLakeStorageOptions } from "../types"
import type { DuckDbQueryRuntime } from "./duckdb-runtime"
import { lostToConcurrentWrite } from "./ducklake-version-transaction"
import { duckLakeAlias, quoteIdentifier, quoteSqlString } from "./sql"

const OPTION = "parquet_row_group_size_bytes"

/**
 * DuckDB decodes a row group whole, and by default ends one after 122,880 rows, however wide: with
 * rows of 20 KB, a read of any page then needs more than 2 GB. Narrow rows never reach this size.
 * DuckDB counts the rows decoded, a value a dictionary repeats included.
 */
const ROW_GROUP_SIZE = "32MB"

/** `ROW_GROUP_SIZE` in bytes, as DuckDB reads it. */
export const ROW_GROUP_BYTES = 32_000_000

/** The rows DuckDB puts in a row group of narrow rows, at most, but for a few written in parallel. */
export const ROW_GROUP_ROWS = 122_880

/** Tries at setting the option, while other processes set it too. */
const ATTEMPTS = 3

/**
 * Has every file the lake writes from now on, compacted ones included, end its row groups at
 * `ROW_GROUP_SIZE`. It is an option of the lake, kept in its catalog, and one set already stays.
 *
 * Every process does this on its first commit, so several can find the option missing at once and
 * all set it. DuckLake inserts the option, or updates it once it is there, and PostgreSQL refuses
 * the later of two updates. The one refused looks again, and finds the option set or sets it again.
 */
export async function limitRowGroupSize(
  runtime: DuckDbQueryRuntime,
  options: Pick<DuckLakeStorageOptions, "alias">
): Promise<void> {
  const alias = duckLakeAlias(options)

  for (let attempt = 1; ; attempt++) {
    const set = await runtime.query(
      `SELECT value FROM ducklake_options(${quoteSqlString(alias)})
        WHERE option_name = ${quoteSqlString(OPTION)} AND scope = 'GLOBAL'`
    )
    if (set.length > 0) {
      return
    }

    try {
      await runtime.run(
        `CALL ${quoteIdentifier(alias)}.set_option(${quoteSqlString(OPTION)}, ${quoteSqlString(ROW_GROUP_SIZE)})`
      )
      return
    } catch (error) {
      if (attempt === ATTEMPTS || !lostToConcurrentWrite(error)) {
        throw error
      }
    }
  }
}
