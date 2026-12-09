import { InMemoryStorage } from "@sixb/core"
import { runWorkflowRunShapeContractSuite } from "../src/testing"

runWorkflowRunShapeContractSuite("InMemoryStorage workflow run shapes", {
  createStorage: () => new InMemoryStorage(),
})
