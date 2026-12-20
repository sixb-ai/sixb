import { InMemoryStorage } from "../src"
import { runProjectionChunksContractSuite } from "../src/testing"

runProjectionChunksContractSuite("in-memory", {
  createStorage: () => new InMemoryStorage(),
})
