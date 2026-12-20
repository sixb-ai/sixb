import { setSystemTime } from "bun:test"
import { InMemoryStorage } from "../src/storage"
import { runEventLogStorageContractSuite } from "../src/testing"

runEventLogStorageContractSuite("InMemoryStorage", {
  createStorage: () => new InMemoryStorage(),
  cleanup: () => {
    setSystemTime()
  },
  elapse: (_storage, ms) => {
    setSystemTime(Date.now() + ms)
  },
})
