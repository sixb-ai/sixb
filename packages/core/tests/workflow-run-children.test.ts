import { InMemoryStorage } from "@sixb/core"
import { runWorkflowRunChildrenContractSuite } from "../src/testing"

runWorkflowRunChildrenContractSuite("InMemoryStorage workflow run children", {
  createStorage: () => new InMemoryStorage(),
})
