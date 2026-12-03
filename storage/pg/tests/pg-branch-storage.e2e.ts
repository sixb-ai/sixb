import type { HostedBranchStorage } from "@sixb/core/storage"
import { runHostedBranchStorageContractSuite } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createTestStorage, disposeTestStorage } from "./helpers"

const storages = new Map<HostedBranchStorage, PostgresStorage>()

runHostedBranchStorageContractSuite("PgHostedBranchStorage", {
  createStorage: async () => {
    const { storage } = await createTestStorage()
    storages.set(storage.hostedBranches, storage)
    return storage.hostedBranches
  },
  cleanup: async (branches) => {
    const storage = storages.get(branches)
    if (!storage) return
    storages.delete(branches)
    await disposeTestStorage(storage)
  },
})
