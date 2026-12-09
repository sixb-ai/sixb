import { InMemoryStorage } from "@sixb/core"
import { runWorkflowRunStorageContractSuite } from "../src/testing"

runWorkflowRunStorageContractSuite("InMemoryStorage workflow runs", {
  createStorage: () => new InMemoryStorage(),
})
