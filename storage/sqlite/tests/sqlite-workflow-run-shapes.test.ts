import { runWorkflowRunShapeContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runWorkflowRunShapeContractSuite("SqliteStorage workflow run shapes", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
