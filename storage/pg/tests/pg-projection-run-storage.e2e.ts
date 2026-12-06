import { runProjectionRunStorageContractSuite } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createTestStorage, disposeTestStorage } from "./helpers"

const contractStorageOwners = new WeakMap<PostgresStorage["projectionRuns"], PostgresStorage>()

runProjectionRunStorageContractSuite("PgProjectionRunStorage contract", {
  createStorage: async () => {
    const { storage } = await createTestStorage()
    contractStorageOwners.set(storage.projectionRuns, storage)
    return { projectionRuns: storage.projectionRuns, executions: storage.executions }
  },
  cleanup: async (context) => {
    const owner = contractStorageOwners.get(context.projectionRuns)
    if (!owner) return
    await disposeTestStorage(owner)
  },
})
