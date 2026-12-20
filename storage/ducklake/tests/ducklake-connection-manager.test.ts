import { describe, expect, spyOn, test } from "bun:test"
import type { DuckDBValue } from "@duckdb/node-api"
import type { DuckLakeStorageOptions } from "../src"
import type {
  DuckDbAppender,
  DuckDbExclusiveRuntime,
  DuckDbRuntime,
} from "../src/internal/duckdb-runtime"
import { DuckLakeConnectionManager } from "../src/internal/ducklake-connection-manager"

describe("DuckLakeConnectionManager", () => {
  test("closes the engine even when a reader reports a cleanup failure", async () => {
    // Red check: remove closeRuntime's finally block; runtime.closed then remains false.
    const runtime = new RecordingRuntime()
    runtime.stopReaders = async () => {
      throw new Error("reader cleanup failed")
    }
    const connections = new TestConnectionManager(() => runtime)
    await connections.runtime()
    await expect(connections.close()).rejects.toThrow("reader cleanup failed")
    expect(runtime.closed).toBe(true)
  })

  test("starts the shared runtime unattached and attaches only once", async () => {
    const runtime = new RecordingRuntime()
    const connections = new TestConnectionManager(() => runtime)

    try {
      expect(await connections.runtime()).toBe(runtime)
      expect(runtime.attachCount()).toBe(0)

      expect(await connections.attachedRuntime()).toBe(runtime)
      expect(await connections.attachedRuntime()).toBe(runtime)
      expect(runtime.attachCount()).toBe(1)
    } finally {
      await connections.close()
    }

    expect(runtime.detachCount()).toBe(1)
    expect(runtime.closed).toBe(true)
  })

  test("does not detach an unattached runtime on close", async () => {
    const runtime = new RecordingRuntime()
    const connections = new TestConnectionManager(() => runtime)

    await connections.runtime()
    await connections.close()

    expect(runtime.attachCount()).toBe(0)
    expect(runtime.detachCount()).toBe(0)
    expect(runtime.closed).toBe(true)
  })

  test("keeps a runtime whose catalog could not attach, and attaches it on the next request", async () => {
    // Red check: close the runtime in ensureAttached's catch, as it did before; the first runtime
    // is then closed, and with it the rows open writes staged on it.
    const runtime = new RecordingRuntime()
    const connections = new TestConnectionManager(() => runtime)

    try {
      await connections.runtime()
      runtime.catalogReachable = false
      const error = await connections.attachedRuntime().catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(Error)
      expect(runtime.closed).toBe(false)
      expect(runtime.statements).toContain(`DETACH DATABASE IF EXISTS "sixb_lake"`)

      runtime.catalogReachable = true
      expect(await connections.attachedRuntime()).toBe(runtime)
      expect(runtime.attachCount()).toBe(2)
    } finally {
      await connections.close()
    }
  })

  test("starts a fresh runtime when one whose catalog could not attach cannot detach either", async () => {
    // Red check: drop the catch of keepRuntimeAfterFailedAttach; the second request gets the
    // runtime that could not clean up.
    const first = new RecordingRuntime()
    const second = new RecordingRuntime()
    const runtimes = [first, second]
    const connections = new TestConnectionManager(() => {
      const runtime = runtimes.shift()
      if (!runtime) {
        throw new Error("test did not expect another runtime")
      }
      return runtime
    })

    try {
      await connections.runtime()
      first.catalogReachable = false
      first.failOnDetach = true
      const error = await connections.attachedRuntime().catch((caught: unknown) => caught)
      // The attach's error, not the cleanup's.
      expect(error instanceof Error && error.message).toBe("attach failed")
      expect(first.closed).toBe(true)

      expect(await connections.attachedRuntime()).toBe(second)
      expect(second.attachCount()).toBe(1)
    } finally {
      await connections.close()
    }
  })

  test("keeps a runtime whose catalog could not attach again after a reset", async () => {
    // Red check: close the runtime in resetRuntimeUnlocked's catch, as it did before; a Quack
    // catalog whose server is still down when it reconnects then loses the rows writes staged.
    const runtime = new RecordingRuntime()
    const connections = new TestConnectionManager(() => runtime)

    try {
      await connections.attachedRuntime()
      runtime.catalogReachable = false
      const error = await connections.resetRuntime().catch((caught: unknown) => caught)
      expect(error instanceof Error && error.message).toBe("attach failed")
      expect(runtime.closed).toBe(false)

      runtime.catalogReachable = true
      expect(await connections.attachedRuntime()).toBe(runtime)
      expect(runtime.attachCount()).toBe(3)
    } finally {
      await connections.close()
    }
  })

  test("does not run readers between DuckLake DETACH and ATTACH during reset", async () => {
    const runtime = new PausedRefreshRuntime()
    const connections = new TestConnectionManager(() => runtime)

    try {
      const sharedRuntime = await connections.attachedRuntime()
      const refresh = connections.resetRuntime()

      await withTimeout(runtime.detached(), "refresh did not reach DETACH")
      const read = sharedRuntime.query("SELECT 1 AS value")
      const readResult = read.then(
        (rows) => ({ kind: "resolved" as const, rows }),
        (error: unknown) => ({
          error: error instanceof Error ? error.message : String(error),
          kind: "rejected" as const,
        })
      )

      expect(await resolvesWithin(readResult, 25)).toBe(false)
      runtime.resumeDetach()

      await withTimeout(refresh, "refresh did not finish")
      expect(await readResult).toEqual({
        kind: "resolved",
        rows: [{ value: 1 }],
      })
    } finally {
      runtime.resumeDetach()
      await connections.close()
    }
  })

  describe("leases on the attachment", () => {
    test("on a PostgreSQL catalog, run at once; a reset waits for them, and holds back later ones", async () => {
      // Red check: make every lease exclusive (sharesAttachment false); the second lease then waits
      // for the first, and times out. Make resetRuntime take a shared lease; it detaches under the
      // leases still running.
      const runtime = new RecordingRuntime()
      const connections = new TestConnectionManager(() => runtime, serverOptions(false))
      const events = runtime.statements

      try {
        const first = await connections.acquireAttachedRuntime()
        const second = await withTimeout(
          connections.acquireAttachedRuntime(),
          "a second lease waited for the first"
        )

        const reset = connections.resetRuntime()
        const later = connections.acquireAttachedRuntime().then((lease) => {
          events.push("later lease")
          return lease
        })
        await new Promise<void>((resolve) => setImmediate(resolve))

        events.push("first released")
        await first.release()
        await new Promise<void>((resolve) => setImmediate(resolve))
        events.push("second released")
        await second.release()

        await reset
        await (await later).release()
        expect(events.filter((event) => !/^(SET|FROM) /.test(event))).toEqual([
          expect.stringMatching(/^ATTACH /),
          "first released",
          "second released",
          expect.stringMatching(/^DETACH /),
          expect.stringMatching(/^ATTACH /),
          "later lease",
        ])
      } finally {
        await connections.close()
      }
    })

    test("an exclusive lease runs alone, after the shared ones before it", async () => {
      // Red check: grant an exclusive lease while shared ones hold the attachment (drop
      // `this.shared > 0` from AttachmentLock); it is then granted before they end.
      const runtime = new RecordingRuntime()
      const connections = new TestConnectionManager(() => runtime, serverOptions(false))
      const events: string[] = []

      try {
        const shared = await connections.acquireAttachedRuntime()
        const exclusive = connections.acquireAttachedRuntime({ exclusive: true }).then((lease) => {
          events.push("exclusive lease")
          return lease
        })
        const after = connections.acquireAttachedRuntime().then((lease) => {
          events.push("shared lease after it")
          return lease
        })
        await new Promise<void>((resolve) => setImmediate(resolve))

        events.push("shared released")
        await shared.release()
        const held = await exclusive
        await new Promise<void>((resolve) => setImmediate(resolve))
        events.push("exclusive released")
        await held.release()
        await (await after).release()

        expect(events).toEqual([
          "shared released",
          "exclusive lease",
          "exclusive released",
          "shared lease after it",
        ])
      } finally {
        await connections.close()
      }
    })

    test("on a local catalog, run one at a time", async () => {
      // Red check: let a local catalog share its attachment (sharesAttachment true); the second
      // lease is then granted while the first holds it.
      const runtime = new RecordingRuntime()
      const connections = new TestConnectionManager(() => runtime)
      const events: string[] = []

      try {
        const first = await connections.acquireAttachedRuntime()
        const second = connections.acquireAttachedRuntime().then((lease) => {
          events.push("second lease")
          return lease
        })
        await new Promise<void>((resolve) => setImmediate(resolve))

        events.push("first released")
        await first.release()
        await (await second).release()
        expect(events).toEqual(["first released", "second lease"])
      } finally {
        await connections.close()
      }
    })
  })

  describe("catalog copies DuckLake caches", () => {
    test("detaches a server catalog once they outgrow the budget, and the next lease attaches it", async () => {
      // Red check: drop the detach from freeOutgrownCatalogCache; no DETACH is recorded.
      const runtime = new RecordingRuntime()
      const connections = new TestConnectionManager(() => runtime, serverOptions(100))

      try {
        // The first lease that reads the catalog sets what growth is measured from.
        await leaseEndingWith(connections, runtime, 40)
        await leaseEndingWith(connections, runtime, 140)
        expect(runtime.detachCount()).toBe(0)

        await leaseEndingWith(connections, runtime, 141)
        expect(runtime.detachCount()).toBe(1)
        expect(runtime.attachCount()).toBe(1)

        // Attached anew, it measures from its own first read: 140 is no growth past the budget.
        await leaseEndingWith(connections, runtime, 40)
        expect(runtime.attachCount()).toBe(2)
        await leaseEndingWith(connections, runtime, 140)
        expect(runtime.detachCount()).toBe(1)
      } finally {
        await connections.close()
      }
    })

    test("a catalog whose one copy is past the budget stays attached until another is read", async () => {
      // Red check: measure from the first lease, whatever it read; the copy the second lease
      // loads then counts, and the catalog attaches anew as soon as it is read.
      const runtime = new RecordingRuntime()
      const connections = new TestConnectionManager(() => runtime, serverOptions(100))

      try {
        // A lease that reads the catalog's own tables loads no copy.
        await leaseEndingWith(connections, runtime, 0)
        await leaseEndingWith(connections, runtime, 5_000)
        await leaseEndingWith(connections, runtime, 5_100)
        expect(runtime.detachCount()).toBe(0)

        await leaseEndingWith(connections, runtime, 5_101)
        expect(runtime.detachCount()).toBe(1)
      } finally {
        await connections.close()
      }
    })

    test("waits for a connection that still reads the catalog", async () => {
      // Red check: drop the pinnedReaders guards of detachCatalogAfterLease and
      // resetRuntimeUnlocked; the DETACH is recorded while the dedicated connection is open.
      const runtime = new RecordingRuntime()
      const connections = new TestConnectionManager(() => runtime, serverOptions(100))

      try {
        await leaseEndingWith(connections, runtime, 40)

        await connections.withDedicatedConnection(async () => {
          await leaseEndingWith(connections, runtime, 900)
          expect(runtime.detachCount()).toBe(0)
        })

        expect(runtime.detachCount()).toBe(1)
      } finally {
        await connections.close()
      }
    })

    test("false keeps them, whatever they grow to", async () => {
      const runtime = new RecordingRuntime()
      const connections = new TestConnectionManager(() => runtime, serverOptions(false))

      try {
        await leaseEndingWith(connections, runtime, 40)
        await leaseEndingWith(connections, runtime, 900_000)
        expect(runtime.detachCount()).toBe(0)
        expect(runtime.cacheReads).toBe(0)
      } finally {
        await connections.close()
      }
    })

    test("a cache that cannot be read fails no lease, and is reported once, without the password", async () => {
      // Red check: drop the try of freeOutgrownCatalogCache; the first release rejects. Log the
      // error's message as it is; the password appears in the warning.
      const runtime = new RecordingRuntime({
        cacheReadError: `could not connect to "host=localhost password='s3cr\\'et'"`,
      })
      const options = serverOptions(100)
      const connections = new TestConnectionManager(() => runtime, {
        ...options,
        catalog: { type: "postgres", host: "localhost", database: "lake", password: "s3cr'et" },
      })
      const warn = spyOn(console, "warn").mockImplementation(() => {})

      try {
        await leaseEndingWith(connections, runtime, 40)
        await leaseEndingWith(connections, runtime, 900)

        expect(runtime.detachCount()).toBe(0)
        const messages = warn.mock.calls.map(([message]) => String(message))
        expect(messages).toEqual([
          expect.stringContaining("Could not free the catalog copies DuckLake cached"),
        ])
        expect(messages[0]).toContain(`password='***'`)
        expect(messages[0]).not.toContain("s3cr")
      } finally {
        warn.mockRestore()
        await connections.close()
      }
    })

    test("an unreachable catalog fails only the lease that needs it, and keeps the runtime", async () => {
      // Red check: attach anew in freeOutgrownCatalogCache, as resetRuntimeUnlocked does; the
      // release that crosses the budget then closes the runtime, and the rows staged on it.
      const runtime = new RecordingRuntime()
      const connections = new TestConnectionManager(() => runtime, serverOptions(100))

      try {
        await leaseEndingWith(connections, runtime, 40)
        runtime.catalogReachable = false
        await leaseEndingWith(connections, runtime, 141)
        expect(runtime.detachCount()).toBe(1)
        expect(runtime.closed).toBe(false)

        const error = await connections.acquireAttachedRuntime().catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(Error)
        expect(runtime.closed).toBe(false)

        runtime.catalogReachable = true
        const lease = await connections.acquireAttachedRuntime()
        expect(lease.runtime).toBe(runtime)
        await lease.release()
      } finally {
        await connections.close()
      }
    })

    test("rejects a budget that is not a size", () => {
      for (const maxCatalogCacheBytes of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => new DuckLakeConnectionManager(serverOptions(maxCatalogCacheBytes))).toThrow(
          "duckdb.maxCatalogCacheBytes must be a non-negative number or false"
        )
      }
    })
  })
})

