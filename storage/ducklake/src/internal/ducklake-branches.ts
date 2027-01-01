import { createHash, randomBytes } from "node:crypto"
import { link, readdir, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { Branches, BranchLogin } from "@sixb/core/lake-storage"
import { assertBranchName as assertCoreBranchName, LakeStorageError } from "@sixb/core/lake-storage"
import type { DuckLakeCatalogOptions, DuckLakeStorageOptions } from "../types"
import { getBigIntLike, getOptionalString, getString } from "./duckdb-row"
import type { DuckDbQueryRuntime } from "./duckdb-runtime"
import { DuckLakeConnectionManager } from "./ducklake-connection-manager"
import { catalogDataPath, deleteFilesUnder, siblingRoot, withTrailingSlash } from "./lake-files"
import {
  duckLakeMetadataCatalog,
  duckLakeMetadataSchema,
  duckLakeMetadataTableName,
  quoteIdentifier,
  quoteSqlString,
  withoutCatalogSecrets,
} from "./sql"

/** The key of a branch catalog's `ducklake_metadata` row holding the branch's name. */
const BRANCH_NAME_KEY = "sixb_branch"

/** Hex characters of the name's hash in a branch's identifiers: names that slug alike differ. */
const HASH_LENGTH = 10

/**
 * Main's own record of its PostgreSQL branches, in its metadata schema: each with the files of main's
 * it lists, data and deletes alike, which DuckLake numbers from one counter.
 */
const BRANCHES_TABLE = "sixb_branches"

/** How long dropping a branch waits for a lock, before it ends the sessions holding it. */
const DROP_LOCK_TIMEOUT = "2s"
const DROP_ATTEMPTS = 5

/** How long it leaves whoever reads the branch before it looks again. */
const DROP_PAUSE_MS = 1_000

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
  /**
   * The branch's catalog, or null when the lake has no branch of that name. Main's catalog is never
   * attached for it when the branch has a login of its own.
   */
  find(name: string, login?: BranchLogin): Promise<FoundBranch | null>
  list(): Promise<readonly string[]>
  /** Drops the branch's catalog. Dropping one that is not there does nothing. */
  drop(name: string): Promise<void>
  /**
   * Restarts the deletion schedule of every file of main that a branch may read, so that no pass
   * deletes it meanwhile. Runs on main's attached runtime.
   */
  hold(runtime: DuckDbQueryRuntime, mainDataPath: string, now: Date): Promise<void>
}

interface CopyInput {
  readonly name: string
  /** Whom the branch's catalog belongs to: main's own login when none. */
  readonly login?: BranchLogin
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

