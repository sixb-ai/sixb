import { afterEach, describe, expect, jest, test } from "bun:test"
import { isSixbError } from "@sixb/core/internal/errors"
import { limitLastingWork } from "../src/admission"
import type { SQL } from "../src/pg-client"
import type { PgStoreClient } from "../src/transactions"
import {
  ontologyLockKey,
  runPgRepeatableReadTransaction,
  runPgTransaction,
} from "../src/transactions"

interface FakePool {
  readonly sql: PgStoreClient
  /** Statements sent on the reserved connection, in order. */
  readonly statements: string[]
  readonly released: () => boolean
}

/**
 * A minimal stand-in for porsager's pool: `reserve()` hands out one connection that records the
 * statements `runPgTransaction` sends itself. This is the CI-runnable check of the emitted
 * transaction statements; the Docker-gated e2e runs them against PostgreSQL.
 */
function fakePool(
  options: { readonly commitTag?: string; readonly connectError?: Error } = {}
): FakePool {
  const statements: string[] = []
  let released = false
  const connection = {
    unsafe: async (statement: string) => {
      statements.push(statement)
      const command = statement === "COMMIT" ? (options.commitTag ?? "COMMIT") : statement
      return Object.assign([], { command })
    },
    release: () => {
      released = true
    },
    // porsager's reserved connection exposes the pool's own `reserve`, so it must not be mistaken
    // for a pool that can start a transaction.
    reserve: async () => connection,
  }
  const sql = {
    reserve: async () => {
      if (options.connectError) throw options.connectError
      return connection
    },
  }
  return { sql: sql as unknown as PgStoreClient, statements, released: () => released }
}

function pgError(code: string, fields: Record<string, string> = {}): Error {
  return Object.assign(new Error(`sqlstate ${code}`), { code, ...fields })
}

/** Lets the promises that settled run what waits on them, without real time. */
async function flush(): Promise<void> {
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve()
}

afterEach(() => {
  jest.useRealTimers()
})