/** One lease on the catalog, at whose end DuckDB's object cache holds `cachedBytes`. */
async function leaseEndingWith(
  connections: DuckLakeConnectionManager,
  runtime: RecordingRuntime,
  cachedBytes: number
): Promise<void> {
  const lease = await connections.acquireAttachedRuntime()
  runtime.cachedBytes = cachedBytes
  await lease.release()
}

function serverOptions(maxCatalogCacheBytes: number | false): DuckLakeStorageOptions {
  return {
    catalog: { type: "postgres", host: "localhost", database: "lake" },
    duckdb: { maxCatalogCacheBytes },
  }
}

const localOptions: DuckLakeStorageOptions = {
  catalog: {
    type: "duckdb",
    path: ":memory:",
  },
}

async function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timeout: Timer | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), 1_000)
      }),
    ])
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout)
    }
  }
}

async function resolvesWithin(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
  let timeout: Timer | undefined
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true
      ),
      new Promise<boolean>((resolve) => {
        timeout = setTimeout(() => resolve(false), milliseconds)
      }),
    ])
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout)
    }
  }
}

class TestConnectionManager extends DuckLakeConnectionManager {
  constructor(
    private readonly createTestRuntime: () => DuckDbRuntime,
    options: DuckLakeStorageOptions = localOptions
  ) {
    super(options)
  }

