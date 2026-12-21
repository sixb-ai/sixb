import { createHash, randomBytes } from "node:crypto"
import { link, readdir, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { readConnectionBudget } from "@sixb/core/internal/machine"
import type { Branches } from "@sixb/core/lake-storage"
import { assertBranchName as assertCoreBranchName, LakeStorageError } from "@sixb/core/lake-storage"
import type { DuckLakeCatalogOptions, DuckLakeStorageOptions } from "../types"
import { getBigIntLike, getOptionalString, getString } from "./duckdb-row"
import type { DuckDbQueryRuntime } from "./duckdb-runtime"
import type { DuckLakeConnectionManager } from "./ducklake-connection-manager"
import { catalogDataPath, deleteFilesUnder, siblingRoot, withTrailingSlash } from "./lake-files"
import {
  duckLakeMetadataCatalog,
  duckLakeMetadataSchema,
  duckLakeMetadataTableName,
  quoteIdentifier,
  quoteSqlString,
} from "./sql"

/** The key of a branch catalog's `ducklake_metadata` row holding the branch's name. */
const BRANCH_NAME_KEY = "sixb_branch"

/** Hex characters of the name's hash in a branch's identifiers: names that slug alike differ. */
const HASH_LENGTH = 10

/** PostgreSQL truncates identifiers past this many bytes. */
const POSTGRES_IDENTIFIER_BYTES = 63

/** Longest `<slug>_<hash>` in a DuckDB-file branch catalog's name. */
const FILE_ID_LENGTH = 50

/**
 * The tables of a catalog that name files. Their paths are what a branch rewrites: its data and
 * delete files point at main's files, its schemas and tables resolve against its own data path,
 * and main's deletion schedule is not its own. A DuckLake build that adds another table naming
 * files is refused until this provider knows what a branch does with it.
 */
const TABLES_WITH_PATHS = new Set([
  "ducklake_schema",
  "ducklake_table",
  "ducklake_data_file",
  "ducklake_delete_file",
  "ducklake_files_scheduled_for_deletion",
])

/** The data path of a lake `open` returns, by its options: set only on a branch's. */
const branchDataPaths = new WeakMap<DuckLakeStorageOptions, string>()

/** Where a lake opened on a branch keeps its own files; undefined on main. */
export function branchDataPathOf(options: DuckLakeStorageOptions): string | undefined {
  return branchDataPaths.get(options)
}

/** Where a branch keeps its own files: `<dataPath>-branches/<slug>_<hash>/`, beside main's. */
export function branchDataPath(mainDataPath: string, name: string): string {
  return `${siblingRoot(mainDataPath, "branches")}${branchId(name, FILE_ID_LENGTH)}/`
}

/** Whether a catalog can hold branches: a PostgreSQL schema or a DuckDB file. */
export function canBranch(catalog: DuckLakeCatalogOptions): boolean {
  return catalog.type === "postgres" || (catalog.type === "duckdb" && catalog.path !== ":memory:")
}

type PostgresCatalog = Extract<DuckLakeCatalogOptions, { readonly type: "postgres" }>

/** A branch's catalog, as `open` attaches it. */
interface FoundBranch {
  readonly catalog: DuckLakeCatalogOptions
  readonly dataPath: string
}

/** What a catalog kind does for branches: PostgreSQL schemas, or DuckDB files. */
interface BranchCatalogs {
  /** Copies main's catalog into the branch's, rewritten, whole or not at all. */
  copy(input: CopyInput): Promise<void>
  /** The branch's catalog, or null when the lake has no branch of that name. */
  find(name: string): Promise<FoundBranch | null>
  list(): Promise<readonly string[]>
  /** Drops the branch's catalog. Dropping one that is not there does nothing. */
  drop(name: string): Promise<void>
  /**
   * Restarts the deletion schedule of every file of main that a branch catalog lists, so that no
   * pass deletes it while it stays listed. Runs on main's attached runtime.
   */
  hold(runtime: DuckDbQueryRuntime, mainDataPath: string, now: Date): Promise<void>
}

interface CopyInput {
  readonly name: string
  /** The branch's own data path, ending with "/". */
  readonly dataPath: (mainDataPath: string) => string
}

/**
 * The branches of a DuckLake lake (README, "Branches"). Each branch is a copy of the catalog in a
 * place of its own, a PostgreSQL schema beside main's or a DuckDB file beside main's, whose data
 * and delete files point at main's files, and whose data path is its own:
 * `<dataPath>-branches/<slug>_<hash>/`. A branch reads main's files and writes its own.
 */
export class DuckLakeBranches<TLake> implements Branches<TLake> {
  private readonly catalogs: BranchCatalogs

  constructor(
    private readonly configured: DuckLakeStorageOptions,
    private readonly options: DuckLakeStorageOptions,
    private readonly connections: DuckLakeConnectionManager,
    private readonly openLake: (options: DuckLakeStorageOptions) => TLake
  ) {
    this.catalogs =
      options.catalog.type === "postgres"
        ? new PostgresBranchCatalogs(options, connections)
        : new DuckDbBranchCatalogs(options, connections)
  }

  async create(name: string): Promise<void> {
    assertBranchName(name)
    this.assertWritable()

    try {
      await this.catalogs.copy({
        name,
        dataPath: (mainDataPath) => branchDataPath(mainDataPath, name),
      })
    } catch (error) {
      if (error instanceof LakeStorageError) throw error
      throw new LakeStorageError(
        `[SixbDuckLake] Branch '${name}' could not be created, and nothing of it was kept: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    }
  }

  async open(name: string): Promise<TLake> {
    assertBranchName(name)

    const found = await this.catalogs.find(name)

    // In a process on a branch, main's lake only opens it (`createSixb`), and finding the branch
    // attached main's catalog: let its connections go, as the branch's lake takes the budget.
    if (readConnectionBudget().onBranch) await this.connections.releaseConnections()

    if (found === null) {
      throw new LakeStorageError(
        `[SixbDuckLake] This lake has no branch '${name}'. Create it first: lakeStorage.branches.create(${JSON.stringify(name)}).`
      )
    }

    // The project's settings and credentials, on the branch's catalog and data path. Its DuckDB is
    // its own and in memory: a persistent one is main's file.
    const options: DuckLakeStorageOptions = {
      ...this.configured,
      catalog: found.catalog,
      dataPath: found.dataPath,
      createIfNotExists: false,
      duckdb: { ...this.configured.duckdb, path: ":memory:" },
    }
    branchDataPaths.set(options, found.dataPath)

    return this.openLake(options)
  }

  async list(): Promise<readonly string[]> {
    return [...(await this.catalogs.list())].sort()
  }

  /**
   * Drops the catalog first: main then stops keeping the files only the branch read, and nothing
   * opens the branch again. Its own files go next, from a path its name alone gives, so a drop
   * that stopped midway finishes when run again.
   */
  async drop(name: string): Promise<void> {
    assertBranchName(name)
    this.assertWritable()

    await this.catalogs.drop(name)

    const mainDataPath = await this.connections.withAttachedRuntime((runtime) =>
      catalogDataPath(this.options, runtime)
    )
    await deleteFilesUnder(this.options, branchDataPath(mainDataPath, name))
  }

  /** See `BranchCatalogs.hold`. Main's maintenance calls it before deleting any file. */
  async holdFiles(now: Date): Promise<void> {
    await this.connections.withAttachedRuntime(async (runtime) => {
      const mainDataPath = await catalogDataPath(this.options, runtime)
      await this.catalogs.hold(runtime, mainDataPath, now)
    })
  }

  private assertWritable(): void {
    if (this.options.readOnly) {
      throw new LakeStorageError("[SixbDuckLake] A read-only lake cannot create or drop branches.")
    }
  }
}

/**
 * Branches of a PostgreSQL catalog: each a schema beside main's, `<schema>_branch_<slug>_<hash>`,
 * in the same database and owned by the same login.
 */
class PostgresBranchCatalogs implements BranchCatalogs {
  private readonly catalog: PostgresCatalog
  private readonly mainSchema: string
  private readonly prefix: string
  private readonly metadataCatalog: string

  constructor(
    options: DuckLakeStorageOptions,
    private readonly connections: DuckLakeConnectionManager
  ) {
    if (options.catalog.type !== "postgres") {
      throw new LakeStorageError("[SixbDuckLake] Only a PostgreSQL catalog keeps branch schemas.")
    }

    this.catalog = options.catalog
    this.mainSchema = duckLakeMetadataSchema(options)
    this.prefix = `${this.mainSchema}_branch_`
    this.metadataCatalog = duckLakeMetadataCatalog(options)
  }

  /**
   * One PostgreSQL transaction, REPEATABLE READ (the isolation DuckDB's PostgreSQL extension
   * opens), reads main's catalog as of one moment and writes the branch's: main's reads and
   * writes go on meanwhile, and a failure leaves nothing behind.
   */
  async copy(input: CopyInput): Promise<void> {
    const schema = this.schemaOf(input.name)

    await this.connections.withDedicatedConnection(async (runtime) => {
      await runtime.run("BEGIN TRANSACTION")
      try {
        const tables = await this.catalogTables(runtime)
        assertUnderstood(tables)

        if ((await this.schemaHolding(runtime, schema)) !== null) {
          throw alreadyExists(input.name)
        }

        const [row] = await this.query(
          runtime,
          `SELECT value FROM ${this.mainTable("ducklake_metadata")} WHERE key = 'data_path' AND scope IS NULL`
        )
        const mainDataPath = withTrailingSlash(getString(row ?? {}, "value"))
        const branchTable = (table: string) =>
          `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`

        await this.execute(runtime, [
          `CREATE SCHEMA ${quoteIdentifier(schema)}`,
          ...tables.flatMap(({ name }) => [
            `CREATE TABLE ${branchTable(name)} (LIKE ${this.mainTable(name)} INCLUDING ALL)`,
            `INSERT INTO ${branchTable(name)} SELECT * FROM ${this.mainTable(name)}`,
          ]),
          ...rewriteStatements(branchTable, {
            name: input.name,
            mainDataPath,
            branchDataPath: input.dataPath(mainDataPath),
          }),
        ])
        assertRewritten(await this.query(runtime, rewriteCheckSql(branchTable)))

        await runtime.run("COMMIT")
      } catch (error) {
        await runtime.run("ROLLBACK").catch(() => undefined)

        // Another create of the same name committed first.
        if (isDuplicateSchema(error)) throw alreadyExists(input.name)
        throw error
      }
    })
  }

  async find(name: string): Promise<FoundBranch | null> {
    const schema = this.schemaOf(name)
    const held = await this.connections.withAttachedRuntime((runtime) =>
      this.schemaHolding(runtime, schema)
    )
    if (held?.name !== name || held.dataPath === undefined) return null

    return {
      catalog: { ...this.catalog, metadataSchema: schema },
      dataPath: held.dataPath,
    }
  }

  async list(): Promise<readonly string[]> {
    return this.connections.withAttachedRuntime(async (runtime) => {
      const branches = await this.branchSchemas(runtime)
      return branches.flatMap(({ name }) => (name === undefined ? [] : [name]))
    })
  }

  async drop(name: string): Promise<void> {
    const schema = this.schemaOf(name)

    await this.connections.withAttachedRuntime(async (runtime) => {
      const held = await this.schemaHolding(runtime, schema)
      if (held === null) return
      if (held.name !== name) throw notThisBranch(name, schema)

      await this.execute(runtime, [`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`])
    })
  }

  async hold(runtime: DuckDbQueryRuntime, mainDataPath: string, now: Date): Promise<void> {
    const branches = await this.branchSchemas(runtime)
    if (branches.length === 0) return

    const listed = branches.flatMap(({ schema }) =>
      ["ducklake_data_file", "ducklake_delete_file"].map(
        (table) =>
          `SELECT path FROM ${quoteIdentifier(schema)}.${quoteIdentifier(table)} WHERE NOT path_is_relative`
      )
    )
    await this.execute(runtime, [
      `UPDATE ${this.mainTable("ducklake_files_scheduled_for_deletion")} SET schedule_start = ${quoteSqlString(now.toISOString())}::timestamptz WHERE ${resolvedScheduledPath(mainDataPath)} IN (${listed.join(" UNION ALL ")})`,
    ])
  }

  /** The branch catalogs beside main's, with the name each one holds. */
  private async branchSchemas(
    runtime: DuckDbQueryRuntime
  ): Promise<readonly { readonly schema: string; readonly name?: string }[]> {
    const schemas = (
      await this.query(
        runtime,
        `SELECT table_schema::text AS schema_name FROM information_schema.tables WHERE table_name = 'ducklake_metadata' AND starts_with(table_schema::text, ${quoteSqlString(this.prefix)})`
      )
    ).map((row) => getString(row, "schema_name"))
    if (schemas.length === 0) return []

    const names = await this.query(
      runtime,
      schemas
        .map(
          (schema) =>
            `SELECT ${quoteSqlString(schema)}::text AS schema_name, value FROM ${quoteIdentifier(schema)}.ducklake_metadata WHERE key = ${quoteSqlString(BRANCH_NAME_KEY)} AND scope IS NULL`
        )
        .join(" UNION ALL ")
    )
    const nameBySchema = new Map(
      names.map((row) => [getString(row, "schema_name"), getOptionalString(row, "value")])
    )

    return schemas.map((schema) => {
      const name = nameBySchema.get(schema)
      return name === undefined ? { schema } : { schema, name }
    })
  }

  /** The branch name and data path a schema's catalog holds; null when it holds no catalog. */
  private async schemaHolding(
    runtime: DuckDbQueryRuntime,
    schema: string
  ): Promise<{ readonly name?: string; readonly dataPath?: string } | null> {
    const [exists] = await this.query(
      runtime,
      `SELECT count(*) AS tables FROM information_schema.tables WHERE table_schema = ${quoteSqlString(schema)} AND table_name = 'ducklake_metadata'`
    )
    if (getBigIntLike(exists ?? {}, "tables") === 0n) {
      const [namespace] = await this.query(
        runtime,
        `SELECT count(*) AS schemas FROM pg_namespace WHERE nspname = ${quoteSqlString(schema)}`
      )
      return getBigIntLike(namespace ?? {}, "schemas") === 0n ? null : {}
    }

    const rows = await this.query(
      runtime,
      `SELECT key, value FROM ${quoteIdentifier(schema)}.ducklake_metadata WHERE key IN (${quoteSqlString(BRANCH_NAME_KEY)}, 'data_path') AND scope IS NULL`
    )
    const value = (key: string) => {
      const row = rows.find((candidate) => getString(candidate, "key") === key)
      return row === undefined ? undefined : getOptionalString(row, "value")
    }

    const name = value(BRANCH_NAME_KEY)
    const dataPath = value("data_path")
    return {
      ...(name === undefined ? {} : { name }),
      ...(dataPath === undefined ? {} : { dataPath: withTrailingSlash(dataPath) }),
    }
  }

  /** Main's catalog tables: DuckLake's own, inlined rows included, and none of anyone else's. */
  private async catalogTables(runtime: DuckDbQueryRuntime): Promise<readonly CatalogTable[]> {
    const rows = await this.query(
      runtime,
      `SELECT t.table_name::text AS table_name, bool_or(c.column_name::text IN ('path', 'path_is_relative')) AS names_files FROM information_schema.tables t JOIN information_schema.columns c ON c.table_schema = t.table_schema AND c.table_name = t.table_name WHERE t.table_schema = ${quoteSqlString(this.mainSchema)} AND t.table_type = 'BASE TABLE' AND starts_with(t.table_name::text, 'ducklake_') GROUP BY t.table_name ORDER BY t.table_name`
    )
    return rows.map((row) => ({
      name: getString(row, "table_name"),
      namesFiles: row.names_files === true,
    }))
  }

  private schemaOf(name: string): string {
    const room = POSTGRES_IDENTIFIER_BYTES - this.prefix.length
    if (room <= HASH_LENGTH) {
      throw new LakeStorageError(
        `[SixbDuckLake] The lake's metadataSchema '${this.mainSchema}' leaves no room for its branches' schema names, which PostgreSQL caps at ${POSTGRES_IDENTIFIER_BYTES} bytes: use one of at most ${POSTGRES_IDENTIFIER_BYTES - "_branch_".length - HASH_LENGTH - 2} characters.`
      )
    }
    return `${this.prefix}${branchId(name, room)}`
  }

  private mainTable(table: string): string {
    return `${quoteIdentifier(this.mainSchema)}.${quoteIdentifier(table)}`
  }

  /** Runs where the catalog lives, in the transaction the runtime holds there. */
  private query(runtime: DuckDbQueryRuntime, sql: string) {
    return runtime.query(
      `SELECT * FROM postgres_query(${quoteSqlString(this.metadataCatalog)}, ${quoteSqlString(sql)})`
    )
  }

  /** Runs each statement where the catalog lives: DuckDB 2.0's `postgres_execute` takes one. */
  private async execute(runtime: DuckDbQueryRuntime, statements: readonly string[]): Promise<void> {
    for (const statement of statements) {
      await runtime.run(
        `CALL postgres_execute(${quoteSqlString(this.metadataCatalog)}, ${quoteSqlString(statement)})`
      )
    }
  }
}

/**
 * Branches of a DuckDB-file catalog: each a file beside main's, `<catalog>.branch-<slug>_<hash>.ducklake`.
 * Such a catalog serves one process, as main's does.
 */
class DuckDbBranchCatalogs implements BranchCatalogs {
  private readonly path: string

  constructor(
    private readonly options: DuckLakeStorageOptions,
    private readonly connections: DuckLakeConnectionManager
  ) {
    if (options.catalog.type !== "duckdb") {
      throw new LakeStorageError("[SixbDuckLake] Only PostgreSQL and DuckDB catalogs branch.")
    }
    this.path = options.catalog.path
  }

  /**
   * Main's catalog is copied in one statement, so as of one moment, into a file of its own, which
   * is rewritten and then linked to the branch's name: a failure leaves no branch, and a name
   * taken meanwhile is never replaced.
   */
  async copy(input: CopyInput): Promise<void> {
    const file = this.fileOf(input.name)
    if (await Bun.file(file).exists()) throw alreadyExists(input.name)

    const staging = `${file}.tmp-${randomBytes(6).toString("hex")}`
    const alias = `sixb_branch_copy_${randomBytes(6).toString("hex")}`
    const branchTable = (table: string) => `${alias}.main.${quoteIdentifier(table)}`

    try {
      await this.connections.withDedicatedConnection(async (runtime) => {
        await runtime.run(`ATTACH ${quoteSqlString(staging)} AS ${alias}`)
        try {
          await runtime.run(
            `COPY FROM DATABASE ${quoteIdentifier(duckLakeMetadataCatalog(this.options))} TO ${alias}`
          )

          const tables = await this.catalogTables(runtime, alias)
          assertUnderstood(tables)

          const [row] = await runtime.query(
            `SELECT value FROM ${branchTable("ducklake_metadata")} WHERE key = 'data_path' AND scope IS NULL`
          )
          const mainDataPath = withTrailingSlash(getString(row ?? {}, "value"))

          await runtime.runStatements(
            rewriteStatements(branchTable, {
              name: input.name,
              mainDataPath,
              branchDataPath: input.dataPath(mainDataPath),
            })
          )
          assertRewritten(await runtime.query(rewriteCheckSql(branchTable)))
        } finally {
          await runtime.run(`DETACH ${alias}`)
        }
      })

      await link(staging, file).catch((error: unknown) => {
        throw isFileExists(error) ? alreadyExists(input.name) : error
      })
    } finally {
      await rm(staging, { force: true })
      await rm(`${staging}.wal`, { force: true })
    }
  }

  async find(name: string): Promise<FoundBranch | null> {
    const file = this.fileOf(name)
    if (!(await Bun.file(file).exists())) return null

    const held = await this.fileHolding(file)
    if (held.name !== name || held.dataPath === undefined) return null
    return { catalog: { type: "duckdb", path: file }, dataPath: held.dataPath }
  }

  async list(): Promise<readonly string[]> {
    const names: string[] = []
    for (const file of await this.branchFiles()) {
      const { name } = await this.fileHolding(file)
      if (name !== undefined) names.push(name)
    }
    return names
  }

  async drop(name: string): Promise<void> {
    const file = this.fileOf(name)
    if (!(await Bun.file(file).exists())) return

    const held = await this.fileHolding(file)
    if (held.name !== name) throw notThisBranch(name, file)

    await rm(`${file}.wal`, { force: true })
    await rm(file, { force: true })
  }

  async hold(runtime: DuckDbQueryRuntime, mainDataPath: string, now: Date): Promise<void> {
    const scheduled = duckLakeMetadataTableName(
      this.options,
      "ducklake_files_scheduled_for_deletion"
    )

    for (const file of await this.branchFiles()) {
      await this.withBranchFile(runtime, file, async (alias) => {
        const listed = ["ducklake_data_file", "ducklake_delete_file"].map(
          (table) =>
            `SELECT path FROM ${alias}.main.${quoteIdentifier(table)} WHERE NOT path_is_relative`
        )
        await runtime.run(
          `UPDATE ${scheduled} SET schedule_start = CAST(${quoteSqlString(now.toISOString())} AS TIMESTAMPTZ) WHERE ${resolvedScheduledPath(mainDataPath)} IN (${listed.join(" UNION ALL ")})`
        )
      })
    }
  }

  /** The branch name and data path a branch file holds. */
  private async fileHolding(
    file: string
  ): Promise<{ readonly name?: string; readonly dataPath?: string }> {
    const runtime = await this.connections.runtime()

    return runtime.withConnection((connection) =>
      this.withBranchFile(connection, file, async (alias) => {
        const rows = await connection.query(
          `SELECT key, value FROM ${alias}.main.ducklake_metadata WHERE key IN (${quoteSqlString(BRANCH_NAME_KEY)}, 'data_path') AND scope IS NULL`
        )
        const value = (key: string) => {
          const row = rows.find((candidate) => getString(candidate, "key") === key)
          return row === undefined ? undefined : getOptionalString(row, "value")
        }

        const name = value(BRANCH_NAME_KEY)
        const dataPath = value("data_path")
        return {
          ...(name === undefined ? {} : { name }),
          ...(dataPath === undefined ? {} : { dataPath: withTrailingSlash(dataPath) }),
        }
      })
    )
  }

  private async withBranchFile<T>(
    runtime: DuckDbQueryRuntime,
    file: string,
    run: (alias: string) => Promise<T>
  ): Promise<T> {
    const alias = `sixb_branch_${randomBytes(6).toString("hex")}`
    await runtime.run(`ATTACH ${quoteSqlString(file)} AS ${alias} (READ_ONLY)`)
    try {
      return await run(alias)
    } finally {
      await runtime.run(`DETACH ${alias}`)
    }
  }

  /** The branch catalogs beside main's. */
  private async branchFiles(): Promise<readonly string[]> {
    const directory = dirname(this.path)
    const prefix = `${basename(this.path)}.branch-`
    const entries = await readdir(directory).catch(() => [] as string[])

    return entries
      .filter((entry) => entry.startsWith(prefix) && entry.endsWith(".ducklake"))
      .map((entry) => join(directory, entry))
  }

  private async catalogTables(
    runtime: DuckDbQueryRuntime,
    alias: string
  ): Promise<readonly CatalogTable[]> {
    const rows = await runtime.query(`
      SELECT table_name, bool_or(column_name IN ('path', 'path_is_relative')) AS names_files
      FROM duckdb_columns()
      WHERE database_name = ${quoteSqlString(alias)} AND schema_name = 'main'
      GROUP BY table_name
      ORDER BY table_name
    `)
    return rows.map((row) => ({
      name: getString(row, "table_name"),
      namesFiles: row.names_files === true,
    }))
  }

  private fileOf(name: string): string {
    return `${this.path}.branch-${branchId(name, FILE_ID_LENGTH)}.ducklake`
  }
}

interface CatalogTable {
  readonly name: string
  /** Whether the table has a `path` or `path_is_relative` column. */
  readonly namesFiles: boolean
}

function assertUnderstood(tables: readonly CatalogTable[]): void {
  if (!tables.some((table) => table.name === "ducklake_metadata")) {
    throw new LakeStorageError("[SixbDuckLake] The lake's catalog holds no DuckLake metadata.")
  }

  const unknown = tables.filter((table) => table.namesFiles && !TABLES_WITH_PATHS.has(table.name))
  if (unknown.length > 0) {
    throw new LakeStorageError(
      `[SixbDuckLake] The lake's catalog has tables naming files that this provider does not know how to branch (${unknown.map((table) => table.name).join(", ")}): a branch could delete main's files through them. Run the DuckLake build @sixb/ducklake is tested with, or upgrade @sixb/ducklake.`
    )
  }
}

/**
 * Turns a copy of main's catalog into the branch's, in either dialect:
 *
 * - Data and delete files become absolute, so they still name main's files. A relative path is
 *   relative to its table's, which is relative to its schema's, which is relative to the data path.
 * - Schemas and tables stay relative, so the branch's own files land under its data path.
 * - Main's deletion schedule is main's: none of it is the branch's to delete.
 * - The data path becomes the branch's, and the catalog says whose branch it is.
 */
function rewriteStatements(
  table: (name: string) => string,
  input: { readonly name: string; readonly mainDataPath: string; readonly branchDataPath: string }
): readonly string[] {
  const schemaLocation = `CASE WHEN s.path_is_relative THEN ${quoteSqlString(input.mainDataPath)} || s.path ELSE s.path END`
  const locations = `
    SELECT DISTINCT ON (t.table_id) t.table_id,
      CASE WHEN t.path_is_relative THEN (${schemaLocation}) || t.path ELSE t.path END AS location
    FROM ${table("ducklake_table")} AS t
    JOIN ${table("ducklake_schema")} AS s ON s.schema_id = t.schema_id
    ORDER BY t.table_id, t.begin_snapshot DESC, s.begin_snapshot DESC
  `
  const absolute = (files: string) => `
    UPDATE ${table(files)} AS f SET path = l.location || f.path, path_is_relative = false
    FROM (${locations}) AS l
    WHERE l.table_id = f.table_id AND f.path_is_relative
  `

  return [
    absolute("ducklake_data_file"),
    absolute("ducklake_delete_file"),
    `DELETE FROM ${table("ducklake_files_scheduled_for_deletion")}`,
    `UPDATE ${table("ducklake_metadata")} SET value = ${quoteSqlString(input.branchDataPath)} WHERE key = 'data_path' AND scope IS NULL`,
    `INSERT INTO ${table("ducklake_metadata")} (key, value, scope, scope_id) VALUES (${quoteSqlString(BRANCH_NAME_KEY)}, ${quoteSqlString(input.name)}, NULL, NULL)`,
  ]
}

/** Files left relative (no table found for them), and schemas or tables at an absolute path. */
function rewriteCheckSql(table: (name: string) => string): string {
  return `
    SELECT
      (SELECT count(*) FROM ${table("ducklake_data_file")} WHERE path_is_relative)
        + (SELECT count(*) FROM ${table("ducklake_delete_file")} WHERE path_is_relative) AS unresolved,
      (SELECT count(*) FROM ${table("ducklake_table")} WHERE NOT path_is_relative)
        + (SELECT count(*) FROM ${table("ducklake_schema")} WHERE NOT path_is_relative) AS absolute
  `
}

function assertRewritten(rows: readonly Record<string, unknown>[]): void {
  const [row = {}] = rows

  if (getBigIntLike(row, "unresolved") > 0n) {
    throw new LakeStorageError(
      "[SixbDuckLake] Some of the lake's files belong to no table of its catalog, so a branch could not tell where they are."
    )
  }
  if (getBigIntLike(row, "absolute") > 0n) {
    throw new LakeStorageError(
      "[SixbDuckLake] A schema or table of this lake keeps its files at a path of its own, outside the data path: a branch would write its files there. Branches need every schema and table under the data path."
    )
  }
}

/** A scheduled file of main's, as the absolute path a branch's catalog names it by. */
function resolvedScheduledPath(mainDataPath: string): string {
  return `(CASE WHEN path_is_relative THEN ${quoteSqlString(mainDataPath)} || path ELSE path END)`
}

/**
 * `<slug>_<hash>`, at most `maxLength` characters: the name in lowercase letters, digits and
 * underscores, as far as it fits, and a hash of the whole name.
 */
function branchId(name: string, maxLength: number): string {
  const hash = createHash("sha256").update(name).digest("hex").slice(0, HASH_LENGTH)
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .slice(0, Math.max(0, maxLength - HASH_LENGTH - 1))
    .replace(/^_+|_+$/g, "")

  return slug === "" ? hash : `${slug}_${hash}`
}

function assertBranchName(name: unknown): asserts name is string {
  assertCoreBranchName(name, (message) => new LakeStorageError(`[SixbDuckLake] ${message}`))
}

function alreadyExists(name: string): LakeStorageError {
  return new LakeStorageError(
    `[SixbDuckLake] This lake already has a branch '${name}'. Drop it first to create it again.`
  )
}

function notThisBranch(name: string, place: string): LakeStorageError {
  return new LakeStorageError(
    `[SixbDuckLake] '${place}' is where branch '${name}' would be kept, but it holds something else. It was left as it is.`
  )
}

function isDuplicateSchema(error: unknown): boolean {
  return error instanceof Error && /schema ".*" already exists/.test(error.message)
}

function isFileExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST"
}
