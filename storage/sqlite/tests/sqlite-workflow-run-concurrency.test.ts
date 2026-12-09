import { runWorkflowRunConcurrencyContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runWorkflowRunConcurrencyContractSuite("SqliteStorage workflow run concurrency", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