  override async createRuntime(): Promise<DuckDbRuntime> {
    return this.createTestRuntime()
  }
}

class RecordingRuntime implements DuckDbRuntime {
  openReader(): Promise<never> {
    throw new Error("Not used in this test")
  }
  stopReaders(): Promise<void> {
    return Promise.resolve()
  }
  releaseMemory(): Promise<void> {
    return Promise.resolve()
  }

  objectCacheBytes(): Promise<number> {
    this.cacheReads++
    if (this.options.cacheReadError !== undefined) {
      return Promise.reject(new Error(this.options.cacheReadError))
    }

    return Promise.resolve(this.cachedBytes)
  }

  readonly statements: string[] = []
  closed = false
  /** What DuckDB's object cache holds. */
  cachedBytes = 0
  cacheReads = 0
  /** ATTACH fails while this is false. */
  catalogReachable = true
  failOnDetach = false

  constructor(
    private readonly options: {
      /** Reading the object cache fails with this message. */
      readonly cacheReadError?: string
    } = {}
  ) {}

  attachCount(): number {
    return this.statements.filter((sql) => sql.startsWith("ATTACH ")).length
  }

  detachCount(): number {
    return this.statements.filter((sql) => sql.startsWith("DETACH ")).length
  }

  run(sql: string, values?: readonly DuckDBValue[]): Promise<void> {
    void values
    this.assertOpen()
    this.statements.push(sql)
    if (sql.startsWith("DETACH ")) {
      if (this.failOnDetach) {
        throw new Error("detach failed")
      }
      // DuckLake frees the copies of a catalog that detaches.
      this.cachedBytes = 0
    }

    if (sql.startsWith("ATTACH ") && !this.catalogReachable) {
      throw new Error("attach failed")
    }
    return Promise.resolve()
  }

