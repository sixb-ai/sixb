import { runWorkflowRunShapeContractSuite } from "@sixb/core/testing"
import { createTestStorage, disposeTestStorage } from "./helpers"

runWorkflowRunShapeContractSuite("PostgresStorage workflow run shapes", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})
