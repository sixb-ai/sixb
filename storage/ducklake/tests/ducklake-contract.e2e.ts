import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatasetRow } from "@sixb/core"
import { col, defineDataset } from "@sixb/core"
import { runLakeMergeStorageContractSuite, runLakeStorageContractSuite } from "@sixb/core/testing"
import { DuckLakeStorage } from "../src"
import { createLocalDuckLakeStorage, type QuackServer, startQuackServer } from "./test-utils"

const roots = new WeakMap<DuckLakeStorage, string>()
const quackServers = new Map<string, QuackServer>()

/** A lake in `rootDir`; on Quack, served by one server for every storage that opens it. */
async function openStorage(
  rootDir: string,
  catalog: "duckdb" | "sqlite" | "quack"
): Promise<DuckLakeStorage> {
  if (catalog !== "quack") {
    return createLocalDuckLakeStorage(rootDir, catalog)
  }

  let server = quackServers.get(rootDir)
  if (!server) {
    server = await startQuackServer(rootDir)
    quackServers.set(rootDir, server)
  }

  return new DuckLakeStorage({ catalog: server.catalog, dataPath: join(rootDir, "data") })
}

async function removeLake(storage: DuckLakeStorage): Promise<void> {
  await storage.close()

  const rootDir = roots.get(storage)
  if (rootDir) {
    await quackServers.get(rootDir)?.stop()
    quackServers.delete(rootDir)
    await rm(rootDir, { recursive: true, force: true })
  }
}

for (const catalog of ["duckdb", "sqlite", "quack"] as const) {
  const reopen = async (storage: DuckLakeStorage) => {
    const rootDir = roots.get(storage)
    if (!rootDir) throw new Error("Missing test root")
    await storage.close()
    const reopened = await openStorage(rootDir, catalog)
    roots.set(reopened, rootDir)
    return reopened
  }

  runLakeStorageContractSuite(`DuckLakeStorage ${catalog} LakeStorage contract`, {
    schemaEvolution: "addNullableColumns",
    missingVersionId: "ducklake:999999",
    reopen,
    async createStorage() {
      const rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-contract-"))
      const storage = await openStorage(rootDir, catalog)
      roots.set(storage, rootDir)
      return storage
    },
    teardown: removeLake,
  })

  runLakeMergeStorageContractSuite(`DuckLakeStorage ${catalog} merge contract`, {
    reopen,
    async createStorage() {
      const rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-merge-contract-"))
      const storage = await openStorage(rootDir, catalog)
      roots.set(storage, rootDir)
      return storage
    },
    teardown: removeLake,
  })
}

describe("DuckLakeStorage stable pinned reads", () => {
  test("preserves physical row order and offsets after reopening", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-reopen-order-"))
    let storage = createLocalDuckLakeStorage(rootDir)
    try {
      const dataset = defineDataset("stable.reopen-order", {
        schema: [col("id", "string"), col("position", "int64")],
      })
      const expected = [
        { id: "third", position: "3" },
        { id: "first", position: "1" },
        { id: "fourth", position: "4" },
        { id: "second", position: "2" },
      ]
      await storage.createDataset(dataset)
      const write = await storage.beginWrite({ dataset, mode: "snapshot" })
      await write.writeRows(expected)
      const version = await write.commit()
      await storage.close()

      storage = createLocalDuckLakeStorage(rootDir)
      const pinned = { datasetId: dataset.id, versionId: version.versionId }
      await expect(collectRows(storage.readRows(pinned))).resolves.toEqual(expected)
      await expect(collectRows(storage.readRows({ ...pinned, offset: 2 }))).resolves.toEqual(
        expected.slice(2)
      )
      await expect(
        collectRows(storage.readRows({ ...pinned, columns: ["id"], offset: 1 }))
      ).resolves.toEqual(expected.slice(1).map(({ id }) => ({ id })))
    } finally {
      await storage.close()
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  test("preserves offsets when a dataset column shadows DuckDB rowid", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-rowid-order-"))
    let storage = createLocalDuckLakeStorage(rootDir)
    try {
      const dataset = defineDataset("stable.rowid-order", {
        schema: [col("rowid", "int64"), col("value", "string")],
      })
      const expected = [
        { rowid: "30", value: "third" },
        { rowid: "10", value: "first" },
        { rowid: "20", value: "second" },
      ]
      await storage.createDataset(dataset)
      const write = await storage.beginWrite({ dataset, mode: "snapshot" })
      await write.writeRows(expected)
      const version = await write.commit()
      await storage.close()

      storage = createLocalDuckLakeStorage(rootDir)
      const pinned = { datasetId: dataset.id, versionId: version.versionId }
      await expect(collectRows(storage.readRows({ ...pinned, offset: 1 }))).resolves.toEqual(
        expected.slice(1)
      )
    } finally {
      await storage.close()
      await rm(rootDir, { recursive: true, force: true })
    }
  })
})

async function collectRows(rows: AsyncIterable<DatasetRow>): Promise<DatasetRow[]> {
  const collected: DatasetRow[] = []
  for await (const row of rows) collected.push(row)
  return collected
}
