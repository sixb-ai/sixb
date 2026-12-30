import { InMemoryStorage } from "../src"
import { runRunSpanStorageContractSuite } from "../src/testing"

runRunSpanStorageContractSuite("InMemoryStorage", {
  createStorage: () => new InMemoryStorage(),
})
