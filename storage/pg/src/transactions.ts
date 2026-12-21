import { createHash } from "node:crypto"
import { admitPgWork, type PgWork } from "./admission"
import { PG_LOCK_SCOPE_SETTING, type ReservedSQL, type SQL, type SQLClient } from "./pg-client"
import {
  explainPgError,
  isConnectionLost,
  isInFailedTransaction,
  isLockTimeout,
  lockHeld,
} from "./storage-errors"

// Transactions are driven here on a reserved connection, with BEGIN, COMMIT and ROLLBACK sent by
// hand rather than through porsager's `sql.begin`: the isolation level is part of `BEGIN`, a
// store's work can join a transaction already open, and a COMMIT that PostgreSQL turned into a
// rollback is an error (`runPgTransactionOn`).
//
// A connection lost during a transaction is not handed back to the pool. PostgreSQL has already
// rolled the transaction back and ended the session, and the pool replaces a closed connection on
// its own.

export type PgStoreClient = SQL | SQLClient

export interface RunPgTransactionOptions {
  /**
   * The isolation the work needs. A transaction this opens always names its level: this one, or
   * READ COMMITTED, so no store depends on the server's `default_transaction_isolation`. Inside an
   * outer transaction of this provider, a work that needs READ COMMITTED refuses to join one at a
   * stricter level, whose snapshot would hide what the writes before it committed.
   */
  readonly isolation?: "readCommitted" | "repeatableRead" | "serializable"
  /**
   * `write` unless it says otherwise. A `short` one must not wait for others' locks: PostgreSQL ends
   * it after `SHORT_LOCK_TIMEOUT`.
   */
  readonly work?: PgWork
  /**
   * How long a statement waits for a lock, `5s`, before the transaction fails as unavailable
   * storage, which its caller may retry. No limit by default. Inside an outer transaction, that
   * one's applies.
   */
  readonly lockTimeout?: string
}

/** Longer than any lock a claim or an admission meets when all is well, and than it should. */
const SHORT_LOCK_TIMEOUT = "5s"

type PgTransactionIsolation = "readCommitted" | "repeatableRead" | "serializable"

// The isolation level is folded into `BEGIN` rather than a separate `SET TRANSACTION`: one
// round-trip instead of two, and the level takes effect before any statement of the transaction.
const BEGIN_STATEMENTS: Readonly<Record<PgTransactionIsolation, string>> = {
  readCommitted: "BEGIN ISOLATION LEVEL READ COMMITTED",
  repeatableRead: "BEGIN ISOLATION LEVEL REPEATABLE READ",
  serializable: "BEGIN ISOLATION LEVEL SERIALIZABLE",
}

/** Every client handed to a transaction callback; a reserved connection can never start one. */
const pgTransactionClients = new WeakSet<PgStoreClient>()
const activePgTransactions = new WeakMap<PgStoreClient, PgTransactionIsolation>()

export async function runPgTransaction<T>(
  sql: PgStoreClient,
  run: (tx: SQLClient) => Promise<T>,
  options: RunPgTransactionOptions = {}
): Promise<T> {
  if (!canStartPgTransaction(sql)) {
    assertJoinable(sql, options.isolation)
    return run(sql)
  }

  const isolation = options.isolation ?? "readCommitted"
  const lockTimeout =
    options.lockTimeout ?? (options.work === "short" ? SHORT_LOCK_TIMEOUT : undefined)
  try {
    return await withReservedPgConnection(
      sql,
      (tx) => {
        pgTransactionClients.add(tx)
        return runPgTransactionOn(
          tx,
          async () => {
            activePgTransactions.set(tx, isolation)
            try {
              return await run(tx)
            } finally {
              activePgTransactions.delete(tx)
            }
          },
          isolation,
          lockTimeout
        )
      },
      options.work
    )
  } catch (error) {
    if (lockTimeout !== undefined && isLockTimeout(error)) throw lockHeld(lockTimeout, error)
    throw explainPgError(error)
  }
}

/**
 * Run a read. One that may last holds a connection of its own, so it takes its turn with the other
 * work that may (`PgAdmission`), and no short query is ever pipelined behind it. A short one goes to
 * the pool, and any read of a transaction to the transaction's connection.
 */
