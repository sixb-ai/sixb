import { runWorkflowNodeConditionsContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runWorkflowNodeConditionsContractSuite("SqliteStorage workflow node conditions", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
