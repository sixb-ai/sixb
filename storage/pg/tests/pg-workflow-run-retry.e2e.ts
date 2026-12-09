import { runWorkflowRunRetryContractSuite } from "@sixb/core/testing"
import { createTestStorage, disposeTestStorage } from "./helpers"

runWorkflowRunRetryContractSuite("PostgresStorage workflow run retries", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})
