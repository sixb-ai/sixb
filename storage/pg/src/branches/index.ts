import { randomBytes, randomUUID } from "node:crypto"
import type { Branches, BranchLogin, ExecutionStorage } from "@sixb/core/storage"
import { quoteIdent } from "../migrations"
import type { ReservedSQL, SQL, SQLClient } from "../pg-client"
import { pgErrorCode } from "../storage-errors"
import { runPgTransactionOn, undoOnFailure, withReservedPgConnection } from "../transactions"
import { copyIntoBranch } from "./copy"
import {
  assertBranchName,
  type BranchSchemaComment,
  branchRoleName,
  branchSchemaComment,
  branchSchemaName,
  branchSchemaPrefix,
  parseBranchSchemaComment,
} from "./names"

/**
 * Branches of a PostgreSQL storage: a schema per branch in production's database, owned by a role
 * of its own.
 *
 * The role logs in with a password `create` draws and returns, and a branch's storage connects with
 * nothing else: the process that opens it needs no login of production's. The role owns its schema
 * and nothing else, and holds no privilege on production's: a statement naming production's tables
 * fails instead of reaching them. Its sessions run under timeouts, so a branch never holds back
 * production's vacuum for long, and take their advisory locks apart from production's
 * (`lockAdvisoryKeys`).
 *
 * The schema's comment names its branch, `loading` until the copy finished (`./copy.ts`): `list`
 * leaves such a schema out, `open` refuses it, and `create` drops it before starting again.
 * Production's login needs `CREATEROLE`.
 */
export interface PgBranchesHost<TStorage> {
  /** Production's schema. */
  readonly schemaName: string
  /** Production's pool. */
  readonly sql: SQL
  /** Its size, which sizes a copy's lanes (`copyLanesFor`). */
  readonly poolSize: number
  /** A pool on production's database, as production's login or as a branch's own. */
  connect(input: {
    readonly max: number
    readonly schemaName: string
    readonly branch?: PgBranchSession
  }): SQL
  /** Production's execution store on a client. */
  executionsOn(sql: SQL): ExecutionStorage
  /** A storage on a branch. */
  open(session: PgBranchSession): TStorage
}

/** How a branch's sessions start. */
export interface PgBranchSession {
  readonly schema: string
  /** The branch's own, whose user is its role. */
  readonly login: BranchLogin
  /** Whether the server bounds whole transactions (`transaction_timeout`, PostgreSQL 17). */
  readonly transactionTimeout: boolean
}

/** What a branch's sessions may take from production's instance. */
export const PG_BRANCH_TIMEOUTS = {
  statementMillis: 15 * 60_000,
  idleInTransactionMillis: 60_000,
  transactionMillis: 30 * 60_000,
} as const

/**
 * Connections a branch's login may hold, so that a leak in what runs on one never takes the rest of
 * the instance's: more than a preview's two releases take while a push swaps them.
 */
const PG_BRANCH_CONNECTIONS = 40

/** Copies a process runs at once, unless its branches worker is given another `concurrency`. */
const COPIES_AT_ONCE = 2

/** Past a few, more lanes stop paying: they share production's CPU. */
const MAX_COPY_LANES = 4

/**
 * Parallel lanes of a copy, each one connection as production's login and one as the branch's
 * role, outside the pool and its process's connection budget. The first lane's login connection
 * holds the branch's creation from its start to its end. Sized from the pool, so that the copies a
 * process runs at once open no more than the pool holds, one lane at least: 1 on a worker, 4 from
 * a pool of 16.
 */
export function copyLanesFor(poolSize: number): number {
  const lanes = Math.floor(poolSize / (COPIES_AT_ONCE * 2))
  return Math.max(1, Math.min(MAX_COPY_LANES, lanes))
}

/** How long dropping a branch waits for a lock, before it ends the sessions writing there. */
const DROP_LOCK_TIMEOUT = "2s"
const DROP_ATTEMPTS = 5

/** How long it leaves whoever reads the branch before it looks again. */
const DROP_PAUSE_MS = 1_000

/** How long reading the branches' sizes waits for a lock, such as a migration's of a branch. */
const SIZES_LOCK_TIMEOUT = "500ms"

/** `lock_not_available`: a statement waited for a lock past its `lock_timeout`. */
const LOCK_TIMEOUT_CODE = "55P03"

/** `disk_full`: production's disk, which a copy that failed may have filled. */
const DISK_FULL_CODE = "53100"

/** A password, or a login, the server doesn't take: `invalid_password`, `invalid_authorization`. */
const LOGIN_REFUSED_CODES = new Set(["28P01", "28000"])

