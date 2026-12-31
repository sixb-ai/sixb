import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { col, defineDataset } from "@sixb/core"
import { DuckLakeStorage, type DuckLakeStorageOptions } from "../src"
import type { DuckDbRuntime } from "../src/internal/duckdb-runtime"
import { collectRows } from "./test-utils"

const orders = (name: string) =>
  defineDataset(`raw.orders_${name}`, {
    schema: [col("orderId", "string"), col("customerId", "string"), col("amount", "int64")],
  })

const totals = (name: string) =>
  defineDataset(`derived.totals_${name}`, {
    schema: [col("customerId", "string"), col("total", "int64")],
  })

const accounts = defineDataset("raw.accounts", {
  schema: [col("id", "string"), col("name", "string")],
  primaryKey: "id",
})

describe("DuckLakeStorage on PostgreSQL, operations at once", () => {
  let rootDir: string
  let storage: DuckLakeStorage

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-at-once-"))
    storage = new DuckLakeStorage(options(rootDir, 4))
  })

  afterEach(async () => {
    await storage.close()
    await rm(rootDir, { recursive: true, force: true })
  })

  test("runs SQL transforms of different datasets in transactions open at once", async () => {
    // Red check: set `maxConcurrentOperations: 1`, or make every lease
    // exclusive (sharesAttachment false); the second transform never begins while the first is
    // open, and the barrier times out.
    for (const name of ["a", "b"]) {
      await storage.createDataset(orders(name))
      await storage.createDataset(totals(name))
      const write = await storage.beginWrite({ dataset: orders(name), mode: "snapshot" })
      await write.writeRows([
        { orderId: `${name}1`, customerId: "c1", amount: 10 },
        { orderId: `${name}2`, customerId: "c1", amount: 5 },
      ])
      await write.commit()
    }

    const began = await meetAfterBegin(storage, 2)
    const transforms = ["a", "b"].map((name) =>
      storage.sql.execute({
        sources: { orders: { dataset: orders(name) } },
        target: totals(name),
        mode: "snapshot",
        sql: ({ orders }) =>
          `SELECT customerId, sum(amount)::BIGINT AS total FROM ${orders} GROUP BY customerId`,
      })
    )

    await Promise.all(transforms)
    began.stop()
    for (const name of ["a", "b"]) {
      expect(await collectRows(storage.readRows({ datasetId: totals(name).id }))).toEqual([
        { customerId: "c1", total: "15" },
      ])
    }
  })

  test("commits every writer to one keyed dataset, rerunning the ones DuckLake refuses", async () => {
    // Red check: drop the rerun in rerunWhenCatalogMoves (rethrow the CatalogMovedError); the
    // appends that began beside the first one fail. Each deletes its keys first, which conflicts
    // with any insert committed since it began.
    await storage.createDataset(accounts)
    const writes = await Promise.all(
      ["a1", "a2", "a3", "a4"].map(async (id) => {
        const write = await storage.beginWrite({ dataset: accounts, mode: "append" })
        await write.writeRows([{ id, name: `Account ${id}` }])
        return write
      })
    )

    const began = await meetAfterBegin(storage, writes.length)
    const versions = await Promise.all(writes.map((write) => write.commit()))
    began.stop()

    expect(versions.map((version) => version.outcome)).toEqual([
      "created",
      "created",
      "created",
      "created",
    ])
    expect(new Set(versions.map((version) => version.versionId)).size).toBe(4)
    const rows = await collectRows(storage.readRows({ datasetId: accounts.id }))
    expect(rows.map((row) => row.id).sort()).toEqual(["a1", "a2", "a3", "a4"])
  })

  test("names its own version when another commit lands before it looks for it", async () => {
    // Red check: look the commit up without `after` in findOwnSnapshotId; it then reads the commit
    // metadata of every snapshot the catalog has.
    for (const name of ["a", "b"]) await storage.createDataset(orders(name))
    const [a, b] = await Promise.all(
      ["a", "b"].map(async (name) => {
        const write = await storage.beginWrite({ dataset: orders(name), mode: "append" })
        await write.writeRows([{ orderId: name, customerId: "c1", amount: 1 }])
        return write
      })
    )
    if (!a || !b) throw new Error("Expected two writes.")

    const lookups: string[] = []
    const commits = await afterNextCommit(storage, lookups, () => b.commit())
    const ownVersion = await a.commit()
    const otherVersion = await commits.beside
    commits.stop()

    expect(Number(snapshotOf(otherVersion))).toBe(Number(snapshotOf(ownVersion)) + 1)
    expect((await storage.getLatestVersion(orders("a").id))?.versionId).toBe(ownVersion.versionId)
    expect(lookups.filter((sql) => !/WHERE snapshot_id [=>] \d+/.test(sql))).toEqual([])
    expect(lookups.some((sql) => sql.includes("snapshot_id > "))).toBe(true)
  })

  test("runs each transform with the session setupSql describes, whichever connection it gets", async () => {
    // Red check: make runSessionStatements a no-op. Only the connection that ran setupSql then has
    // the time zone, and the transforms put the order on the 1st of January.
    await storage.close()
    storage = new DuckLakeStorage({
      ...options(rootDir, 3),
      setupSql: ["SET TimeZone = 'Asia/Tokyo'", "CREATE MACRO local_day(t) AS CAST(t AS DATE)"],
    })

    const placed = defineDataset("raw.placed", { schema: [col("at", "string")] })
    const days = ["a", "b", "c"].map((name) =>
      defineDataset(`derived.days_${name}`, { schema: [col("day", "string")] })
    )
    for (const dataset of [placed, ...days]) await storage.createDataset(dataset)
    const write = await storage.beginWrite({ dataset: placed, mode: "snapshot" })
    await write.writeRows([{ at: "2026-01-01T20:00:00Z" }])
    await write.commit()

    const began = await meetAfterBegin(storage, days.length)
    await Promise.all(
      days.map((target) =>
        storage.sql.execute({
          sources: { placed: { dataset: placed } },
          target,
          mode: "snapshot",
          sql: ({ placed }) => `SELECT local_day("at"::TIMESTAMPTZ)::VARCHAR AS day FROM ${placed}`,
        })
      )
    )
    began.stop()

    for (const { id } of days) {
      expect(await collectRows(storage.readRows({ datasetId: id }))).toEqual([
        { day: "2026-01-02" },
      ])
    }
  })
})

