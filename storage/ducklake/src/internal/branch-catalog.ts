import { randomBytes } from "node:crypto"
import { LakeStorageError } from "@sixb/core/lake-storage"
import type { DuckLakeStorageOptions, PostgresDuckLakeCatalogOptions } from "../types"
import { BRANCH_DATA_PATH } from "./branch-files-endpoint"
import { getBigIntLike, getOptionalString, getString } from "./duckdb-row"
import type { DuckDbExclusiveRuntime } from "./duckdb-runtime"
import { postgresConnectionString, quoteIdentifier, quoteSqlString } from "./sql"

/** The branch's database as plain PostgreSQL, for the import's own statements. */
const DATABASE = "sixb_branch_database"
/** The slice file, attached as the DuckDB database it is. */
const SLICE = "sixb_branch_slice"
/** DuckLake, creating an empty catalog of its own format to fill. */
const STAGING = "sixb_branch_staging"

/** A schema name with room for its staging schema's suffix within PostgreSQL's 63 bytes. */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,39}$/

/**
 * Makes sure the branch's PostgreSQL schema holds its lake catalog: the first open on a schema
 * without one imports the slice production cut. Every id the slice holds is kept as it is
 * (snapshots, schemas, tables, columns, files, versions), so the branch's versions of production's
 * datasets keep production's ids, and the catalog's data path becomes the branch's own.
 *
 * The import is whole or nothing. DuckLake creates an empty catalog in a staging schema of its own
 * (`<schema>_import_<random>`); then one PostgreSQL transaction, holding an advisory lock on the
 * schema, empties it, fills it from the slice, checks every table's row count, moves its tables
 * into the branch's schema, and drops every staging schema. A failure before that commit leaves
 * the branch's schema as it was, and a later open imports again. Two processes opening the same
 * new branch import once: the one that commits second, or whose staging schema the first one
 * dropped, finds the catalog there and attaches it.
 */
export async function ensureBranchCatalog(
  options: DuckLakeStorageOptions,
  runtime: DuckDbExclusiveRuntime
): Promise<void> {
  const { catalog, schema } = branchCatalog(options)
  const branch = options.branch
  if (!branch) return

  await runtime.run(
    `ATTACH ${quoteSqlString(postgresConnectionString(catalog))} AS ${DATABASE} (TYPE postgres)`
  )
  let imported: unknown
  try {
    if (await holdsCatalog(runtime, schema)) {
      // What an import that stopped midway left, now that one went through.
      await execute(runtime, dropStagingSchemas(schema))
      return
    }

    const slice = await branch.slice()
    await importSlice(runtime, catalog, schema, slice)
  } catch (error) {
    imported = error
    throw error
  } finally {
    // A failed import's error is the one worth reporting, not a detach's after it.
    const detached = runtime.run(`DETACH ${DATABASE}`)
    await (imported === undefined ? detached : detached.catch(() => undefined))
  }
}

/** The branch's catalog options, checked. */
function branchCatalog(options: DuckLakeStorageOptions): {
  readonly catalog: PostgresDuckLakeCatalogOptions
  readonly schema: string
} {
  const catalog = options.catalog
  const schema = catalog.type === "postgres" ? catalog.metadataSchema : undefined
  if (catalog.type !== "postgres" || schema === undefined || !SCHEMA_NAME.test(schema)) {
    throw new LakeStorageError(
      "[SixbDuckLake] A branch's lake catalog lives in a PostgreSQL schema of its own: open it with a postgres catalog and a metadataSchema of lowercase letters, digits and underscores, at most 40 long."
    )
  }
  return { catalog, schema }
}

