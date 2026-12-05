import { runWorkflowNodeAttemptsContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runWorkflowNodeAttemptsContractSuite("SqliteStorage workflow node attempts", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
