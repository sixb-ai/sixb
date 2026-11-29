import { InMemoryStorage } from "@sixb/core"
import { runWorkflowRunConcurrencyContractSuite } from "../src/testing"

runWorkflowRunConcurrencyContractSuite("InMemoryStorage workflow run concurrency", {
  createStorage: () => new InMemoryStorage(),
})
