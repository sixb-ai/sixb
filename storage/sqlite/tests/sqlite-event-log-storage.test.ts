import { setSystemTime } from "bun:test"
import { runEventLogStorageContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runEventLogStorageContractSuite("SqliteStorage", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => {
    setSystemTime()
    storage.close()
  },
  elapse: (_storage, ms) => {
    setSystemTime(Date.now() + ms)
  },
})
