import { runConcurrentCommitsContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runConcurrentCommitsContractSuite("SQLite concurrent commits", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
