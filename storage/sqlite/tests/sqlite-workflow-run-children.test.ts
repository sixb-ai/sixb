import { runWorkflowRunChildrenContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runWorkflowRunChildrenContractSuite("SqliteStorage workflow run children", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