async function importSlice(
  runtime: DuckDbExclusiveRuntime,
  catalog: PostgresDuckLakeCatalogOptions,
  schema: string,
  slicePath: string
): Promise<void> {
  const staging = `${schema}_import_${randomBytes(6).toString("hex")}`

  try {
    // An empty catalog of the DuckLake format this process runs, in tables DuckLake created.
    await runtime.run(
      `ATTACH ${quoteSqlString(`ducklake:postgres:${postgresConnectionString(catalog)}`)} AS ${STAGING} (METADATA_SCHEMA ${quoteSqlString(staging)}, DATA_PATH ${quoteSqlString(BRANCH_DATA_PATH)})`
    )
    await runtime.run(`DETACH ${STAGING}`)
    await runtime.run(`CALL pg_clear_cache()`)

    await runtime.run(`ATTACH ${quoteSqlString(slicePath)} AS ${SLICE} (READ_ONLY)`)
    try {
      const tables = await sliceTables(runtime, staging)
      await fillAndMove(runtime, { schema, staging, ...tables })
    } finally {
      await runtime.run(`DETACH ${SLICE}`)
    }
  } catch (error) {
    await runtime.run("ROLLBACK").catch(() => undefined)
    await execute(runtime, `DROP SCHEMA IF EXISTS ${quoteIdentifier(staging)} CASCADE`).catch(
      () => undefined
    )

    // Another process imported the slice meanwhile, and dropped this one's staging schema.
    if (await holdsCatalog(runtime, schema).catch(() => false)) return

    if (error instanceof LakeStorageError) throw error
    throw new LakeStorageError(
      `[SixbDuckLake] The branch's lake catalog could not be imported from its slice, and nothing of it was kept: ${error instanceof Error ? error.message : String(error)}. Open the branch again.`,
      { cause: error }
    )
  }
}

/**
 * The slice's tables, each one DuckLake created in the staging schema. A slice that keeps rows in
 * its catalog (inlined), or holds a table this DuckLake build does not, is refused: it was cut by
 * a provider or DuckLake build this branch cannot import.
 */
async function sliceTables(
  runtime: DuckDbExclusiveRuntime,
  staging: string
): Promise<{ readonly sliced: readonly string[]; readonly created: readonly string[] }> {
  const sliced = (
    await runtime.query(
      `SELECT table_name FROM duckdb_tables() WHERE database_name = ${quoteSqlString(SLICE)}`
    )
  ).map((row) => getString(row, "table_name"))
  const created = new Set(
    (
      await runtime.query(
        `SELECT table_name FROM duckdb_tables() WHERE database_name = ${quoteSqlString(DATABASE)} AND schema_name = ${quoteSqlString(staging)}`
      )
    ).map((row) => getString(row, "table_name"))
  )

  const [inlined] = await runtime.query(
    `SELECT count(*) AS tables FROM ${SLICE}.main.ducklake_inlined_data_tables`
  )
  const unknown = sliced.filter((table) => !created.has(table))
  if (getBigIntLike(inlined ?? {}, "tables") > 0n || unknown.length > 0) {
    throw new LakeStorageError(
      `[SixbDuckLake] This slice holds ${unknown.length > 0 ? unknown.join(", ") : "rows in its catalog"}, which this branch's DuckLake cannot import. Cut the slice again with the @sixb/ducklake and DuckLake builds the branch runs.`
    )
  }

  const versions = await runtime.query(`
    SELECT
      (SELECT value FROM ${SLICE}.main.ducklake_metadata WHERE key = 'version' AND scope IS NULL) AS sliced,
      (SELECT value FROM ${DATABASE}.${quoteIdentifier(staging)}.ducklake_metadata WHERE key = 'version' AND scope IS NULL) AS created
  `)
  const slicedFormat = getOptionalString(versions[0] ?? {}, "sliced")
  const createdFormat = getOptionalString(versions[0] ?? {}, "created")
  if (slicedFormat !== createdFormat) {
    throw new LakeStorageError(
      `[SixbDuckLake] The slice is a DuckLake ${slicedFormat} catalog, and this branch's DuckLake writes ${createdFormat}. Run the same DuckLake build on production and on the branch.`
    )
  }

  return { sliced, created: [...created] }
}

