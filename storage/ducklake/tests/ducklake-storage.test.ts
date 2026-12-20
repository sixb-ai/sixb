import { describe, expect, test } from "bun:test"
import type { DatasetDefinition } from "@sixb/core"
import { LakeStorageError } from "@sixb/core/lake-storage"
import { DuckLakeStorage } from "../src"
import { createDuckDbRuntime } from "../src/internal/duckdb-runtime"

describe("DuckLakeStorage", () => {
  test("rejects schemaless dataset definitions", async () => {
    const storage = new DuckLakeStorage({
      catalog: {
        type: "duckdb",
        path: ":memory:",
      },
    })

    const rejected = storage.createDataset({
      kind: "dataset",
      id: "raw.erp.orders",
    } as DatasetDefinition)

    await expect(rejected).rejects.toBeInstanceOf(LakeStorageError)
    await expect(rejected).rejects.toThrow(
      "[SixbDuckLake] Dataset definitions must declare a schema."
    )
  })

  test("close is idempotent and rejects new operations", async () => {
    const storage = new DuckLakeStorage({
      catalog: {
        type: "duckdb",
        path: ":memory:",
      },
    })

    await storage.close()
    await storage.close()

    const rejected = storage.listDatasets()
    await expect(rejected).rejects.toBeInstanceOf(LakeStorageError)
    await expect(rejected).rejects.toThrow("closed")
  })

  test("validates version ids before opening a DuckLake runtime", async () => {
    const storage = new DuckLakeStorage({
      catalog: {
        type: "duckdb",
        path: ":memory:",
      },
    })

    const rejected = storage.getVersion("missing.dataset", "not-a-ducklake-version")
    await expect(rejected).rejects.toBeInstanceOf(LakeStorageError)
    await expect(rejected).rejects.toThrow("Invalid DuckLake version id")
  })

  test("rejects non-dry-run retention in read-only mode", async () => {
    const storage = new DuckLakeStorage({
      catalog: {
        type: "duckdb",
        path: ":memory:",
      },
      readOnly: true,
    })

    try {
      await expect(storage.maintenance.applyRetention()).rejects.toThrow("read-only")
    } finally {
      await storage.close()
    }
  })

  test("runtime close waits for accepted operations and rejects new operations", async () => {
    // Without a spill directory, closing does no I/O: one turn settles a close that does not wait.
    const runtime = await createDuckDbRuntime({ config: { temp_directory: "" } })
    const release = createDeferred<void>()
    const accepted = runtime.withExclusive(async (exclusiveRuntime) => {
      await release.promise
      return exclusiveRuntime.query("SELECT 42 AS answer")
    })
    let closed = false
    const close = runtime.close().then(() => {
      closed = true
    })

    await expect(runtime.query("SELECT 1")).rejects.toThrow("closed")
    // Red check: drop the wait for accepted work from the runtime's close. It then closes the
    // connection under the accepted operation and settles here.
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(closed).toBe(false)

    release.resolve()
    expect(await accepted).toEqual([{ answer: 42 }])
    await close
    await expect(runtime.query("SELECT 1")).rejects.toThrow("closed")
  })

  test("runtime withAppender closes staged rows before the next call on its session", async () => {
    const runtime = await createDuckDbRuntime()

    try {
      const session = await runtime.openSession()
      await session.run("CREATE TEMP TABLE staged_rows (id VARCHAR, count BIGINT)")
      await session.withAppender("staged_rows", (appender) => {
        appender.appendVarchar("ord_1")
        appender.appendBigInt(1n)
        appender.endRow()
      })

      await expect(session.query("SELECT count(*) AS row_count FROM staged_rows")).resolves.toEqual(
        [{ row_count: 1n }]
      )
    } finally {
      await runtime.close()
    }
  })

  test("runtime withExclusive gives its turn back after a failed callback", async () => {
    // One connection: the next operation runs only once the failed one gave its turn back.
    const runtime = await createDuckDbRuntime()

    try {
      await runtime.run("CREATE TABLE exclusive_failures (id INTEGER)")

      await expect(
        runtime.withExclusive(async (exclusiveRuntime) => {
          await exclusiveRuntime.run("INSERT INTO exclusive_failures VALUES (1)")
          throw new Error("exclusive failure")
        })
      ).rejects.toThrow("exclusive failure")

      await expect(
        runtime.query("SELECT count(*) AS row_count FROM exclusive_failures")
      ).resolves.toEqual([{ row_count: 1n }])
    } finally {
      await runtime.close()
    }
  })

  test("a query's rows need nothing of the runtime while they are read", async () => {
    // Red check: start the query with stream() in queryRows; the table then cannot be dropped
    // under it, or the rows end with their connection.
    const runtime = await createDuckDbRuntime()
    await runtime.run("CREATE TABLE numbers AS SELECT range::INTEGER AS id FROM range(5000)")

    const rows = await runtime.queryRows("SELECT id FROM numbers ORDER BY id")
    const batches = rows.batches()[Symbol.asyncIterator]()
    const ids = [(await batches.next()).value]
    await runtime.run("DROP TABLE numbers")
    await runtime.close()
    for (let batch = await batches.next(); !batch.done; batch = await batches.next()) {
      ids.push(batch.value)
    }
    rows.close()

    expect(ids.flat().map((row) => row?.id)).toEqual(Array.from({ length: 5000 }, (_, id) => id))
  })
})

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
