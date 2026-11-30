import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runLakeForksContractSuite } from "@sixb/core/testing"
import type { DuckLakeStorage } from "../src"
import { BranchSchemas, listLocalFiles } from "./branch-database"
import { createLocalDuckLakeStorage } from "./test-utils"

// Production on a local catalog and data path; each branch's catalog in a PostgreSQL schema of
// its own, as a hosted branch keeps it in its own database.
const lakes = new WeakMap<DuckLakeStorage, { rootDir: string; branches: BranchSchemas }>()

for (const catalog of ["duckdb", "sqlite"] as const) {
  runLakeForksContractSuite(`DuckLakeStorage ${catalog} forks contract`, {
    async createStorage() {
      const rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-forks-"))
      const storage = createLocalDuckLakeStorage(rootDir, catalog)
      lakes.set(storage, { rootDir, branches: new BranchSchemas() })
      return storage
    },
    async teardown(storage) {
      await storage.close()
      const lake = lakes.get(storage)
      await lake?.branches.drop()
      if (lake) await rm(lake.rootDir, { recursive: true, force: true })
    },
    openBranch: (production, { branch, ...input }) =>
      production.openBranch({ ...input, database: databaseOf(production, branch) }),
    listStorage: async (production) =>
      (await listLocalFiles(`${lakes.get(production)?.rootDir}`)).filter(
        (path) => !path.startsWith("metadata.ducklake")
      ),
  })
}

function databaseOf(production: DuckLakeStorage, branch: string) {
  const lake = lakes.get(production)
  if (!lake) throw new Error("No such production lake")
  return lake.branches.database(branch)
}
