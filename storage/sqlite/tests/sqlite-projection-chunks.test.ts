import { runProjectionChunksContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runProjectionChunksContractSuite("SQLite", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