/**
 * Holds each of the next `count` transactions right after its BEGIN until all of them have begun:
 * they are then open at the same time. Times out when they cannot be.
 */
async function meetAfterBegin(storage: DuckLakeStorage, count: number) {
  const runtime = await runtimeOf(storage)
  const original = runtime.withExclusive
  const withExclusive = original.bind(runtime)
  let begun = 0
  let allBegun!: () => void
  const met = new Promise<void>((resolve) => {
    allBegun = resolve
  })

  runtime.withExclusive = (use, session) =>
    withExclusive(
      (connection) =>
        use({
          run: async (sql, values) => {
            await connection.run(sql, values)
            if (sql !== "BEGIN TRANSACTION" || begun === count) return

            begun++
            if (begun === count) allBegun()
            await withTimeout(met, `only ${begun} of ${count} transactions were open at once`)
          },
          runStatements: (statements) => connection.runStatements(statements),
          query: (sql, values) => connection.query(sql, values),
          withAppender: (tableName, useAppender) => connection.withAppender(tableName, useAppender),
          discard: () => connection.discard(),
          interruptedBy: (signal) => connection.interruptedBy(signal),
        }),
      session
    )

  return {
    stop: () => {
      runtime.withExclusive = original
    },
  }
}

/** Runs `beside` to its end right after the next COMMIT, before the committing operation goes on. */
async function afterNextCommit<T>(
  storage: DuckLakeStorage,
  lookups: string[],
  beside: () => Promise<T>
): Promise<{ readonly beside: Promise<T>; readonly stop: () => void }> {
  const runtime = await runtimeOf(storage)
  const original = runtime.withExclusive
  const withExclusive = original.bind(runtime)
  const result = Promise.withResolvers<T>()
  let committed = false

  runtime.withExclusive = (use, session) =>
    withExclusive(
      (connection) =>
        use({
          run: async (sql, values) => {
            await connection.run(sql, values)
            if (!sql.startsWith("COMMIT") || committed) return

            committed = true
            result.resolve(withTimeout(beside(), "the other commit never ended"))
            await result.promise
          },
          runStatements: (statements) => connection.runStatements(statements),
          query: (sql, values) => {
            if (sql.includes("SELECT snapshot_id, commit_extra_info")) lookups.push(sql)
            return connection.query(sql, values)
          },
          withAppender: (tableName, useAppender) => connection.withAppender(tableName, useAppender),
          discard: () => connection.discard(),
          interruptedBy: (signal) => connection.interruptedBy(signal),
        }),
      session
    )

  return {
    beside: result.promise,
    stop: () => {
      runtime.withExclusive = original
    },
  }
}

function runtimeOf(storage: DuckLakeStorage): Promise<DuckDbRuntime> {
  return (
    storage as unknown as { readonly connections: { runtime(): Promise<DuckDbRuntime> } }
  ).connections.runtime()
}

function snapshotOf(version: { readonly versionId: string }): string {
  return version.versionId.split(":").at(-1) ?? ""
}

function options(rootDir: string, maxConcurrentOperations: number): DuckLakeStorageOptions {
  return {
    catalog: {
      type: "postgres",
      host: process.env.SIXB_DUCKLAKE_POSTGRES_HOST ?? "127.0.0.1",
      port: Number(process.env.SIXB_DUCKLAKE_POSTGRES_PORT ?? "25331"),
      database: process.env.SIXB_DUCKLAKE_POSTGRES_DATABASE ?? "postgres",
      user: process.env.SIXB_DUCKLAKE_POSTGRES_USER ?? "postgres",
      password: process.env.SIXB_DUCKLAKE_POSTGRES_PASSWORD ?? "test",
      metadataSchema: `sixb_${randomUUID().replaceAll("-", "_")}`,
    },
    dataPath: join(rootDir, "data"),
    maxConcurrentOperations,
  }
}

async function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timeout: Timer | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), 5_000)
      }),
    ])
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout)
    }
  }
}