  async runStatements(statements: readonly string[]): Promise<void> {
    for (const sql of statements) {
      await this.run(sql)
    }
  }

  query(sql: string, values?: readonly DuckDBValue[]): Promise<readonly Record<string, unknown>[]> {
    void sql
    void values
    this.assertOpen()
    return Promise.resolve([{ value: 1 }])
  }

  withAppender<T>(
    tableName: string,
    useAppender: (appender: DuckDbAppender) => T | Promise<T>
  ): Promise<T> {
    void tableName
    void useAppender
    throw new Error("withAppender is not needed in this test")
  }

  async withExclusive<T>(useRuntime: (runtime: DuckDbExclusiveRuntime) => Promise<T>): Promise<T> {
    return useRuntime(new RecordingExclusiveRuntime(this))
  }

  async setup(): Promise<void> {}

  openSession(): Promise<never> {
    throw new Error("Not used in this test")
  }

  withConnection<T>(useRuntime: (runtime: DuckDbExclusiveRuntime) => Promise<T>): Promise<T> {
    return this.withExclusive(useRuntime)
  }

  close(): Promise<void> {
    this.closed = true
    return Promise.resolve()
  }

  assertOpen(): void {
    if (this.closed) {
      throw new Error("runtime is closed")
    }
  }
}