export async function runPgRead<T>(
  sql: PgStoreClient,
  work: PgWork,
  read: (client: SQLClient) => Promise<T>
): Promise<T> {
  if (work === "short" || !canStartPgTransaction(sql)) return read(sql)

  try {
    return await withReservedPgConnection(sql, read, work)
  } catch (error) {
    throw explainPgError(error)
  }
}

/**
 * How long to wait for a pool connection, the wait for a place included (`PgAdmission`).
 * postgres.js 3.4.9 can leave a `reserve()` pending for good when the server restarts under it, one
 * more each restart, and whatever waits on it then never ends: a worker never drains. Waiting this
 * long for a connection is an outage either way.
 */
const RESERVE_TIMEOUT_MS = 30_000

/**
 * Hold one pool connection for `run`, or reuse a caller-owned reserved connection.
 * Whatever `run` does, its place goes to the next work in line.
 */
export async function withReservedPgConnection<T>(
  sql: SQL | ReservedSQL,
  run: (connection: ReservedSQL) => Promise<T>,
  work: PgWork = "write"
): Promise<T> {
  if (!("reserve" in sql)) return run(sql)

  const deadline = Date.now() + RESERVE_TIMEOUT_MS
  const leave = await admitPgWork(sql, work, RESERVE_TIMEOUT_MS)
  try {
    return await runOnConnection(await reserveConnection(sql, deadline), run)
  } finally {
    leave()
  }
}

/**
 * Hand an owned connection back to the pool only while it is still usable.
 * A connection whose session is gone stays out of the pool, which replaces it on its own.
 */
async function runOnConnection<T>(
  connection: ReservedSQL,
  run: (connection: ReservedSQL) => Promise<T>
): Promise<T> {
  let usable = true
  try {
    return await run(connection)
  } catch (error) {
    usable = !isConnectionLost(error)
    throw error
  } finally {
    if (usable) {
      connection.release()
    }
  }
}

/**
 * A pool connection, or `CONNECT_TIMEOUT` past `deadline`, which reads as unavailable storage. One
 * handed out after that goes straight back to the pool.
 */
async function reserveConnection(sql: SQL, deadline: number): Promise<ReservedSQL> {
  const reserving = sql.reserve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `[SixbPg] No database connection came free within ${RESERVE_TIMEOUT_MS / 1000} s.`
      )
      reject(Object.assign(error, { code: "CONNECT_TIMEOUT" }))
    }, deadline - Date.now())
  })

  try {
    return await Promise.race([reserving, timedOut])
  } catch (error) {
    void reserving.then(
      (connection) => connection.release(),
      () => {}
    )
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Run `run` inside one transaction on a reserved connection.
 *
 * PostgreSQL answers COMMIT with a `ROLLBACK` tag, not an error, when a statement of the
 * transaction failed and the callback caught that error and carried on. That outcome is surfaced
 * as an error: returning normally would report writes that were discarded.
 */
export async function runPgTransactionOn<T>(
  connection: ReservedSQL,
  run: () => Promise<T>,
  isolation: PgTransactionIsolation = "readCommitted",
  lockTimeout?: string
): Promise<T> {
  // One message, so the limit costs no round trip.
  const limit = lockTimeout === undefined ? "" : `; SET LOCAL lock_timeout = '${lockTimeout}'`
  await connection.unsafe(BEGIN_STATEMENTS[isolation] + limit)

  const result = await undoOnFailure(run, () => connection.unsafe("ROLLBACK"))
  const commit = await connection.unsafe("COMMIT")
  if (commit.command !== "COMMIT") {
    throw new Error(
      "[SixbPg] PostgreSQL rolled the transaction back instead of committing it: a statement in it" +
        " failed and its error was caught without being rethrown. A failed statement aborts the" +
        " whole transaction, so let its error propagate out of the transaction callback."
    )
  }
  return result
}

/**
 * Run `run`; when it throws, first undo the session state it left on its connection (an open
 * transaction, a session lock), then rethrow. Nothing is undone when the connection itself was lost:
 * the server has already discarded that state.
 */
export async function undoOnFailure<T>(
  run: () => Promise<T>,
  undo: () => Promise<unknown>
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!isConnectionLost(error)) {
      await undo()
    }
    throw error
  }
}