interface ServerFacts {
  readonly database: string
  readonly version: number
}

export class PgStorageBranches<TStorage extends { close(): Promise<void> }>
  implements Branches<TStorage>
{
  readonly #host: PgBranchesHost<TStorage>
  readonly #opened = new Map<string, Set<TStorage>>()
  #server: Promise<ServerFacts> | undefined

  constructor(host: PgBranchesHost<TStorage>) {
    this.#host = host
  }

  async create(name: string): Promise<BranchLogin> {
    assertBranchName(name)
    await this.#assertCanCreateRoles()
    await this.#assertNoOpenSchema()
    const { database } = await this.#facts()
    const schema = branchSchemaName(this.#host.schemaName, name)
    const role = branchRoleName(database, schema)
    // Plain letters and digits: it goes into connection strings and SQL as it is.
    const branchLogin = { user: role, password: randomBytes(32).toString("hex") }

    // A copy lasts, so it runs on connections of its own: it holds none of the pool's, and two at
    // once cannot wait for each other's.
    const lanes = copyLanesFor(this.#host.poolSize)
    const asLogin = this.#host.connect({ max: lanes, schemaName: this.#host.schemaName })
    try {
      await withReservedPgConnection(asLogin, (login) =>
        this.#createAlone(login, name, schema, async () => {
          await this.#dropSchemaAndRole(login, schema, role)

          await this.#createSchemaAndRole(login, name, schema, branchLogin)
          try {
            await this.#copy({ asLogin, login, lanes, schema, branchLogin })
            await this.#comment(login, schema, { branch: name, state: "ready" })
          } catch (error) {
            // On the pool: `login`'s session may be what failed.
            const { sql } = this.#host
            await this.#dropSchemaAndRole(sql, schema, role).catch((cleanup: unknown) => {
              console.error(
                `[SixbPg] Branch '${name}' could not be created, and its schema '${schema}' could not be dropped: drop the branch to remove it.`,
                cleanup
              )
            })
            throw error
          }
        })
      )
    } finally {
      await asLogin.end({ timeout: 5 })
    }
    return branchLogin
  }

  /**
   * One create of a branch at a time, across processes, and none of a branch that is there. The
   * lock is `login`'s session's, so a process that stops releases it, and the next create finds its
   * `loading` schema and starts again.
   */
  async #createAlone(
    login: ReservedSQL,
    name: string,
    schema: string,
    create: () => Promise<void>
  ): Promise<void> {
    const key = `sixb.branches.create:${schema}`
    const [lock] = await login<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(hashtextextended(${key}, 0)) AS locked`
    if (!lock?.locked) {
      throw new Error(
        `[SixbPg] Branch '${name}' is being created by another process: wait for it to finish.`
      )
    }

    const unlock = () => login`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`
    await undoOnFailure(async () => {
      if ((await this.#state(login, schema, name)) === "ready") throw branchExists(name)
      await create()
    }, unlock)
    await unlock()
  }

  /** Reaches the database as the branch's login alone: production's pool may have none to use. */
  async open(name: string, login?: BranchLogin): Promise<TStorage> {
    assertBranchName(name)
    if (!login) {
      throw new Error(`[SixbPg] Branch '${name}' opens with the login its creation returned.`)
    }
    const schema = branchSchemaName(this.#host.schemaName, name)

    const session = await this.#sessionOn(name, schema, login)
    const storage = this.#host.open(session)
    const opened = this.#opened.get(name) ?? new Set()
    opened.add(storage)
    this.#opened.set(name, opened)
    return storage
  }

  /** Checks that the login reaches the branch, whole, before a storage is made on it. */
  async #sessionOn(name: string, schema: string, login: BranchLogin): Promise<PgBranchSession> {
    const session = { schema, login, transactionTimeout: false }
    const sql = this.#host.connect({ max: 1, schemaName: schema, branch: session })
    try {
      const state = await this.#state(sql, schema, name)
      if (state === null) throw branchMissing(name)
      if (state === "loading") {
        throw new Error(
          `[SixbPg] Branch '${name}' is being created, or its creation stopped: wait for it, or create it again.`
        )
      }

      const { version } = await readFacts(sql)
      return { ...session, transactionTimeout: hasTransactionTimeout(version) }
    } catch (error) {
      if (LOGIN_REFUSED_CODES.has(pgErrorCode(error) ?? "")) throw loginRefused(name, error)
      throw error
    } finally {
      await sql.end({ timeout: 5 })
    }
  }

  async list(): Promise<readonly string[]> {
    const rows = await this.#host.sql<{ comment: string | null }[]>`
      SELECT obj_description(oid, 'pg_namespace') AS comment FROM pg_namespace
      WHERE starts_with(nspname, ${branchSchemaPrefix(this.#host.schemaName)})
    `
    return rows
      .flatMap((row) => {
        const comment = parseBranchSchemaComment(row.comment)
        return comment?.state === "ready" ? [comment.branch] : []
      })
      .sort()
  }

  /** Reading a table's size takes a lock on it: past a short wait, no size is known this time. */
  async sizes(names: readonly string[]): Promise<ReadonlyMap<string, number>> {
    const branches = new Map(
      names.map((name) => [branchSchemaName(this.#host.schemaName, name), name])
    )
    if (branches.size === 0) return new Map()

    const measure = async (connection: ReservedSQL) =>
      connection<{ schema: string; bytes: string }[]>`
        SELECT n.nspname AS schema, sum(pg_total_relation_size(c.oid))::text AS bytes
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY(${[...branches.keys()]}) AND c.relkind = 'r'
        GROUP BY n.nspname`
    try {
      const rows = await withReservedPgConnection(
        this.#host.sql,
        (connection) =>
          runPgTransactionOn(
            connection,
            () => measure(connection),
            "readCommitted",
            SIZES_LOCK_TIMEOUT
          ),
        "scan"
      )
      return new Map(rows.map(({ schema, bytes }) => [branches.get(schema)!, Number(bytes)]))
    } catch (error) {
      if (pgErrorCode(error) === LOCK_TIMEOUT_CODE) return new Map()
      throw error
    }
  }

  async drop(name: string): Promise<void> {
    assertBranchName(name)
    const schema = branchSchemaName(this.#host.schemaName, name)

    for (const storage of this.#opened.get(name) ?? []) await storage.close()
    this.#opened.delete(name)

    const { database } = await this.#facts()
    await this.#dropSchemaAndRole(this.#host.sql, schema, branchRoleName(database, schema))
  }

  /** Closes every branch storage `open` gave, with production's storage. */
  async close(): Promise<void> {
    const opened = [...this.#opened.values()].flatMap((storages) => [...storages])
    this.#opened.clear()
    await Promise.all(opened.map((storage) => storage.close()))
  }

  async #assertCanCreateRoles(): Promise<void> {
    const [user] = await this.#host.sql<{ name: string; allowed: boolean }[]>`
      SELECT rolname AS name, rolsuper OR rolcreaterole AS allowed
      FROM pg_roles WHERE rolname = current_user
    `
    if (user?.allowed) return

    const login = user?.name ?? "the database user"
    throw new Error(
      `[SixbPg] Branches need production's database user '${login}' to create roles, one per branch. As a superuser, run: ALTER ROLE ${quoteIdent(login)} CREATEROLE`
    )
  }

  /**
   * No schema of the database may take a function from a branch's login: a query of production's
   * that has the schema on its search path would find it, and run it as production. PostgreSQL's own
   * schemas, `pg_…`, hold only what a session makes for itself.
   */
  async #assertNoOpenSchema(): Promise<void> {
    const [open] = await this.#host.sql<{ name: string }[]>`
      SELECT nspname AS name FROM pg_namespace
      WHERE has_schema_privilege('public', oid, 'CREATE') AND nspname !~ '^pg_' LIMIT 1
    `
    if (!open) return

    throw new Error(
      `[SixbPg] Every login of production's database may create functions in its schema '${open.name}', and production's queries could run a branch's. Run there: REVOKE CREATE ON SCHEMA ${quoteIdent(open.name)} FROM PUBLIC`
    )
  }

  /**
   * The branch's role and its schema, `loading`. Production's login is made a member with the
   * role's privileges and the right to act as it: it creates the schema for the role, copies
   * production's rows into its tables, and ends its sessions.
   */
  async #createSchemaAndRole(
    login: ReservedSQL,
    name: string,
    schema: string,
    { user: role, password }: BranchLogin
  ): Promise<void> {
    const { version } = await this.#facts()
    await runPgTransactionOn(login, async () => {
      await login.unsafe(
        `CREATE ROLE ${quoteIdent(role)} LOGIN PASSWORD ${literal(password)} CONNECTION LIMIT ${PG_BRANCH_CONNECTIONS} NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
      )
      await this.#letConnect(login, role)
      // PostgreSQL 16 made a member's rights explicit: one created with CREATEROLE only administers it.
      await login.unsafe(
        `GRANT ${quoteIdent(role)} TO CURRENT_USER${version >= 160000 ? " WITH INHERIT TRUE, SET TRUE" : ""}`
      )
      await login.unsafe(`CREATE SCHEMA ${quoteIdent(schema)} AUTHORIZATION ${quoteIdent(role)}`)
      await login.unsafe(
        `COMMENT ON SCHEMA ${quoteIdent(schema)} IS ${literal(branchSchemaComment({ branch: name, state: "loading" }))}`
      )
    })
  }

  /**
   * Every login may connect to a database, unless it took that from them (`REVOKE CONNECT … FROM
   * PUBLIC`): the branch's then gets it, until its role is dropped.
   */
  async #letConnect(login: ReservedSQL, role: string): Promise<void> {
    const { database } = await this.#facts()
    const [connect] = await login<{ allowed: boolean; user: string; grants: boolean }[]>`
      SELECT has_database_privilege(${role}, ${database}, 'CONNECT') AS allowed,
        current_user AS user,
        has_database_privilege(${database}, 'CONNECT WITH GRANT OPTION') AS grants`
    if (!connect || connect.allowed) return

    if (!connect.grants) {
      throw new Error(
        `[SixbPg] Branches need their logins to connect to production's database '${database}', which production's user '${connect.user}' cannot let them. As the database's owner, run: GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${quoteIdent(connect.user)} WITH GRANT OPTION`
      )
    }
    await login.unsafe(`GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${quoteIdent(role)}`)
  }

  async #copy(input: {
    readonly asLogin: SQL
    readonly login: ReservedSQL
    readonly lanes: number
    readonly schema: string
    readonly branchLogin: BranchLogin
  }): Promise<void> {
    const { asLogin, login, lanes, schema, branchLogin } = input
    const { version } = await this.#facts()
    const asBranch = this.#host.connect({
      max: lanes,
      schemaName: schema,
      branch: {
        schema,
        login: branchLogin,
        transactionTimeout: hasTransactionTimeout(version),
      },
    })

    try {
      await copyIntoBranch({
        productionSchema: this.#host.schemaName,
        branchSchema: schema,
        executionId: `exec_branch_${randomUUID()}`,
        asLogin,
        login,
        asBranch,
        lanes,
        executionsOn: (sql) => this.#host.executionsOn(sql),
      })
    } finally {
      await asBranch.end({ timeout: 5 })
    }
  }

  async #comment(login: ReservedSQL, schema: string, comment: BranchSchemaComment): Promise<void> {
    await login.unsafe(
      `COMMENT ON SCHEMA ${quoteIdent(schema)} IS ${literal(branchSchemaComment(comment))}`
    )
  }

  /** The branch's state from its schema's comment; null without a schema. */
  async #state(
    sql: SQLClient,
    schema: string,
    name: string
  ): Promise<BranchSchemaComment["state"] | null> {
    const [row] = await sql<{ comment: string | null }[]>`
      SELECT obj_description(oid, 'pg_namespace') AS comment FROM pg_namespace
      WHERE nspname = ${schema}
    `
    if (!row) return null

    const comment = parseBranchSchemaComment(row.comment)
    if (comment?.branch !== name) {
      throw new Error(
        `[SixbPg] Schema '${schema}' exists but does not hold branch '${name}': drop it, or choose another branch name.`
      )
    }
    return comment.state
  }

  /**
   * Drops the schema with everything in it, then the role. Its login goes first, and the sessions it
   * opened, so nothing comes back meanwhile. Any other session that writes in the schema is ended,
   * and the drop tried again. One that only reads it is somebody's, such as a backup's, and stays:
   * the drop then fails. Dropping what does not exist does nothing.
   */
  async #dropSchemaAndRole(sql: SQL | ReservedSQL, schema: string, role: string): Promise<void> {
    await this.#endLogin(sql, role)

    for (let attempt = 1; ; attempt += 1) {
      const last = attempt === DROP_ATTEMPTS

      // Asked first: a parallel `pg_dump` gives up as soon as a drop waits in line for its tables.
      if (await this.#isRead(sql, schema)) {
        if (last) throw schemaInUse(schema)
        await Bun.sleep(DROP_PAUSE_MS)
        continue
      }

      try {
        return await this.#dropOnce(sql, schema, role)
      } catch (error) {
        const code = pgErrorCode(error)
        if (code !== LOCK_TIMEOUT_CODE && code !== DISK_FULL_CODE) throw error
        if (last) throw code === LOCK_TIMEOUT_CODE ? schemaInUse(schema, error) : error

        if (code === LOCK_TIMEOUT_CODE) await this.#endWriters(sql, schema)
        else await this.#makeRoom(sql, schema)
      }
    }
  }

  async #dropOnce(sql: SQL | ReservedSQL, schema: string, role: string): Promise<void> {
    await withReservedPgConnection(sql, async (connection) => {
      await connection.unsafe(`SET lock_timeout = '${DROP_LOCK_TIMEOUT}'`)
      try {
        await connection.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
        const [exists] = await connection<{ exists: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${role}) AS exists`
        if (exists?.exists) {
          await connection.unsafe(`DROP OWNED BY ${quoteIdent(role)}`)
          await connection.unsafe(`DROP ROLE ${quoteIdent(role)}`)
        }
      } finally {
        await connection.unsafe("RESET lock_timeout")
      }
    })
  }

  /**
   * Dropping a schema writes to the database's catalog, which a full disk refuses. Dropping one table
   * writes next to nothing: the largest that goes gives the rest its room.
   */
  async #makeRoom(sql: SQL | ReservedSQL, schema: string): Promise<void> {
    const tables = await sql<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND c.relkind = 'r'
      ORDER BY pg_total_relation_size(c.oid) DESC`

    for (const { name } of tables) {
      const table = `${quoteIdent(schema)}.${quoteIdent(name)}`
      try {
        await withReservedPgConnection(sql, (connection) =>
          runPgTransactionOn(
            connection,
            () => connection.unsafe(`DROP TABLE IF EXISTS ${table} CASCADE`),
            "readCommitted",
            DROP_LOCK_TIMEOUT
          )
        )
        return
      } catch (error) {
        if (pgErrorCode(error) !== DISK_FULL_CODE) throw error
      }
    }
  }

  async #endLogin(sql: SQLClient, role: string): Promise<void> {
    const [found] = await sql`SELECT 1 FROM pg_roles WHERE rolname = ${role}`
    if (!found) return

    await sql.unsafe(`ALTER ROLE ${quoteIdent(role)} NOLOGIN`)
    await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = ${role}`
  }

  /** Whether another session has the schema's tables locked, only to read them. */
  async #isRead(sql: SQLClient, schema: string): Promise<boolean> {
    const readers = await sql`
      SELECT l.pid FROM pg_locks l
      JOIN pg_class c ON c.oid = l.relation
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND l.granted AND l.pid <> pg_backend_pid()
      GROUP BY l.pid HAVING bool_and(l.mode = 'AccessShareLock')
      LIMIT 1`
    return readers.length > 0
  }

  /**
   * Ends the sessions holding more than a read's lock in the schema, but for those production's login
   * may not end: autovacuum's, which gives way by itself, or a superuser's.
   */
  async #endWriters(sql: SQLClient, schema: string): Promise<void> {
    await sql`
      SELECT pg_terminate_backend(pid) FROM (
        SELECT DISTINCT l.pid FROM pg_locks l
        JOIN pg_class c ON c.oid = l.relation
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE n.nspname = ${schema} AND l.granted AND l.mode <> 'AccessShareLock'
          AND pg_has_role(a.usesysid, 'USAGE')
      ) AS sessions
      WHERE pid <> pg_backend_pid()
    `
  }

  #facts(): Promise<ServerFacts> {
    this.#server ??= readFacts(this.#host.sql)
    return this.#server
  }
}

async function readFacts(sql: SQL): Promise<ServerFacts> {
  const [facts] = await sql<ServerFacts[]>`
    SELECT current_database() AS database,
      current_setting('server_version_num')::int AS version
  `
  return facts!
}

/** `transaction_timeout` came with PostgreSQL 17, which refuses a connection that names it before. */
function hasTransactionTimeout(version: number): boolean {
  return version >= 170000
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function branchExists(name: string): Error {
  return new Error(
    `[SixbPg] Branch '${name}' exists already: open it, or drop it to create it again.`
  )
}

/** A login lasts as long as the copy it was made for. The server's own words tell the other causes. */
function loginRefused(name: string, cause: unknown): Error {
  const reason = cause instanceof Error ? ` (${cause.message})` : ""
  return new Error(
    `[SixbPg] The database refused the login of branch '${name}': its copy was made again or deleted since, or the storage's address is not production's${reason}.`,
    { cause }
  )
}

function schemaInUse(schema: string, cause?: unknown): Error {
  return new Error(
    `[SixbPg] Schema '${schema}' is not dropped yet: another session still reads it, such as a backup. Drop the branch again once that is done.`,
    { cause }
  )
}

function branchMissing(name: string): Error {
  return new Error(`[SixbPg] No branch '${name}' in this storage: create it first.`)
}
