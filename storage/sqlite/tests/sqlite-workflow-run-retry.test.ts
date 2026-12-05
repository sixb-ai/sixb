import { runWorkflowRunRetryContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runWorkflowRunRetryContractSuite("SqliteStorage workflow run retries", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