/**
 * Waits for works whose statements were sent on one connection without waiting for each other's
 * answer: PostgreSQL runs them in the order they were sent, in fewer round trips. Every work ends
 * before this does, so none sends anything once the caller rolls back. The first to fail, in that
 * order, is the failure; the statements PostgreSQL then rejected for it are not.
 */
export async function pipelined<Works extends Readonly<Record<string, unknown>>>(
  works: Works
): Promise<{ -readonly [Name in keyof Works]: Awaited<Works[Name]> }> {
  const outcomes = await Promise.allSettled(Object.values(works))
  const failures = outcomes.filter((outcome) => outcome.status === "rejected")
  if (failures.length > 0) {
    const first = failures.find(({ reason }) => !isInFailedTransaction(reason)) ?? failures[0]!
    throw first.reason
  }

  const names = Object.keys(works)
  return Object.fromEntries(
    outcomes.map((outcome, index) => [
      names[index]!,
      (outcome as PromiseFulfilledResult<unknown>).value,
    ])
  ) as { -readonly [Name in keyof Works]: Awaited<Works[Name]> }
}

/**
 * A work that needs READ COMMITTED decides under a row lock and must read what the writer before
 * it committed: inside a stricter transaction of this provider, it would read an older snapshot,
 * and fail or miscount. It refuses instead, saying which. A transaction someone else opened on the
 * connection has no known level, and is joined as it is.
 */
function assertJoinable(sql: PgStoreClient, required: RunPgTransactionOptions["isolation"]): void {
  if (required !== "readCommitted") return

  const outer = activePgTransactions.get(sql)
  if (outer !== "repeatableRead" && outer !== "serializable") return

  throw new Error(
    `[SixbPg] This storage operation needs READ COMMITTED, and runs inside a ${outer === "serializable" ? "SERIALIZABLE" : "REPEATABLE READ"} transaction, whose snapshot hides what others committed since it began. Call it outside that transaction, or open the transaction without an isolation.`
  )
}

/**
 * Run a multi-statement read against one proven PostgreSQL snapshot.
 *
 * A provider-owned repeatable-read or serializable transaction may be reused. An external
 * transaction client is rejected because postgres.js does not expose its current isolation.
 */
export async function runPgRepeatableReadTransaction<T>(
  sql: PgStoreClient,
  run: (tx: SQLClient) => Promise<T>,
  work: PgWork = "scan"
): Promise<T> {
  if (canStartPgTransaction(sql)) {
    return runPgTransaction(sql, run, { isolation: "repeatableRead", work })
  }

  const isolation = activePgTransactions.get(sql)
  if (isolation === "repeatableRead" || isolation === "serializable") {
    return run(sql)
  }

  throw new Error(
    '[SixbPg] Scoped object reads cannot join an unverified PostgreSQL transaction. Use storage.transaction(..., { isolation: "serializable" }) when reading through tx.objects.'
  )
}

export function authLockKey(kind: string, ...parts: readonly string[]): string {
  return ["auth", kind, ...parts].join(":")
}

export type AdvisoryLockMode = "shared" | "exclusive"

/**
 * Every kind of ontology lock, and its rank in the order a statement takes them. Keys of one rank go
 * by name; a key that is not an ontology lock ranks 0. A new kind does not compile until it has a
 * rank here. The README's "Concurrent commits" lists them in this order.
 *
 * 0. a commit's identity, the source it replaces, a source's materialization, a unique property
 * 1. its types' objects and links
 * 2. their absent objects
 * 3. the unique values it expects free or gives an object
 *
 * Types come before absences. The last attempt of a commit holds its types exclusively, so it waits
 * for every commit of those types. Holding an absence lock meanwhile, it would deadlock with one of
 * them that comes to an absent object and asks for that lock, and the attempt PostgreSQL ends might
 * be the last.
 */
const ONTOLOGY_LOCK_RANKS = {
  "commit-id": 0,
  "commit-idempotency": 0,
  "commit-origin": 0,
  source: 0,
  "source-candidate": 0,
  "source-materialization": 0,
  "unique-property": 0,
  "type-objects": 1,
  "type-links": 1,
  "absent-objects": 2,
  "unique-values": 3,
} as const satisfies Record<string, number>

