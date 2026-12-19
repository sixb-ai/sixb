import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { col, defineDataset } from "@sixb/core"
import type { DatasetWriteCommitResult } from "@sixb/core/lake-storage"
import { DuckLakeStorage, type DuckLakeStorageOptions } from "../src"
import type { DuckDbRuntime } from "../src/internal/duckdb-runtime"
import { duckLakeMetadataTableName } from "../src/internal/sql"
import { collectRows, type QuackServer, startQuackServer } from "./test-utils"

// What a Quack catalog adds to the shared contract suite: several storages, each its own DuckDB
// and connection, on one server, and a server that restarts under them.
describe("DuckLakeStorage on a Quack catalog", () => {
  let rootDir: string
  let server: QuackServer
  let options: DuckLakeStorageOptions
  const stores: DuckLakeStorage[] = []

  const open = () => {
    const storage = new DuckLakeStorage(options)
    stores.push(storage)
    return storage
  }

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-quack-"))
    server = await startQuackServer(rootDir)
    options = { catalog: server.catalog, dataPath: join(rootDir, "data") }
  })

  afterEach(async () => {
    await Promise.all(stores.splice(0).map((storage) => storage.close()))
    await server.stop()
    await rm(rootDir, { recursive: true, force: true })
  })

  // Regression proof: in DuckLakeConnectionManager.rerunWhenConnectionLost, rethrow instead of
  // running the work again. In about seven rounds of ten, some of the eight fail with "The catalog
  // was migrated by another connection from version 1.0 to 1.1, reattach to pick up the new
  // version", so the test fails in nearly every run.
  //
  // On a busy machine a storage also trips over another's half-made catalog ("Failed to initialize
  // DuckLake: Table with name "ducklake_metadata" already exists", "Table with name
  // ducklake_partition_info does not exist"). Without `isCatalogBeingCreated` in that rerun, about
  // one CI run in twenty failed with one of those; locally, run eight copies of this test at once.
  test("storages that create a new catalog at once all succeed", async () => {
    for (let round = 0; round < 3; round++) {
      const catalogDir = join(rootDir, `round-${round}`)
      await mkdir(catalogDir)
      const roundServer = await startQuackServer(catalogDir)
      try {
        const roundStores = Array.from(
          { length: 8 },
          () =>
            new DuckLakeStorage({
              catalog: roundServer.catalog,
              dataPath: join(catalogDir, "data"),
            })
        )
        stores.push(...roundStores)
        const created = await Promise.allSettled(
          roundStores.map((storage, i) =>
            storage.createDataset(defineDataset(`raw.first.d${i}`, { schema: [col("n", "int64")] }))
          )
        )

        expect(rejections(created)).toEqual([])
        expect(await roundStores[0]?.listDatasets()).toHaveLength(8)
      } finally {
        await Promise.all(stores.splice(0).map((storage) => storage.close()))
        await roundServer.stop()
      }
    }
  }, 60_000)

  // Regression proof: as above. Without the rerun, the first read and the commit after the
  // restart each fail with "Invalid connection id".
  test("a read and a commit after the server restarted succeed", async () => {
    const dataset = defineDataset("raw.restart", { schema: [col("id", "string")] })
    const storage = open()
    await storage.createDataset(dataset)
    const write = await storage.beginWrite({ dataset, mode: "append" })
    await write.writeRows([{ id: "a" }])

    await server.restart()
    expect(await storage.listDatasets()).toHaveLength(1)

    // The commit reruns on the rows it staged before the restart.
    await server.restart()
    await write.writeRows([{ id: "b" }])
    await write.commit()

    expect(await collectRows(storage.readRows({ datasetId: dataset.id }))).toEqual([
      { id: "a" },
      { id: "b" },
    ])
    expect(await storage.listVersions(dataset.id)).toHaveLength(1)
  }, 30_000)

  // Regression proof: drop the server-side prefix from DUCKLAKE_COMMIT_FAILURES. A conflict then
  // fails three of the four writers with "Failed to invoke server-side ducklake_commit" instead of
  // rerunning.
  test("writers that replace one dataset at once all commit", async () => {
    const dataset = defineDataset("raw.writers", {
      schema: [col("writer", "int64"), col("n", "int64")],
    })
    await open().createDataset(dataset)

    const writers = Array.from({ length: 4 }, (_, writer) => ({ writer, storage: open() }))
    const committed = await Promise.allSettled(
      writers.map(async ({ writer, storage }) => {
        for (let n = 0; n < 10; n++) {
          const write = await storage.beginWrite({ dataset, mode: "snapshot" })
          await write.writeRows([{ writer, n }])
          await write.commit()
        }
      })
    )

    expect(rejections(committed)).toEqual([])
    expect(await open().listVersions(dataset.id, 100)).toHaveLength(40)
  }, 60_000)

  // Regression proof: in DuckLakeMaintenance.lostToConcurrentPass, drop "Conflict on tuple
  // deletion". The pass that loses the race fails with it.
  test("two retention passes at once both succeed", async () => {
    const dataset = defineDataset("raw.retention", {
      schema: [col("id", "string"), col("n", "int64")],
    })
    const first = open()
    const second = open()
    const retention = { keepVersionsForMs: 60 * 60 * 1000, deleteFilesAfterMs: 60 * 60 * 1000 }

    // Backdates the catalog's history and its scheduled files, instead of waiting for them.
    const backdate = async () => {
      const runtime = await (
        first as unknown as { connections: { attachedRuntime(): Promise<DuckDbRuntime> } }
      ).connections.attachedRuntime()
      for (const [table, column] of [
        ["ducklake_snapshot", "snapshot_time"],
        ["ducklake_files_scheduled_for_deletion", "schedule_start"],
      ] as const) {
        await runtime.run(`
          UPDATE ${duckLakeMetadataTableName(options, table)}
          SET ${column} = ${column} - INTERVAL '3 hours'
        `)
      }
    }

    await first.createDataset(dataset)
    let latest: DatasetWriteCommitResult | undefined
    for (let n = 0; n < 40; n++) {
      const write = await first.beginWrite({ dataset, mode: "snapshot" })
      await write.writeRows(Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, n })))
      latest = await write.commit()
    }

    for (let round = 0; round < 2; round++) {
      await backdate()
      const passes = await Promise.allSettled([
        first.maintenance.applyRetention({ ...retention, limit: 8 }),
        second.maintenance.applyRetention({ ...retention, limit: 8 }),
      ])
      expect(rejections(passes)).toEqual([])
    }

    await backdate()
    await first.maintenance.applyRetention(retention)
    await backdate()
    expect(await first.maintenance.applyRetention(retention)).toMatchObject({ hasMore: false })

    expect((await second.getLatestVersion(dataset.id))?.versionId).toBe(latest?.versionId)
    expect(await collectRows(second.readRows({ datasetId: dataset.id }))).toHaveLength(20)
    expect(await second.listVersions(dataset.id)).toHaveLength(1)
  }, 60_000)
})

/** Why each settled promise that failed did: a failure names its error, not only "rejected". */
function rejections(results: readonly PromiseSettledResult<unknown>[]): string[] {
  return results.flatMap((result) =>
    result.status === "rejected"
      ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
      : []
  )
}