class RecordingExclusiveRuntime implements DuckDbExclusiveRuntime {
  constructor(private readonly runtime: RecordingRuntime) {}

  discard(): void {}

  run(sql: string, values?: readonly DuckDBValue[]): Promise<void> {
    return this.runtime.run(sql, values)
  }

  runStatements(statements: readonly string[]): Promise<void> {
    return this.runtime.runStatements(statements)
  }

  query(sql: string, values?: readonly DuckDBValue[]): Promise<readonly Record<string, unknown>[]> {
    return this.runtime.query(sql, values)
  }

  withAppender<T>(
    tableName: string,
    useAppender: (appender: DuckDbAppender) => T | Promise<T>
  ): Promise<T> {
    return this.runtime.withAppender(tableName, useAppender)
  }
}

class PausedRefreshRuntime implements DuckDbRuntime {
  openReader(): Promise<never> {
    throw new Error("Not used in this test")
  }
  stopReaders(): Promise<void> {
    return Promise.resolve()
  }
  releaseMemory(): Promise<void> {
    return Promise.resolve()
  }

  objectCacheBytes(): Promise<number> {
    return Promise.resolve(0)
  }

  private readonly detachedDeferred = createDeferred<void>()
  private readonly resumeDetachDeferred = createDeferred<void>()
  private operations: Promise<void> = Promise.resolve()
  private closed = false
  private aliasAttached = false
  private detachResumed = false