export type OntologyLockKind = keyof typeof ONTOLOGY_LOCK_RANKS

export function ontologyLockKey(kind: OntologyLockKind, ...parts: readonly string[]): string {
  return `ontology:${kind}:${JSON.stringify(parts)}`
}

function compareLockKeys(left: string, right: string): number {
  return lockRank(left) - lockRank(right) || (left < right ? -1 : left > right ? 1 : 0)
}

const RANK_OF_KIND: ReadonlyMap<string, number> = new Map(Object.entries(ONTOLOGY_LOCK_RANKS))

/** The rank of the kind `ontologyLockKey` wrote into `key`. */
function lockRank(key: string): number {
  const kind = /^ontology:([^:]+):/.exec(key)?.[1]
  return (kind === undefined ? undefined : RANK_OF_KIND.get(kind)) ?? 0
}

/**
 * Takes these keys' advisory locks until the transaction ends, in one order whoever asks
 * (`compareLockKeys`), so two transactions never wait for each other's. A branch's session holds
 * them apart from production's: its first half is XORed with a hash of the session's lock scope,
 * which only a branch's sessions set (`PG_LOCK_SCOPE_SETTING`). Production's keys are what they
 * always were, so processes of different versions still take the same ones.
 */
export async function lockAdvisoryKeys(sql: SQLClient, keys: readonly string[]): Promise<void> {
  await lockAdvisoryKeyModes(sql, new Map(keys.map((key) => [key, "exclusive"])))
}

/** `lockAdvisoryKeys` for keys some transactions may hold together. */
export async function lockAdvisoryKeyModes(
  sql: SQLClient,
  modes: ReadonlyMap<string, AdvisoryLockMode>
): Promise<void> {
  const keys = [...modes.keys()].sort(compareLockKeys)
  const locks = keys.map(advisoryLockParts)
  if (locks.length === 0) return

  await sql`
    SELECT CASE WHEN locks.shared
      THEN pg_advisory_xact_lock_shared(locks.first_key # scope.mask, locks.second_key)
      ELSE pg_advisory_xact_lock(locks.first_key # scope.mask, locks.second_key)
    END
    FROM unnest(
      ${locks.map(([first]) => first)}::integer[],
      ${locks.map(([, second]) => second)}::integer[],
      ${keys.map((key) => String(modes.get(key) === "shared"))}::text[]::boolean[]
    ) WITH ORDINALITY AS locks(first_key, second_key, shared, lock_order),
    (SELECT ${sql.unsafe(PG_LOCK_SCOPE_MASK)} AS mask) AS scope
    ORDER BY locks.lock_order
  `
}

/** `lockAdvisoryKeys` for one key, without waiting: false when another transaction holds it. */
export async function tryLockAdvisoryKey(sql: SQLClient, key: string): Promise<boolean> {
  const [first, second] = advisoryLockParts(key)
  const [row] = await sql<{ locked: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(${first}::integer # ${sql.unsafe(PG_LOCK_SCOPE_MASK)}, ${second}::integer) AS locked
  `

  return row?.locked === true
}

/** 0 on production's sessions; on a branch's, a hash of its lock scope. */
export const PG_LOCK_SCOPE_MASK = `coalesce(hashtext(nullif(current_setting('${PG_LOCK_SCOPE_SETTING}', true), '')), 0)`

/** The same for a 64-bit key: 0 on production's sessions. */
export const PG_LOCK_SCOPE_MASK_64 = `coalesce(hashtextextended(nullif(current_setting('${PG_LOCK_SCOPE_SETTING}', true), ''), 0), 0)`

function advisoryLockParts(key: string): readonly [number, number] {
  const hash = createHash("sha256").update(key).digest()
  return [hash.readInt32BE(0), hash.readInt32BE(4)]
}

/** Whether `sql` already runs within a transaction, provider-owned or external. */
export function isWithinPgTransaction(sql: PgStoreClient): boolean {
  return !canStartPgTransaction(sql)
}

export function canStartPgTransaction(sql: PgStoreClient): sql is SQL {
  return (
    !pgTransactionClients.has(sql) &&
    typeof (sql as { readonly reserve?: unknown }).reserve === "function"
  )
}
