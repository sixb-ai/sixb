import { describe, expect, mock, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { change, col, defineDataset } from "@sixb/core"
import type { LakeMergeSession } from "@sixb/core/lake-storage"
import { DuckLakeStorage, type DuckLakeStorageOptions } from "../src"
import type { DuckDbRows } from "../src/internal/duckdb-rows"
import type { DuckLakeConnectionManager } from "../src/internal/ducklake-connection-manager"
import { encodeDatasetTableName } from "../src/internal/names"
import { BLOCK_ROW_IDS, RowWidth } from "../src/internal/row-pages"
import { duckLakeMetadataTableName, qualifiedTableName } from "../src/internal/sql"
import { collectRows } from "./test-utils"

const dataset = defineDataset("reader.synthetic", {
  schema: [col("id", "string"), col("value", "int64")],
})
/** More than a read's first page holds. */
const rowCount = 12_003
const ONE_HOUR = { keepVersionsForMs: 60 * 60_000, deleteFilesAfterMs: 60 * 60_000 }

// Red check: restore ducklake-row-reader.ts from the parent commit. The consumer metadata/write
// tests time out because the previous paged iterator holds its attachment lease across yields.
describe("DuckLake reader lifecycle", () => {
  test("cancels a paused reader without waiting for its consumer", async () => {
    await withLake({}, async (lake) => {
      await seed(lake)
      const controller = new AbortController()
      const paused = lake
        .readRows({ datasetId: dataset.id, limit: 2, signal: controller.signal })
        [Symbol.asyncIterator]()
      try {
        await paused.next()
        // Red check: remove the reader's abort listener. Maintenance then waits for the consumer.
        controller.abort(new Error("cancel the read"))
        await bounded(connectionsFor(lake).withMaintenanceRuntime(undefined, async () => {}))
        await expect(paused.next()).rejects.toThrow("cancel the read")
      } finally {
        await paused.return?.()
      }
    })
  })

  test("can evolve the schema while a reader retains its original version", async () => {
    await withLake({}, async (lake) => {
      await seed(lake)
      const rows = lake.readRows({ datasetId: dataset.id })[Symbol.asyncIterator]()
      try {
        await rows.next()
        const evolved = defineDataset(dataset.id, {
          schema: [...dataset.schema.columns, col("extra", "string", { nullable: true })],
        })
        // Red check: refresh immediately while a reader pins the catalog. The DDL commits but
        // createDataset either rejects afterward or detaches the active reader's catalog.
        expect(await bounded(lake.createDataset(evolved))).toEqual(evolved)
        let count = 1
        for (let row = await rows.next(); !row.done; row = await rows.next()) {
          expect(row.value).not.toHaveProperty("extra")
          count++
        }
        expect(count).toBe(rowCount)
        expect(await lake.getDataset(dataset.id)).toEqual(evolved)
      } finally {
        await rows.return?.()
      }
    })
  })

  for (const catalog of ["duckdb", "sqlite"] as const) {
    test(`${catalog}: consumer can query metadata and commit writes while its source stays pinned`, async () => {
      await withLake({ catalog }, async (lake) => {
        const version = await seed(lake)
        const rows = lake.readRows({ datasetId: dataset.id })[Symbol.asyncIterator]()
        try {
          const first = await rows.next()
          expect(first.done).toBe(false)
          expect(await bounded(lake.getLatestVersion(dataset.id))).toMatchObject({
            versionId: version.versionId,
          })
          const writer = await bounded(lake.beginWrite({ dataset, mode: "append" }))
          await bounded(writer.writeRows([{ id: "new", value: 42 }]))
          // Red check: restore the parent's write coordinator. SQLite fails at COMMIT because
          // its direct metadata read holds a lock inside the DuckLake write transaction.
          const next = await bounded(writer.commit())
          expect(next.versionId).not.toBe(version.versionId)
          const ids = new Set([first.value?.id])
          for (let row = await rows.next(); !row.done; row = await rows.next())
            ids.add(row.value.id)
          expect(ids.size).toBe(rowCount)
          expect(ids.has("new")).toBe(false)
          expect((await collectRows(lake.readRows({ datasetId: dataset.id }))).length).toBe(
            rowCount + 1
          )
        } finally {
          await rows.return?.()
        }
      })
    })
  }

  test("keeps every open input on its version, however many there are", async () => {
    await withLake({}, async (lake) => {
      await seed(lake)
      const readers = Array.from({ length: 10 }, () =>
        lake.readRows({ datasetId: dataset.id })[Symbol.asyncIterator]()
      )
      try {
        // Red check: restore the strict read gate. Waiting for every input then times out.
        const first = await bounded(Promise.all(readers.map((reader) => reader.next())))
        const append = await lake.beginWrite({ dataset, mode: "append" })
        await append.writeRows([{ id: "new", value: 42 }])
        await append.commit()

        const expected = Array.from({ length: rowCount }, (_, id) => String(id))
        for (const [index, reader] of readers.entries()) {
          const ids = [first[index]?.value?.id]
          for (let row = await reader.next(); !row.done; row = await reader.next()) {
            ids.push(row.value.id)
          }
          expect(ids).toEqual(expected)
        }
      } finally {
        await Promise.allSettled(readers.map((reader) => reader.return?.()))
      }
    })
  })

  test("early return releases the local catalog immediately, including on reopen", async () => {
    await withLake({}, async (lake, options) => {
      await seed(lake)
      for await (const _row of lake.readRows({ datasetId: dataset.id })) break
      const peer = new DuckLakeStorage(options)
      try {
        expect((await bounded(collectRows(peer.readRows({ datasetId: dataset.id })))).length).toBe(
          rowCount
        )
      } finally {
        await peer.close()
      }
    })
  })

  test("close stops paused and starting reads and releases the catalog", async () => {
    await withLake({}, async (lake, options) => {
      await seed(lake)
      const first = lake.readRows({ datasetId: dataset.id })[Symbol.asyncIterator]()
      const second = lake.readRows({ datasetId: dataset.id })[Symbol.asyncIterator]()
      const third = lake.readRows({ datasetId: dataset.id })[Symbol.asyncIterator]()
      try {
        await first.next()
        await second.next()
        const pending = third.next()
        const rejected = pending.catch((error: unknown) => error)
        await bounded(lake.close())
        expect(await rejected).toMatchObject({
          message: "[SixbDuckLake] DuckLakeStorage is closed.",
        })
        await expect(first.next()).rejects.toThrow("closed")
        await expect(second.next()).rejects.toThrow("closed")
        const peer = new DuckLakeStorage(options)
        try {
          expect(
            (await bounded(collectRows(peer.readRows({ datasetId: dataset.id })))).length
          ).toBe(rowCount)
        } finally {
          await peer.close()
        }
      } finally {
        await first.return?.()
        await second.return?.()
        await third.return?.()
      }
    })
  })

  test("reads in row id order through merges and deletes, from any offset", async () => {
    // Red check: drop the ORDER BY of pageSql; the updated rows, which keep their row ids in a file
    // of their own, then come after the others of their page.
    await withLake({}, async (lake) => {
      const keyed = defineDataset("reader.keyed", {
        schema: [col("id", "string"), col("value", "int64")],
        primaryKey: "id",
      })
      await lake.createDataset(keyed)
      const merge = async (changes: Parameters<LakeMergeSession["writeChanges"]>[0]) => {
        const write = await lake.beginMerge({ dataset: keyed })
        await write.writeChanges(changes)
        await write.commit()
      }
      const id = (value: number) => String(value).padStart(5, "0")
      const ids = Array.from({ length: rowCount }, (_, value) => value)

      await merge(ids.map((value) => change.upsert({ id: id(value), value })))
      // A gap of several blocks, one row in three gone, and rows written again at the end.
      await merge(
        ids
          .filter((value) => (value > 2_500 && value < 9_000) || value % 3 === 0)
          .map((value) => change.delete({ id: id(value) }))
      )
      const table = qualifiedTableName({}, encodeDatasetTableName(keyed.id))
      await connectionsFor(lake).withAttachedRuntime((runtime) =>
        runtime.run(`UPDATE ${table} SET value = -1 WHERE id LIKE '%1'`)
      )
      await merge(
        [7, 2_000, 11_000].map((value) => change.upsert({ id: id(value), value: -value }))
      )

      const runtime = await connectionsFor(lake).attachedRuntime()
      const expected = (await runtime.query(`SELECT id FROM ${table} ORDER BY rowid`)).map(
        (row) => row.id
      )
      const read = async (selection: { readonly offset?: number; readonly limit?: number }) =>
        (await collectRows(lake.readRows({ datasetId: keyed.id, ...selection }))).map(
          (row) => row.id
        )

      expect(expected.length).toBeGreaterThan(3_000)
      expect(await read({})).toEqual(expected)
      for (const [offset, limit] of [
        [0, 10],
        [1_600, 200],
        [2_990, undefined],
        [expected.length - 1, 5],
        [expected.length, undefined],
      ] as const) {
        expect(await read({ offset, limit })).toEqual(
          expected.slice(offset, limit === undefined ? undefined : offset + limit)
        )
      }
    })
  })

  test("reads a dataset that has a rowid column of its own in the same order", async () => {
    // Red check: use the first relation of rowSource for every dataset; the read then compares the
    // dataset's column with row ids.
    await withLake({}, async (lake) => {
      const named = defineDataset("reader.named", {
        schema: [col("id", "string"), col("RowId", "string"), col("rowid_column", "int64")],
      })
      await lake.createDataset(named)
      const rows = Array.from({ length: rowCount }, (_, id) => ({
        id: String(id),
        RowId: `own ${rowCount - id}`,
        rowid_column: String(id),
      }))
      const write = await lake.beginWrite({ dataset: named, mode: "snapshot" })
      await write.writeRows(rows)
      await write.commit()

      expect(await collectRows(lake.readRows({ datasetId: named.id }))).toEqual(rows)
      expect(
        await collectRows(
          lake.readRows({ datasetId: named.id, columns: ["RowId"], offset: 9_000, limit: 1 })
        )
      ).toEqual([{ RowId: `own ${rowCount - 9_000}` }])
    })
  })

  test("holds back file deletion for the page it left behind", async () => {
    // Red check: release the read before awaiting `ahead` in readRows; it ends before its query.
    const pageRows = spyOn(RowWidth.prototype, "pageRows").mockReturnValue(2 * BLOCK_ROW_IDS)
    await withLake({}, async (lake) => {
      await seed(lake)
      const rows = lake.readRows({ datasetId: dataset.id })[Symbol.asyncIterator]()
      // Into the second page, which has another batch to give while the third is fetched.
      for (let read = 0; read <= BLOCK_ROW_IDS; read++) await rows.next()

      const runtime = await connectionsFor(lake).attachedRuntime()
      const queried = Promise.withResolvers<void>()
      const page = Promise.withResolvers<DuckDbRows>()
      const queryRows = spyOn(runtime, "queryRows").mockImplementation(() => {
        queried.resolve()
        return page.promise
      })
      const close = mock(() => {})
      const events: string[] = []

      try {
        for (let read = 0; read < BLOCK_ROW_IDS; read++) await rows.next()
        await bounded(queried.promise)

        const ended = rows.return?.().then(() => events.push("read ended"))
        await Bun.sleep(0)
        events.push("query ended")
        page.resolve({ batches: async function* () {}, close })
        await ended

        expect(events).toEqual(["query ended", "read ended"])
        expect(close).toHaveBeenCalledTimes(1)
      } finally {
        queryRows.mockRestore()
      }
    }).finally(() => pageRows.mockRestore())
  })

  test("waiting maintenance allows nested inputs and waits for open reads", async () => {
    await withLake({}, async (lake, options) => {
      await seed(lake)
      await scheduleDueFiles(lake, options)
      const controller = new AbortController()
      const rows = lake
        .readRows({ datasetId: dataset.id, signal: controller.signal })
        [Symbol.asyncIterator]()
      const nested = lake
        .readRows({ datasetId: dataset.id, signal: controller.signal })
        [Symbol.asyncIterator]()
      let maintenance: Promise<unknown> | undefined
      try {
        await rows.next()
        let finished = false
        maintenance = lake.maintenance.applyRetention(ONE_HOUR).then(() => {
          finished = true
        })
        await Bun.sleep(20)
        expect(finished).toBe(false)
        expect(await bounded(lake.getLatestVersion(dataset.id))).not.toBeNull()
        // Red check: block admissions as soon as maintenance is requested. The nested input
        // then waits for maintenance, which waits for the first input to finish: a circular wait.
        expect((await bounded(nested.next())).done).toBe(false)
        await rows.return?.()
        await Bun.sleep(20)
        expect(finished).toBe(false)
        let count = 1
        for (let row = await nested.next(); !row.done; row = await nested.next()) count++
        expect(count).toBe(rowCount)
        await bounded(maintenance)
      } finally {
        controller.abort()
        await Promise.allSettled([rows.return?.(), nested.return?.()])
        await maintenance
      }
    })
  })
})

/** Replaces the seeded version and ages it: only a pass with files to delete waits for reads. */
async function scheduleDueFiles(lake: DuckLakeStorage, options: DuckLakeStorageOptions) {
  const writer = await lake.beginWrite({ dataset, mode: "snapshot" })
  await writer.writeRows(
    (async function* () {
      for (let id = 0; id < rowCount; id++) yield { id: String(id), value: id + 1 }
    })()
  )
  await writer.commit()

  const backdate = async (table: string, column: string) => {
    const runtime = await connectionsFor(lake).attachedRuntime()
    const name = duckLakeMetadataTableName(options, table)

    await runtime.run(`UPDATE ${name} SET ${column} = ${column} - INTERVAL '2 hours'`)
  }

  await backdate("ducklake_snapshot", "snapshot_time")
  await lake.maintenance.applyRetention(ONE_HOUR)
  await backdate("ducklake_files_scheduled_for_deletion", "schedule_start")
}

async function seed(lake: DuckLakeStorage) {
  await lake.createDataset(dataset)
  const writer = await lake.beginWrite({ dataset, mode: "snapshot" })
  await writer.writeRows(
    (async function* () {
      for (let id = 0; id < rowCount; id++) yield { id: String(id), value: id }
    })()
  )
  return writer.commit()
}

async function withLake(
  input: { readonly catalog?: "duckdb" | "sqlite" },
  run: (lake: DuckLakeStorage, options: DuckLakeStorageOptions) => Promise<void>
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "sixb-reader-e2e-"))
  const options: DuckLakeStorageOptions = {
    catalog: { type: input.catalog ?? "duckdb", path: join(root, "catalog.db") },
    dataPath: join(root, "data"),
    duckdb: { config: { threads: "2", memory_limit: "256MB" } },
  }
  const lake = new DuckLakeStorage(options)
  try {
    await run(lake, options)
  } finally {
    await lake.close()
    await rm(root, { recursive: true, force: true })
  }
}

function connectionsFor(lake: DuckLakeStorage): DuckLakeConnectionManager {
  return (lake as unknown as { readonly connections: DuckLakeConnectionManager }).connections
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: Timer | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("reader operation timed out")), 2_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
