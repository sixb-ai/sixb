import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../../../../workflow-worker/src"
import { classifyThread, createProjectHost, provider } from "./project"

// A worker process whose classifier fails once, then never answers the second attempt: the test
// kills the process there, in the middle of that attempt.

const [connectionString, schemaName, runId] = process.argv.slice(2)
if (!connectionString || !schemaName || !runId) {
  throw new Error("[Test] Usage: classify-and-hang.ts <connection-string> <schema> <run-id>")
}

provider.failuresLeft = 1
provider.hangOnAttempt = 2

const { host } = createProjectHost({ connectionString, schemaName })

await createTestSixb(host).workflows.requestById({
  workflowId: classifyThread.id,
  runId,
  input: { thread: { objectTypeId: "EmailThread", primaryId: "thread-417" } },
})

await new WorkflowWorker(host).start()
