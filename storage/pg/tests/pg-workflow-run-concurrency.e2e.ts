import { runWorkflowRunConcurrencyContractSuite } from "@sixb/core/testing"
import { createTestStorage, disposeTestStorage } from "./helpers"

runWorkflowRunConcurrencyContractSuite("PostgresStorage workflow run concurrency", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})
