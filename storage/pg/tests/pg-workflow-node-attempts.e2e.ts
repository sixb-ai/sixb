import { runWorkflowNodeAttemptsContractSuite } from "@sixb/core/testing"
import { createTestStorage, disposeTestStorage } from "./helpers"

runWorkflowNodeAttemptsContractSuite("PostgresStorage workflow node attempts", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})
