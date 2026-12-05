import { runWorkflowRunStorageContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runWorkflowRunStorageContractSuite("SqliteStorage workflow runs", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
