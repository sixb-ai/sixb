import { InMemoryStorage } from "@sixb/core"
import { runWorkflowNodeAttemptsContractSuite } from "../src/testing"

runWorkflowNodeAttemptsContractSuite("InMemoryStorage workflow node attempts", {
  createStorage: () => new InMemoryStorage(),
})
