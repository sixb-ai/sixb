import { randomUUID } from "node:crypto"
import type { Branches, ExecutionStorage } from "@sixb/core/storage"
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
 * The role cannot log in. A branch's storage connects with production's own login and acts as the
 * role from its first statement (the `role` startup parameter), with the branch's schema as its
 * `search_path`. The role owns its schema and nothing else, and holds no privilege on production's
 * schema: a statement naming production's tables fails instead of reaching them. Its sessions run
 * under timeouts, so a branch never holds back production's vacuum for long, and take their
 * advisory locks apart from production's (`lockAdvisoryKeys`).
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
  /** A pool of production's login on production's database, apart from production's own. */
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
  readonly role: string
  /** Whether the server bounds whole transactions (`transaction_timeout`, PostgreSQL 17). */
  readonly transactionTimeout: boolean
}

/** What a branch's sessions may take from production's instance. */
export const PG_BRANCH_TIMEOUTS = {
  statementMillis: 15 * 60_000,
  idleInTransactionMillis: 60_000,
  transactionMillis: 30 * 60_000,
} as const

/** Copies a process runs at once: core's `MAX_COPIES_PER_PROJECT`. */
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

/** How long dropping a branch waits for a lock, before it ends the sessions holding it. */
const DROP_LOCK_TIMEOUT = "2s"
const DROP_ATTEMPTS = 5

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

  async create(name: string): Promise<void> {
    assertBranchName(name)
    await this.#assertCanCreateRoles()
    const { database } = await this.#facts()
    const schema = branchSchemaName(this.#host.schemaName, name)
    const role = branchRoleName(database, schema)

    // A copy lasts, so it runs on connections of its own: it holds none of the pool's, and two at
    // once cannot wait for each other's.
    const lanes = copyLanesFor(this.#host.poolSize)
    const asLogin = this.#host.connect({ max: lanes, schemaName: this.#host.schemaName })
    try {
      await withReservedPgConnection(asLogin, (login) =>
        this.#createAlone(login, name, schema, async () => {
          await this.#dropSchemaAndRole(login, schema, role)

          await this.#createSchemaAndRole(login, name, schema, role)
          try {
            await this.#copy({ asLogin, login, lanes, schema, role })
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

  async open(name: string): Promise<TStorage> {
    assertBranchName(name)
    const schema = branchSchemaName(this.#host.schemaName, name)

    const state = await this.#state(this.#host.sql, schema, name)
    if (state === null) throw branchMissing(name)
    if (state === "loading") {
      throw new Error(
        `[SixbPg] Branch '${name}' is being created, or its creation stopped: wait for it, or create it again.`
      )
    }

    const facts = await this.#facts()
    const storage = this.#host.open({
      schema,
      role: branchRoleName(facts.database, schema),
      transactionTimeout: facts.version >= 170000,
    })
    const opened = this.#opened.get(name) ?? new Set()
    opened.add(storage)
    this.#opened.set(name, opened)
    return storage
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
   * The role, without login, and its schema, `loading`. Production's login is made a member with
   * the role's privileges and the right to act as it: it creates the schema for the role, copies
   * production's rows into its tables, and ends its sessions.
   */
  async #createSchemaAndRole(
    login: ReservedSQL,
    name: string,
    schema: string,
    role: string
  ): Promise<void> {
    const { version } = await this.#facts()
    await runPgTransactionOn(login, async () => {
      await login.unsafe(
        `CREATE ROLE ${quoteIdent(role)} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
      )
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

  async #copy(input: {
    readonly asLogin: SQL
    readonly login: ReservedSQL
    readonly lanes: number
    readonly schema: string
    readonly role: string
  }): Promise<void> {
    const { asLogin, login, lanes, schema, role } = input
    const { version } = await this.#facts()
    const asBranch = this.#host.connect({
      max: lanes,
      schemaName: schema,
      branch: { schema, role, transactionTimeout: version >= 170000 },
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
   * Drops the schema with everything in it, then the role. A branch session holding a lock the
   * drop waits for is ended, and the drop tried again. Dropping what does not exist does nothing.
   */
  async #dropSchemaAndRole(sql: SQL | ReservedSQL, schema: string, role: string): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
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
        return
      } catch (error) {
        if (pgErrorCode(error) !== "55P03" || attempt === DROP_ATTEMPTS) throw error
        await this.#endSessions(sql, schema, role)
      }
    }
  }

  /** Ends the branch's sessions, and any other holding a lock in its schema. */
  async #endSessions(sql: SQLClient, schema: string, role: string): Promise<void> {
    await sql`
      SELECT pg_terminate_backend(pid) FROM (
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = ${role}
        UNION
        SELECT l.pid FROM pg_locks l
        JOIN pg_class c ON c.oid = l.relation
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${schema}
      ) AS sessions
      WHERE pid <> pg_backend_pid()
    `
  }

  #facts(): Promise<ServerFacts> {
    this.#server ??= this.#host.sql<ServerFacts[]>`
      SELECT current_database() AS database,
        current_setting('server_version_num')::int AS version
    `.then(([facts]) => facts!)
    return this.#server
  }
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function branchExists(name: string): Error {
  return new Error(
    `[SixbPg] Branch '${name}' exists already: open it, or drop it to create it again.`
  )
}

function branchMissing(name: string): Error {
  return new Error(`[SixbPg] No branch '${name}' in this storage: create it first.`)
}
