import { runWorkflowNodeConditionsContractSuite } from "@sixb/core/testing"
import { createTestStorage, disposeTestStorage } from "./helpers"

runWorkflowNodeConditionsContractSuite("PostgresStorage workflow node conditions", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})