describe("runPgTransaction", () => {
  test.each([
    // Never the server's default: a transaction always names its level.
    [undefined, "BEGIN ISOLATION LEVEL READ COMMITTED"],
    ["readCommitted", "BEGIN ISOLATION LEVEL READ COMMITTED"],
    ["serializable", "BEGIN ISOLATION LEVEL SERIALIZABLE"],
  ] as const)("folds isolation %p into %p, commits, and releases", async (isolation, begin) => {
    const pool = fakePool()

    const result = await runPgTransaction(pool.sql, async () => "ok", { isolation })

    expect(result).toBe("ok")
    expect(pool.statements).toEqual([begin, "COMMIT"])
    expect(pool.released()).toBe(true)
  })

  test("rolls back and releases the connection when the callback throws", async () => {
    const pool = fakePool()
    const failure = pgError("23505")

    await expect(
      runPgTransaction(pool.sql, async () => {
        throw failure
      })
    ).rejects.toBe(failure)

    expect(pool.statements).toEqual(["BEGIN ISOLATION LEVEL READ COMMITTED", "ROLLBACK"])
    expect(pool.released()).toBe(true)
  })

  test.each([
    ["porsager CONNECTION_CLOSED", pgError("CONNECTION_CLOSED")],
    ["socket ECONNRESET", pgError("ECONNRESET")],
    ["FATAL server error (pg_terminate_backend)", pgError("57P01", { severity: "FATAL" })],
  ])("sends nothing more and keeps a lost connection out of the pool: %s", async (_, lost) => {
    const pool = fakePool()

    const error = await runPgTransaction(pool.sql, async () => {
      throw lost
    }).catch((caught: unknown) => caught)

    expectStorageUnavailable(error, lost)
    expect(pool.statements).toEqual(["BEGIN ISOLATION LEVEL READ COMMITTED"])
    expect(pool.released()).toBe(false)
  })

  test.each([
    ["refused", pgError("ECONNREFUSED")],
    ["timed out", pgError("CONNECT_TIMEOUT")],
    ["unresolved", pgError("ENOTFOUND")],
  ])(
    "reports a connection that could not be opened as unavailable storage: %s",
    async (_, cause) => {
      const pool = fakePool({ connectError: cause })

      const error = await runPgTransaction(pool.sql, async () => "ok").catch(
        (caught: unknown) => caught
      )

      expectStorageUnavailable(error, cause)
      expect(pool.statements).toEqual([])
    }
  )

  // Reproduce: await `sql.reserve()` directly in `withReservedPgConnection`; the transaction stays
  // pending past the timeout.
  test("gives up on a connection that never comes, and returns it if it comes later", async () => {
    jest.useFakeTimers()
    const late = Promise.withResolvers<unknown>()
    let released = false
    const sql = {
      reserve: () => late.promise,
    } as unknown as PgStoreClient

    let settled: unknown
    void runPgTransaction(sql, async () => "ok").catch((caught: unknown) => {
      settled = caught
    })
    await flush()
    jest.advanceTimersByTime(30_000)
    await flush()

    expect(isSixbError(settled) && settled.code === "storage.unavailable").toBe(true)
    expect(((settled as Error).cause as { code?: string }).code).toBe("CONNECT_TIMEOUT")
    late.resolve({
      release: () => {
        released = true
      },
    })
    await flush()
    expect(released).toBe(true)
  })

  // Reproduce: drop the `finally` of `withReservedPgConnection`; the transaction after each failure
  // never starts.
  test.each([
    ["whose callback failed", fakePool(), pgError("23505")],
    ["whose connection was lost", fakePool(), pgError("CONNECTION_CLOSED")],
    ["that got no connection", fakePool({ connectError: pgError("ECONNREFUSED") }), undefined],
  ])("gives back the place of a transaction %s", async (_, pool, failure) => {
    limitLastingWork(pool.sql as SQL, { connections: 2 })
    const fail = async () => {
      throw failure
    }

    const outcomes = await Promise.allSettled([
      runPgTransaction(pool.sql, fail),
      runPgTransaction(pool.sql, fail),
    ])

    expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"])
  })

  test("fails when PostgreSQL answers COMMIT with a rollback", async () => {
    const pool = fakePool({ commitTag: "ROLLBACK" })

    await expect(runPgTransaction(pool.sql, async () => "ok")).rejects.toThrow(
      "rolled the transaction back instead of committing it"
    )
    expect(pool.released()).toBe(true)
  })

  test("names the full lock table behind SQLSTATE 53200", async () => {
    const exhausted = pgError("53200", {
      message: "out of shared memory",
      hint: 'You might need to increase "max_pred_locks_per_transaction".',
    })

    const error = await runPgTransaction(fakePool().sql, async () => {
      throw exhausted
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain("[SixbPg]")
    expect((error as Error).message).toContain("predicate lock table is full")
    expect((error as Error).message).toContain(
      "max_pred_locks_per_transaction × (max_connections + max_prepared_transactions)"
    )
    expect((error as Error).cause).toBe(exhausted)
  })

  test("leaves a 53200 that is not about a lock table unchanged", async () => {
    const outOfMemory = pgError("53200", { message: "out of memory" })

    await expect(
      runPgTransaction(fakePool().sql, async () => {
        throw outOfMemory
      })
    ).rejects.toBe(outOfMemory)
  })

  test("says a 25P02 replaced the transaction's first error", async () => {
    const aborted = pgError("25P02", {
      message: "current transaction is aborted, commands ignored until end of transaction block",
    })

    const error = await runPgTransaction(fakePool().sql, async () => {
      throw aborted
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain("[SixbPg]")
    expect((error as Error).message).toContain("the earlier error was lost")
    expect((error as Error).cause).toBe(aborted)
  })

  test("runs a nested call inside the open transaction", async () => {
    const pool = fakePool()

    await runPgTransaction(pool.sql, async (tx) => {
      await runPgTransaction(tx, async () => "nested", { isolation: "serializable" })
    })

    expect(pool.statements).toEqual(["BEGIN ISOLATION LEVEL READ COMMITTED", "COMMIT"])
  })
})

describe("runPgRepeatableReadTransaction", () => {
  test("opens selected reads at repeatable-read isolation", async () => {
    const pool = fakePool()

    const result = await runPgRepeatableReadTransaction(pool.sql, async () => "ok")

    expect(result).toBe("ok")
    expect(pool.statements).toEqual(["BEGIN ISOLATION LEVEL REPEATABLE READ", "COMMIT"])
  })

  test("reuses only provider-owned repeatable-read or serializable transactions", async () => {
    for (const isolation of ["repeatableRead", "serializable"] as const) {
      const pool = fakePool()
      await runPgTransaction(
        pool.sql,
        async (tx) => {
          expect(await runPgRepeatableReadTransaction(tx, async () => isolation)).toBe(isolation)
        },
        { isolation }
      )
      expect(pool.statements).toHaveLength(2)
    }
  })

  test("rejects unverified, read-committed, and escaped transaction clients", async () => {
    await expect(
      runPgRepeatableReadTransaction({} as PgStoreClient, async () => "unverified")
    ).rejects.toThrow('{ isolation: "serializable" }')

    await runPgTransaction(fakePool().sql, async (tx) => {
      await expect(runPgRepeatableReadTransaction(tx, async () => "unsafe")).rejects.toThrow(
        "cannot join an unverified PostgreSQL transaction"
      )
    })

    let escapedClient: PgStoreClient | undefined
    await runPgTransaction(
      fakePool().sql,
      async (tx) => {
        escapedClient = tx
      },
      { isolation: "serializable" }
    )
    if (!escapedClient) throw new Error("expected a transaction client")
    await expect(
      runPgRepeatableReadTransaction(escapedClient, async () => "escaped")
    ).rejects.toThrow("cannot join an unverified PostgreSQL transaction")
  })
})

function expectStorageUnavailable(error: unknown, cause: Error): void {
  expect(isSixbError(error) && error.code === "storage.unavailable" && error.retryable).toBe(true)
  expect((error as Error).message).toStartWith("[SixbPg] PostgreSQL is unavailable")
  expect((error as Error).cause).toBe(cause)
}

describe("ontologyLockKey", () => {
  // Its rank decides where the lock falls in a statement, and an unranked kind would go before the
  // types. Reproduce: type `kind` as `string`; the directive below is then unused and the
  // typecheck fails.
  test("names only a kind that has a rank", () => {
    // @ts-expect-error `absent-links` has no rank in `ONTOLOGY_LOCK_RANKS`.
    const unranked = ontologyLockKey("absent-links", "project")

    expect(unranked).toBe('ontology:absent-links:["project"]')
    expect(ontologyLockKey("absent-objects", "project", "Device", "3")).toBe(
      'ontology:absent-objects:["project","Device","3"]'
    )
  })
})
