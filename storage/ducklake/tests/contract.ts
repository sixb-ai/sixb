import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runLakeMergeStorageContractSuite, runLakeStorageContractSuite } from "@sixb/core/testing"
import { DuckLakeStorage } from "../src"
import { createLocalDuckLakeStorage, type QuackServer, startQuackServer } from "./test-utils"

// The shared lake contracts on one catalog, from a file of its own per catalog, so
// `bun test --parallel` runs them on different workers. DuckDB is the catalog a local project
// starts on, and Quack the one that serves a catalog to other processes. SQLite runs none: on it
// they reach no line of `src` that the rest of the suite, most of it run on DuckDB and SQLite
// both, does not reach already.

type Catalog = "duckdb" | "quack"

const roots = new WeakMap<DuckLakeStorage, string>()
const quackServers = new Map<string, QuackServer>()

/** A lake in `rootDir`; on Quack, served by one server for every storage that opens it. */
async function openStorage(rootDir: string, catalog: Catalog): Promise<DuckLakeStorage> {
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

export function runCatalogContracts(catalog: Catalog): void {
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
