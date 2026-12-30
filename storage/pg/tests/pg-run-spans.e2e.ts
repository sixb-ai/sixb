import { runRunSpanStorageContractSuite } from "@sixb/core/testing"
import { createTestStorage, disposeTestStorage } from "./helpers"

runRunSpanStorageContractSuite("PostgresStorage", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})