/**
 * One PostgreSQL transaction: the slice's rows replace DuckLake's own in the staging schema, the
 * data path becomes the branch's, every table is counted against the slice, and the tables move
 * into the branch's schema. Under the schema's advisory lock, a catalog found there already, from
 * another process's import, is kept and the staging schema dropped.
 */
async function fillAndMove(
  runtime: DuckDbExclusiveRuntime,
  input: {
    readonly schema: string
    readonly staging: string
    readonly sliced: readonly string[]
    readonly created: readonly string[]
  }
): Promise<void> {
  const { schema, staging, sliced: tables, created } = input
  const into = (table: string) =>
    `${DATABASE}.${quoteIdentifier(staging)}.${quoteIdentifier(table)}`
  const from = (table: string) => `${SLICE}.main.${quoteIdentifier(table)}`

  await runtime.run("BEGIN TRANSACTION")
  await execute(
    runtime,
    `SELECT pg_advisory_xact_lock(hashtextextended(${quoteSqlString(`sixb:branch-catalog:${schema}`)}, 0))`
  )

  if (await holdsCatalog(runtime, schema)) {
    await runtime.run("ROLLBACK")
    await execute(runtime, `DROP SCHEMA IF EXISTS ${quoteIdentifier(staging)} CASCADE`)
    return
  }

  for (const table of created) await runtime.run(`DELETE FROM ${into(table)}`)
  for (const table of tables) {
    await runtime.run(`INSERT INTO ${into(table)} BY NAME SELECT * FROM ${from(table)}`)
  }
  await runtime.run(
    `UPDATE ${into("ducklake_metadata")} SET value = ${quoteSqlString(BRANCH_DATA_PATH)} WHERE key = 'data_path' AND scope IS NULL`
  )

  for (const table of tables) {
    const [counts] = await runtime.query(
      `SELECT (SELECT count(*) FROM ${into(table)}) AS imported, (SELECT count(*) FROM ${from(table)}) AS sliced`
    )
    if (getBigIntLike(counts ?? {}, "imported") !== getBigIntLike(counts ?? {}, "sliced")) {
      throw new LakeStorageError(
        `[SixbDuckLake] The branch's lake catalog would hold other rows of ${table} than its slice. Open the branch again.`
      )
    }
  }

  await execute(
    runtime,
    [
      `CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`,
      ...created.map(
        (table) =>
          `ALTER TABLE ${quoteIdentifier(staging)}.${quoteIdentifier(table)} SET SCHEMA ${quoteIdentifier(schema)}`
      ),
      dropStagingSchemas(schema),
    ].join("; ")
  )
  await runtime.run("COMMIT")
}

/** Whether the schema holds a DuckLake catalog. */
async function holdsCatalog(runtime: DuckDbExclusiveRuntime, schema: string): Promise<boolean> {
  const sql = `SELECT count(*) AS tables FROM information_schema.tables WHERE table_schema = ${quoteSqlString(schema)} AND table_name = 'ducklake_metadata'`
  const [row] = await runtime.query(
    `SELECT * FROM postgres_query(${quoteSqlString(DATABASE)}, ${quoteSqlString(sql)})`
  )
  return getBigIntLike(row ?? {}, "tables") > 0n
}

/**
 * Drops the branch's staging schemas: this import's, emptied by its move, and those of imports
 * that stopped midway or are still filling theirs, which then find the catalog imported. Only
 * names of the exact form an import gives them.
 */
function dropStagingSchemas(schema: string): string {
  // The schema's name is letters, digits and underscores: nothing a pattern reads otherwise.
  const staging = `^${schema}_import_[0-9a-f]{12}$`
  return `DO $$ DECLARE staging text; BEGIN FOR staging IN SELECT nspname FROM pg_namespace WHERE nspname ~ ${quoteSqlString(staging)} LOOP EXECUTE format('DROP SCHEMA %I CASCADE', staging); END LOOP; END $$`
}

function execute(runtime: DuckDbExclusiveRuntime, sql: string): Promise<void> {
  return runtime.run(`CALL postgres_execute(${quoteSqlString(DATABASE)}, ${quoteSqlString(sql)})`)
}
