import { setSystemTime } from "bun:test"
import { runLogStorageContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runLogStorageContractSuite("SqliteStorage", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => {
    setSystemTime()
    storage.close()
  },
  elapse: (_storage, ms) => {
    setSystemTime(Date.now() + ms)
  },
})
