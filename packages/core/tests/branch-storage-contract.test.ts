import { InMemoryHostedBranchStorage } from "../src/storage/branches"
import { runHostedBranchStorageContractSuite } from "../src/testing"

runHostedBranchStorageContractSuite("InMemoryHostedBranchStorage", {
  createStorage: () => new InMemoryHostedBranchStorage(),
})
