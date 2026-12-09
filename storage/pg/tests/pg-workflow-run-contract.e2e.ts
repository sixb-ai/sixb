import { runWorkflowRunStorageContractSuite } from "@sixb/core/testing"
import { createTestStorage, disposeTestStorage } from "./helpers"

runWorkflowRunStorageContractSuite("PostgresStorage workflow runs", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})
