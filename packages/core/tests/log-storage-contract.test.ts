import { setSystemTime } from "bun:test"
import { InMemoryStorage } from "../src/storage"
import { runLogStorageContractSuite } from "../src/testing"

runLogStorageContractSuite("InMemoryStorage", {
  createStorage: () => new InMemoryStorage(),
  cleanup: () => {
    setSystemTime()
  },
  elapse: (_storage, ms) => {
    setSystemTime(Date.now() + ms)
  },
})
