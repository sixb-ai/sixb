import { describe, expect, test } from "bun:test"
import { createDuckDbRuntime, type DuckDbRuntime } from "../src/internal/duckdb-runtime"

describe("DuckDB runtime connections", () => {
  test("runs operations at once, each on a connection of its own, up to its limit", async () => {
    // Red check: make OperationSlots.acquire grant at once; all four enter and `most` is 4. Make
    // it grant one at a time; the first never sees a second, and the gate times out.
    const runtime = await createDuckDbRuntime({ config: { temp_directory: "" } }, 2)
    const bothInside = createDeferred<void>()
    let inside = 0
    let most = 0

    try {
      const operations = Array.from({ length: 4 }, () =>
        runtime.withExclusive(async (connection) => {
          inside++
          most = Math.max(most, inside)
          if (inside === 2) bothInside.resolve()

          await withTimeout(bothInside.promise, "a second operation never ran beside the first")
          await connection.query("SELECT 1")
          inside--
        })
      )

      await Promise.all(operations)
      expect(most).toBe(2)
    } finally {
      await runtime.close()
    }
  })

  test("a session keeps its temp tables to itself, and runs its calls in order", async () => {
    // Red check: run session calls on pooled connections (drop the session argument in
    // NodeDuckDbSession.run); the temp table lands on a connection other operations then get.
    const runtime = await createDuckDbRuntime({ config: { temp_directory: "" } }, 2)

    try {
      const session = await runtime.openSession()
      const calls = [
        session.run("CREATE TEMP TABLE staged (id INTEGER)"),
        session.run("INSERT INTO staged VALUES (1)"),
        session.run("INSERT INTO staged VALUES (2)"),
      ]
      await Promise.all(calls)

      expect(await session.query("SELECT list(id ORDER BY rowid) AS ids FROM staged")).toEqual([
        { ids: [1, 2] },
      ])
      expect(
        await runtime.query(
          "SELECT count(*) AS tables FROM duckdb_tables() WHERE table_name = 'staged'"
        )
      ).toEqual([{ tables: 0n }])

      await session.close()
      await expect(session.query("SELECT 1")).rejects.toThrow("closed")
    } finally {
      await runtime.close()
    }
  })

  test("never hands out again a connection the caller discarded", async () => {
    // Red check: give discarded connections back to the pool in onPooledConnection; the second
    // operation then reads the setting the first one left.
    const runtime = await createDuckDbRuntime({ config: { temp_directory: "" } }, 1)
    const order = () => runtime.query("SELECT current_setting('default_null_order') AS order")

    try {
      // A connection given back keeps its session state for the next operation.
      await runtime.withExclusive((connection) =>
        connection.run("SET SESSION default_null_order = 'nulls_first'")
      )
      expect(await order()).toEqual([{ order: "NULLS_FIRST" }])

      await runtime.withExclusive(async (connection) => {
        await connection.run("SET SESSION default_null_order = 'nulls_first_on_asc_last_on_desc'")
        connection.discard()
      })

      // A new connection, with DuckDB's default.
      expect(await order()).toEqual([{ order: "NULLS_LAST" }])
    } finally {
      await runtime.close()
    }
  })

  test("a signal ends the statement that runs, and the connection goes on", async () => {
    // Red check: in NodeDuckDbExclusiveRuntime.statement, only run the statement; it computes on
    // until the test times out. Without the repeat it does too: the abort comes before DuckDB starts.
    const runtime = await createDuckDbRuntime({ config: { temp_directory: "" } }, 1)
    const cancelled = new Error("run cancelled")

    try {
      await runtime.withExclusive(async (connection) => {
        await connection.run("BEGIN; CREATE TEMP TABLE staged AS SELECT 1 AS id")
        const controller = new AbortController()
        const interrupted = connection.interruptedBy(controller.signal)
        expect(await interrupted.query("SELECT id FROM staged")).toEqual([{ id: 1 }])

        const statement = interrupted
          .query("SELECT sum(hash(range)) AS total FROM range(1_000_000_000_000)")
          .catch((error: unknown) => error)
        controller.abort(cancelled)

        expect(await statement).toBe(cancelled)
        expect(await interrupted.run("SELECT 1").catch((error: unknown) => error)).toBe(cancelled)

        await connection.run("ROLLBACK")
        expect(
          await connection.query(
            "SELECT count(*) AS tables FROM duckdb_tables() WHERE table_name = 'staged'"
          )
        ).toEqual([{ tables: 0n }])
      })
    } finally {
      await runtime.close()
    }
  })

  test("what setup SQL sets, secrets and attached databases are the same on every connection", async () => {
    // Red check: in NodeDuckDbRuntime.connect, skip runSessionStatements; every connection has
    // DuckDB's own time zone, schema and no variable. Run the setup SQL on every connection instead;
    // the second one fails to create the macro again.
    const runtime = await createDuckDbRuntime({ config: { temp_directory: "" } }, 2)

    try {
      // A connection the provider opened before the setup must not come back without it.
      await runtime.run("SELECT 1")
      await runtime.setup([
        "SET TimeZone = 'Pacific/Auckland'",
        "SET VARIABLE region = 'nord'; CREATE MACRO answer() AS 42; SET VARIABLE site = 7",
        "ATTACH ':memory:' AS archive",
        "USE archive",
      ])

      const state = `SELECT current_setting('TimeZone') AS zone, current_catalog() AS catalog,
        getvariable('region') AS region, getvariable('site') AS site, memory.main.answer() AS answer`
      const expected = {
        zone: "Pacific/Auckland",
        catalog: "archive",
        region: "nord",
        site: 7,
        answer: 42,
      }

      const bothInside = createDeferred<void>()
      let inside = 0
      const sideBySide = await Promise.all(
        [1, 2].map(() =>
          runtime.withExclusive(async (connection) => {
            if (++inside === 2) bothInside.resolve()
            await withTimeout(bothInside.promise, "the operations never ran side by side")
            return connection.query(state)
          })
        )
      )
      expect(sideBySide).toEqual([[expected], [expected]])

      const session = await runtime.openSession()
      expect(await session.query(state)).toEqual([expected])

      expect(await runtime.withConnection((connection) => connection.query(state))).toEqual([
        expected,
      ])

      const rows = await runtime.queryRows(state)
      expect(await Array.fromAsync(rows.batches())).toEqual([[expected]])
    } finally {
      await runtime.close()
    }
  })

  test("setup SQL sets what belongs to the whole instance once", async () => {
    // Red check: in runSetupSql, keep every SET for the connections; the second connection turns
    // the order the provider restored off again, for the operations already running.
    const runtime = await createDuckDbRuntime({ config: { temp_directory: "" } }, 2)
    const order = "SELECT current_setting('preserve_insertion_order') AS preserved"

    try {
      await runtime.setup(["SET preserve_insertion_order = false"])
      expect(await runtime.query(order)).toEqual([{ preserved: false }])
      await runtime.run("SET preserve_insertion_order = true")

      const session = await runtime.openSession()
      expect(await session.query(order)).toEqual([{ preserved: true }])
    } finally {
      await runtime.close()
    }
  })

  test("a temporary object of the setup SQL is missing from every connection, not from some", async () => {
    // Red check: in runSetupSql, hand the setup's connection to the pool; the first operation
    // finds the macro and the next one does not.
    const runtime = await createDuckDbRuntime({ config: { temp_directory: "" } }, 2)

    try {
      await runtime.setup(["CREATE TEMP MACRO answer() AS 42"])

      const error = await runtime.query("SELECT answer()").catch((reason) => reason)
      expect(String(error)).toContain("answer")
    } finally {
      await runtime.close()
    }
  })

  test("takes this process's share of the memory unless duckdb.config says otherwise", async () => {
    // Red check: drop memory_limit from createDuckDbRuntime's config; DuckDB takes 80% of all the
    // memory, whatever else runs on the host.
    const shared = await createDuckDbRuntime({ config: { temp_directory: "" } })
    const configured = await createDuckDbRuntime({
      config: { temp_directory: "", memory_limit: "1GiB" },
    })
    const alone = await withHostProcesses("1", () =>
      createDuckDbRuntime({ config: { temp_directory: "" } })
    )

    const limit = async (runtime: DuckDbRuntime) => {
      const [row] = await runtime.query("SELECT current_setting('memory_limit') AS memory")
      return gibibytes(String(row?.memory))
    }

    try {
      expect(await limit(configured)).toBe(1)
      expect((await limit(alone)) / (await limit(shared))).toBeCloseTo(3, 0)
    } finally {
      await Promise.all([shared, configured, alone].map((runtime) => runtime.close()))
    }
  })
})

/** Runs `create` with `SIXB_HOST_PROCESSES` set, and restores it. */
async function withHostProcesses<T>(value: string, create: () => Promise<T>): Promise<T> {
  const previous = process.env.SIXB_HOST_PROCESSES
  process.env.SIXB_HOST_PROCESSES = value

  try {
    return await create()
  } finally {
    if (previous === undefined) delete process.env.SIXB_HOST_PROCESSES
    else process.env.SIXB_HOST_PROCESSES = previous
  }
}

/** DuckDB reports a limit as `"1.0 GiB"` or `"768.0 MiB"`. */
function gibibytes(reported: string): number {
  const [amount, unit] = reported.split(" ")
  return Number(amount) / (unit === "MiB" ? 1024 : 1)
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

function createDeferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T | PromiseLike<T>) => void
} {
  let resolve: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })

  return { promise, resolve: resolve! }
}
