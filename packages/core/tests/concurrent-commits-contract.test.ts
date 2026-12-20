import { InMemoryStorage } from "../src"
import { runConcurrentCommitsContractSuite } from "../src/testing"

runConcurrentCommitsContractSuite("in-memory concurrent commits", {
  createStorage: () => new InMemoryStorage(),
})
