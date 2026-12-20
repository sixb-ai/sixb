import { runConcurrentCommitsContractSuite } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createTestStorage, disposeTestStorage, type TestStorage, waitForLockWait } from "./helpers"

const created = new WeakMap<PostgresStorage, TestStorage>()

runConcurrentCommitsContractSuite("PostgreSQL concurrent commits", {
  createStorage: async () => {
    const test = await createTestStorage()
    created.set(test.storage, test)
    return test.storage
  },
  cleanup: (storage) => disposeTestStorage(storage),
  waitForLockWait: (storage, competing) =>
    waitForLockWait(created.get(storage)!.connectionString, competing),
})