  detached(): Promise<void> {
    return this.detachedDeferred.promise
  }

  resumeDetach(): void {
    if (this.detachResumed) {
      return
    }

    this.detachResumed = true
    this.resumeDetachDeferred.resolve()
  }

  run(sql: string, values?: readonly DuckDBValue[]): Promise<void> {
    void values
    return this.enqueue(() => this.runStatement(sql))
  }

  runStatements(statements: readonly string[]): Promise<void> {
    return this.enqueue(async () => {
      for (const sql of statements) {
        await this.runStatement(sql)
      }
    })
  }

  async runStatement(sql: string): Promise<void> {
    if (sql.startsWith("DETACH ")) {
      this.aliasAttached = false
      this.detachedDeferred.resolve()
      await this.resumeDetachDeferred.promise
      return
    }

    if (sql.startsWith("ATTACH ")) {
      this.aliasAttached = true
    }
  }

  query(sql: string, values?: readonly DuckDBValue[]): Promise<readonly Record<string, unknown>[]> {
    void sql
    void values
    return this.enqueue(async () => {
      this.assertAliasAttached()
      return [{ value: 1 }]
    })
  }

  withAppender<T>(
    tableName: string,
    useAppender: (appender: DuckDbAppender) => T | Promise<T>
  ): Promise<T> {
    void tableName
    void useAppender
    throw new Error("withAppender is not needed in this test")
  }

  withExclusive<T>(useRuntime: (runtime: DuckDbExclusiveRuntime) => Promise<T>): Promise<T> {
    return this.enqueue(() => useRuntime(new PausedRefreshExclusiveRuntime(this)))
  }

  async setup(): Promise<void> {}

  openSession(): Promise<never> {
    throw new Error("Not used in this test")
  }

  withConnection<T>(useRuntime: (runtime: DuckDbExclusiveRuntime) => Promise<T>): Promise<T> {
    return this.withExclusive(useRuntime)
  }

  async close(): Promise<void> {
    if (this.closed) {
      return
    }

    this.resumeDetach()
    await this.operations.catch(() => {})
    this.closed = true
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.closed) {
      throw new Error("runtime is closed")
    }

    const result = this.operations.then(async () => {
      if (this.closed) {
        throw new Error("runtime is closed")
      }

      return operation()
    })
    this.operations = result.then(
      () => {},
      () => {}
    )
    return result
  }

  assertAliasAttached(): void {
    if (!this.aliasAttached) {
      throw new Error("DuckLake alias is detached")
    }
  }
}

class PausedRefreshExclusiveRuntime implements DuckDbExclusiveRuntime {
  constructor(private readonly runtime: PausedRefreshRuntime) {}

  discard(): void {}

  run(sql: string, values?: readonly DuckDBValue[]): Promise<void> {
    void values
    return this.runtime.runStatement(sql)
  }

  async runStatements(statements: readonly string[]): Promise<void> {
    for (const sql of statements) {
      await this.runtime.runStatement(sql)
    }
  }

  query(sql: string, values?: readonly DuckDBValue[]): Promise<readonly Record<string, unknown>[]> {
    void sql
    void values
    this.runtime.assertAliasAttached()
    return Promise.resolve([{ value: 1 }])
  }

  withAppender<T>(
    tableName: string,
    useAppender: (appender: DuckDbAppender) => T | Promise<T>
  ): Promise<T> {
    void tableName
    void useAppender
    throw new Error("withAppender is not needed in this test")
  }
}

function createDeferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T | PromiseLike<T>) => void
} {
  let resolve: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })

  return {
    promise,
    resolve: resolve!,
  }
}
