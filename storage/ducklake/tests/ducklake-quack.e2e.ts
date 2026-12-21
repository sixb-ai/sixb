import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DuckDBInstance } from "@duckdb/node-api"
import { col, defineDataset } from "@sixb/core"
import type { DatasetWriteCommitResult } from "@sixb/core/lake-storage"
import { DuckLakeStorage, type DuckLakeStorageOptions } from "../src"
import type { DuckDbRuntime } from "../src/internal/duckdb-runtime"
import { duckLakeMetadataTableName } from "../src/internal/sql"
import {
  collectRows,
  type QuackCatalogOptions,
  type QuackServer,
  startQuackServer,
} from "./test-utils"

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
  // version", so the test fails in nearly every run. On a busy machine, some also trip over
  // another's half-made catalog, which the next tests force.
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

  // Regression proof: in DuckLakeConnectionManager.rerunWhenConnectionLost, rethrow the errors
  // lostCatalogCreation recognizes. The storage then fails with "Failed to initialize DuckLake:
  // Catalog write-write conflict on create", "Table with name ducklake_schema does not exist" or
  // "Another process is still creating the Quack catalog". Or take the catalog for whole once any
  // work succeeded, instead of in checkCatalogWhole: the last one then fails with "Schema with
  // name main does not exist", since the storage reads the catalog's datasets first.
  for (const race of [
    {
      name: "collides with its first table",
      begin: async (other: QuackClient) => {
        await other.run("BEGIN")
        await other.run(CREATE_METADATA_TABLE)
      },
      end: (other: QuackClient) => other.run("ROLLBACK"),
    },
    {
      name: "finds its first table alone",
      begin: (other: QuackClient) => other.run(CREATE_METADATA_TABLE),
      end: (other: QuackClient) => other.run("DROP TABLE other.main.ducklake_metadata"),
    },
    {
      name: "finds it without its main schema",
      begin: async (other: QuackClient) => {
        await other.createCatalog()
        await other.run("CREATE TEMP TABLE main_schema AS SELECT * FROM other.main.ducklake_schema")
        await other.run("DELETE FROM other.main.ducklake_schema")
      },
      end: (other: QuackClient) =>
        other.run("INSERT INTO other.main.ducklake_schema SELECT * FROM main_schema"),
    },
  ]) {
    test(`a storage that attaches while another process creates the catalog ${race.name}, then waits for it`, async () => {
      const other = await quackClient(server.catalog, join(rootDir, "data"))
      const storage = open()
      try {
        await race.begin(other)
        // The other process is done by the time the storage attaches again.
        const reattached = beforeReattach(storage, () => race.end(other))

        await storage.createDataset(defineDataset("raw.created", { schema: [col("n", "int64")] }))

        expect(reattached).toHaveBeenCalledTimes(1)
        expect(await open().listDatasets()).toHaveLength(1)
      } finally {
        other.close()
      }
    }, 30_000)
  }

  // Regression proof: in DuckLakeConnectionManager.lostCatalogCreation, drop the
  // `catalogSeenWhole` condition, or the call to checkCatalogWhole. The storage then attaches
  // again six times before it fails.
  test("a catalog that was whole is never taken for one another process is creating", async () => {
    const storage = open()
    await storage.createDataset(defineDataset("raw.whole", { schema: [col("n", "int64")] }))
    const other = await quackClient(server.catalog, join(rootDir, "data"))
    try {
      await other.run("DROP TABLE other.main.ducklake_snapshot")
      const reattached = beforeReattach(storage, async () => {})

      const error = await storage
        .createDataset(defineDataset("raw.after", { schema: [col("n", "int64")] }))
        .catch((caught: unknown) => caught)

      expect(String(error)).toMatch(/ducklake_snapshot does not exist/)
      expect(reattached).not.toHaveBeenCalled()
    } finally {
      other.close()
    }
  }, 30_000)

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

const CREATE_METADATA_TABLE =
  "CREATE TABLE other.main.ducklake_metadata (key VARCHAR, value VARCHAR, scope VARCHAR, scope_id BIGINT)"

type QuackClient = Awaited<ReturnType<typeof quackClient>>

/** A client of the server, as another process creating the catalog has: the catalog is `other`. */
async function quackClient(catalog: QuackCatalogOptions, dataPath: string) {
  const instance = await DuckDBInstance.create(":memory:")
  const connection = await instance.connect()
  const uri = `quack:${catalog.host}:${catalog.port}`
  await connection.run("LOAD quack")
  await connection.run(`CREATE SECRET (TYPE quack, TOKEN '${catalog.token}', SCOPE '${uri}')`)
  await connection.run(`ATTACH '${uri}' AS other`)

  return {
    run: async (sql: string) => {
      await connection.run(sql)
    },
    /** Creates the whole catalog, as DuckLake does at a first attachment. */
    createCatalog: async () => {
      await connection.run("LOAD ducklake")
      await connection.run(`ATTACH 'ducklake:${uri}' AS made (DATA_PATH '${dataPath}')`)
      await connection.run("DETACH made")
    },
    close: () => {
      connection.closeSync()
      instance.closeSync()
    },
  }
}

/** Runs `between` each time work lost its attachment, before the storage attaches again. */
function beforeReattach(storage: DuckLakeStorage, between: () => Promise<void>) {
  const connections = (
    storage as unknown as { connections: { resetRuntimeUnlocked(): Promise<void> } }
  ).connections
  const reset = connections.resetRuntimeUnlocked.bind(connections)

  return spyOn(connections, "resetRuntimeUnlocked").mockImplementation(async () => {
    await between()
    await reset()
  })
}

/** Why each settled promise that failed did: a failure names its error, not only "rejected". */
function rejections(results: readonly PromiseSettledResult<unknown>[]): string[] {
  return results.flatMap((result) =>
    result.status === "rejected"
      ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
      : []
  )
}
