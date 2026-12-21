import { runProjectionChunksContractSuite } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createTestStorage, disposeTestStorage, type TestStorage, waitForLockWait } from "./helpers"

const created = new WeakMap<PostgresStorage, TestStorage>()

runProjectionChunksContractSuite<PostgresStorage>("PostgreSQL", {
  createStorage: async () => {
    const test = await createTestStorage()
    created.set(test.storage, test)
    return test.storage
  },
  cleanup: disposeTestStorage,
  waitForLockWait: (storage, competing) =>
    waitForLockWait(created.get(storage)!.connectionString, competing),
})
