import { InMemoryStorage } from "@sixb/core"
import { runRunJoinStorageContractSuite } from "../src/testing"

runRunJoinStorageContractSuite("InMemoryStorage", {
  createStorage: () => new InMemoryStorage(),
})
