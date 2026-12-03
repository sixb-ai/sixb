import { InMemoryBlobStorage } from "../src"
import { runBlobBranchesContractSuite, runBlobStorageContractSuite } from "../src/testing"

runBlobStorageContractSuite("InMemoryBlobStorage contract", {
  createStorage: () => new InMemoryBlobStorage(),
})

runBlobBranchesContractSuite("InMemoryBlobStorage branches contract", {
  createStorage: () => new InMemoryBlobStorage(),
})
