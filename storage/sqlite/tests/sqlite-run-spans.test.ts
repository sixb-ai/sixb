import { runRunSpanStorageContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runRunSpanStorageContractSuite("SqliteStorage", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
