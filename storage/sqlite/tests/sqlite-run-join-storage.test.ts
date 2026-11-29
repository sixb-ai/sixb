import { runRunJoinStorageContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runRunJoinStorageContractSuite("SqliteStorage", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})