  /** On a PostgreSQL catalog, the branch belongs to `login`, a role of the same server. */
  async create(name: string, login?: BranchLogin): Promise<undefined> {
    assertBranchName(name)
    this.assertWritable()

    try {
      await this.catalogs.copy({
        name,
        login,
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

  async open(name: string, login?: BranchLogin): Promise<TLake> {
    assertBranchName(name)

    const found = await this.catalogs.find(name, login)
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
    await deleteFilesUnder(
      this.options,
      await this.connections.runtime(),
      branchDataPath(mainDataPath, name)
    )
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
 * in the same database. It belongs to the branch's login, which then reads and writes its catalog
 * and none of main's, or to main's own when the branch has none.
 *
 * Main's login never reads what belongs to a branch's: its owner could put a view there, and the
 * functions a view calls run as whoever reads it. What main needs of a branch it wrote itself, with
 * the copy (`BRANCHES_TABLE`).
 */
class PostgresBranchCatalogs implements BranchCatalogs {
  private readonly catalog: PostgresCatalog
  private readonly mainSchema: string
  private readonly prefix: string
  private readonly metadataCatalog: string

  constructor(
    private readonly options: DuckLakeStorageOptions,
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
    const owner = input.login ? quoteIdentifier(input.login.user) : null

    await this.createBranchesTable()
    await this.transaction(async (runtime) => {
      if (input.login) await this.assertCanScope(runtime, input.login.user)

      const tables = await this.catalogTables(runtime)
      assertUnderstood(tables)

      if (await this.schemaExists(runtime, schema)) throw alreadyExists(input.name)

      const [row] = await this.query(
        runtime,
        `SELECT value FROM ${this.mainTable("ducklake_metadata")} WHERE key = 'data_path' AND scope IS NULL`
      )
      const mainDataPath = withTrailingSlash(getString(row ?? {}, "value"))
      const branchTable = (table: string) => `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`

      await this.execute(runtime, [
        `CREATE SCHEMA ${quoteIdentifier(schema)}${owner ? ` AUTHORIZATION ${owner}` : ""}`,
        ...tables.flatMap(({ name }) => [
          `CREATE TABLE ${branchTable(name)} (LIKE ${this.mainTable(name)} INCLUDING ALL)`,
          `INSERT INTO ${branchTable(name)} SELECT * FROM ${this.mainTable(name)}`,
        ]),
        ...rewriteStatements(branchTable, {
          name: input.name,
          mainDataPath,
          branchDataPath: input.dataPath(mainDataPath),
        }),
        `INSERT INTO ${this.mainTable(BRANCHES_TABLE)} (branch, file_ids) VALUES (${quoteSqlString(input.name)}, ARRAY(
          SELECT data_file_id FROM ${this.mainTable("ducklake_data_file")}
          UNION ALL SELECT delete_file_id FROM ${this.mainTable("ducklake_delete_file")}
        ))`,
        ...(owner
          ? tables.map(({ name }) => `ALTER TABLE ${branchTable(name)} OWNER TO ${owner}`)
          : []),
      ])
      assertRewritten(await this.query(runtime, rewriteCheckSql(branchTable)))
    }).catch((error: unknown) => {
      // Another create of the same name committed first.
      throw isDuplicateSchema(error) ? alreadyExists(input.name) : error
    })
  }

  /** Attaches the branch's catalog alone, for as long as reading what it holds takes. */
  async find(name: string, login?: BranchLogin): Promise<FoundBranch | null> {
    const schema = this.schemaOf(name)
    const catalog: PostgresCatalog = { ...this.catalog, ...login, metadataSchema: schema }
    const branch = new DuckLakeConnectionManager({
      ...this.options,
      catalog,
      dataPath: undefined,
      createIfNotExists: false,
      duckdb: { ...this.options.duckdb, path: ":memory:" },
    })

    try {
      const held = await branch.withAttachedRuntime(async (runtime) =>
        heldBy(
          await this.query(
            runtime,
            heldBranchSql(`${quoteIdentifier(schema)}.${quoteIdentifier("ducklake_metadata")}`)
          )
        )
      )
      if (held.name !== name || held.dataPath === undefined) return null
      return { catalog, dataPath: held.dataPath }
    } catch (error) {
      if (isMissingCatalog(error)) return null

      // Not as the cause: DuckDB's own error quotes the connection string, password included.
      const reason = error instanceof Error ? error.message : String(error)
      throw new LakeStorageError(
        `[SixbDuckLake] Branch '${name}' could not be opened: ${withoutCatalogSecrets(reason, catalog)}`
      )
    } finally {
      await branch.close()
    }
  }

  async list(): Promise<readonly string[]> {
    return this.connections.withAttachedRuntime(async (runtime) => {
      if (!(await this.hasBranchesTable(runtime))) return []

      const rows = await this.query(runtime, `SELECT branch FROM ${this.mainTable(BRANCHES_TABLE)}`)
      return rows.map((row) => getString(row, "branch"))
    })
  }

  /**
   * What still runs on the branch, or writes there, may hold a lock on its catalog: past a short wait
   * its session is ended, and the drop tried again. Anyone else who only reads it, such as a backup,
   * stays: the drop then fails. Dropping what does not exist does nothing.
   */
  async drop(name: string): Promise<void> {
    const schema = this.schemaOf(name)

    for (let attempt = 1; ; attempt += 1) {
      const last = attempt === DROP_ATTEMPTS

      // Asked first: a parallel `pg_dump` gives up as soon as a drop waits in line for its tables.
      if (await this.isRead(schema)) {
        if (last) throw schemaInUse(schema)
        await Bun.sleep(DROP_PAUSE_MS)
        continue
      }

      try {
        return await this.transaction(async (runtime) => {
          const recorded = await this.hasBranchesTable(runtime)
          await this.execute(runtime, [
            `SET LOCAL lock_timeout = ${quoteSqlString(DROP_LOCK_TIMEOUT)}`,
            `DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`,
            ...(recorded
              ? [
                  `DELETE FROM ${this.mainTable(BRANCHES_TABLE)} WHERE branch = ${quoteSqlString(name)}`,
                ]
              : []),
          ])
        })
      } catch (error) {
        if (!isLockTimeout(error)) throw error
        if (last) throw schemaInUse(schema, error)
        await this.endLockHolders(schema)
      }
    }
  }

  async hold(runtime: DuckDbQueryRuntime, _mainDataPath: string, now: Date): Promise<void> {
    if (!(await this.hasBranchesTable(runtime))) return

    await this.execute(runtime, [
      `UPDATE ${this.mainTable("ducklake_files_scheduled_for_deletion")} SET schedule_start = ${quoteSqlString(now.toISOString())}::timestamptz
      WHERE data_file_id IN (SELECT unnest(file_ids) FROM ${this.mainTable(BRANCHES_TABLE)})`,
    ])
  }

  /** Apart from the copy: a transaction that waits for another to create it fails once it has. */
  private async createBranchesTable(): Promise<void> {
    await this.connections.withAttachedRuntime(async (runtime) => {
      if (await this.hasBranchesTable(runtime)) return

      await this.execute(runtime, [
        `CREATE TABLE IF NOT EXISTS ${this.mainTable(BRANCHES_TABLE)} (branch text PRIMARY KEY, file_ids bigint[] NOT NULL)`,
      ]).catch(async (error: unknown) => {
        if (!(await this.hasBranchesTable(runtime))) throw error
      })
    })
  }

  private async hasBranchesTable(runtime: DuckDbQueryRuntime): Promise<boolean> {
    const [row] = await this.query(
      runtime,
      `SELECT count(*) AS tables FROM pg_tables WHERE schemaname = ${quoteSqlString(this.mainSchema)} AND tablename = ${quoteSqlString(BRANCHES_TABLE)}`
    )
    return getBigIntLike(row ?? {}, "tables") > 0n
  }

  /**
   * Checks what keeps a branch's login to its own catalog. It is a role of the server that holds the
   * project's storage: this catalog has to be there too, and its own login one that acts for the
   * role, as the one that made it does. And no schema of the database may take a function from it:
   * main's queries, DuckLake's included, would find it on their search path, and run it as main.
   */
  private async assertCanScope(runtime: DuckDbQueryRuntime, role: string): Promise<void> {
    const [row] = await this.query(
      runtime,
      `SELECT count(*) AS roles FROM pg_roles WHERE rolname = ${quoteSqlString(role)} AND pg_has_role(current_user, oid, 'MEMBER')`
    )
    if (getBigIntLike(row ?? {}, "roles") !== 1n) {
      throw new LakeStorageError(
        "[SixbDuckLake] A branch's catalog belongs to the login that the project's PostgreSQL storage made for it, and this catalog can't give it one. Keep the catalog on the same PostgreSQL server as the storage, reached with the same user."
      )
    }

    const [open] = await this.query(
      runtime,
      "SELECT quote_ident(nspname) AS name FROM pg_namespace WHERE has_schema_privilege('public', oid, 'CREATE') AND nspname !~ '^pg_' LIMIT 1"
    )
    if (!open) return

    const schema = getString(open, "name")
    throw new LakeStorageError(
      `[SixbDuckLake] Every login of the catalog's database may create functions in its schema ${schema}, and main's queries could run a branch's. Run there: REVOKE CREATE ON SCHEMA ${schema} FROM PUBLIC`
    )
  }

  /** Whether a session that isn't the branch's has the schema's tables locked, only to read them. */
  private async isRead(schema: string): Promise<boolean> {
    const readers = await this.connections.withAttachedRuntime((runtime) =>
      this.query(
        runtime,
        `SELECT l.pid FROM pg_locks l
        JOIN pg_class c ON c.oid = l.relation
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE n.nspname = ${quoteSqlString(schema)} AND l.granted AND l.pid <> pg_backend_pid()
          AND a.usesysid IS DISTINCT FROM n.nspowner
        GROUP BY l.pid HAVING bool_and(l.mode = 'AccessShareLock')
        LIMIT 1`
      )
    )
    return readers.length > 0
  }

  /**
   * Ends the branch's own sessions holding a lock in the schema, and any that writes there, but for
   * those main's login may not end: autovacuum's, which gives way by itself, or a superuser's.
   */
  private async endLockHolders(schema: string): Promise<void> {
    await this.connections.withAttachedRuntime((runtime) =>
      this.query(
        runtime,
        `SELECT pg_terminate_backend(pid) AS ended FROM (
          SELECT DISTINCT l.pid FROM pg_locks l
          JOIN pg_class c ON c.oid = l.relation
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE n.nspname = ${quoteSqlString(schema)} AND l.granted
            AND (a.usesysid = n.nspowner OR l.mode <> 'AccessShareLock')
            AND pg_has_role(a.usesysid, 'USAGE')
        ) AS sessions
        WHERE pid <> pg_backend_pid()`
      )
    )
  }

  /** One transaction where the catalog lives, on a connection of its own. */
  private async transaction(run: (runtime: DuckDbQueryRuntime) => Promise<void>): Promise<void> {
    await this.connections.withDedicatedConnection(async (runtime) => {
      await runtime.run("BEGIN TRANSACTION")
      try {
        await run(runtime)
        await runtime.run("COMMIT")
      } catch (error) {
        await runtime.run("ROLLBACK").catch(() => undefined)
        throw error
      }
    })
  }

  private async schemaExists(runtime: DuckDbQueryRuntime, schema: string): Promise<boolean> {
    const [row] = await this.query(
      runtime,
      `SELECT count(*) AS schemas FROM pg_namespace WHERE nspname = ${quoteSqlString(schema)}`
    )
    return getBigIntLike(row ?? {}, "schemas") > 0n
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
  private async fileHolding(file: string): Promise<HeldBranch> {
    const runtime = await this.connections.runtime()

    return runtime.withConnection((connection) =>
      this.withBranchFile(connection, file, async (alias) => {
        const rows = await connection.query(heldBranchSql(`${alias}.main.ducklake_metadata`))
        return heldBy(rows)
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

/** The branch a catalog says it is, and where it writes its files. */
interface HeldBranch {
  readonly name?: string
  readonly dataPath?: string
}

function heldBranchSql(metadata: string): string {
  return `SELECT key, value FROM ${metadata} WHERE key IN (${quoteSqlString(BRANCH_NAME_KEY)}, 'data_path') AND scope IS NULL`
}

function heldBy(rows: readonly Record<string, unknown>[]): HeldBranch {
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

/** PostgreSQL's own words, which reach here inside a DuckDB error. */
function isLockTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.includes("due to lock timeout")
}

function schemaInUse(schema: string, cause?: unknown): LakeStorageError {
  return new LakeStorageError(
    `[SixbDuckLake] The catalog's schema '${schema}' is not dropped yet: another session still reads it, such as a backup. Drop the branch again once that is done.`,
    { cause }
  )
}

/** DuckLake's own words for a schema that holds no catalog, attached without creating one. */
function isMissingCatalog(error: unknown): boolean {
  return error instanceof Error && /Existing DuckLake at .* does not exist/.test(error.message)
}

function isFileExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST"
}
