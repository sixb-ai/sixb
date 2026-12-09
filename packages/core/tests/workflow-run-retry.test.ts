import { InMemoryStorage } from "@sixb/core"
import { runWorkflowRunRetryContractSuite } from "../src/testing"

runWorkflowRunRetryContractSuite("InMemoryStorage workflow run retries", {
  createStorage: () => new InMemoryStorage(),
})
