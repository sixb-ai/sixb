import { InMemoryStorage } from "@sixb/core"
import { runWorkflowNodeConditionsContractSuite } from "../src/testing"

runWorkflowNodeConditionsContractSuite("InMemoryStorage workflow node conditions", {
  createStorage: () => new InMemoryStorage(),
})
