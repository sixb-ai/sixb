import { runWorkflowRunChildrenContractSuite } from "@sixb/core/testing"
import { createTestStorage, disposeTestStorage } from "./helpers"

runWorkflowRunChildrenContractSuite("PostgresStorage workflow run children", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})
