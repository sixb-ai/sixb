import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../../../../workflow-worker/src"
import { createProjectHost, mailroom, routeThread } from "./project"

// A worker process of v1 whose archiving never answers: the run of a quote skips the invoice, then
// hangs in `archive`, where the test kills the process.

const [connectionString, schemaName, runId] = process.argv.slice(2)
if (!connectionString || !schemaName || !runId) {
  throw new Error("[Test] Usage: skip-and-hang.ts <connection-string> <schema> <run-id>")
}

mailroom.hangOnArchive = true

const { host } = createProjectHost({ connectionString, schemaName, version: "v1" })

await createTestSixb(host).workflows.requestById({
  workflowId: routeThread().id,
  runId,
  input: { thread: { objectTypeId: "EmailThread", primaryId: runId } },
})

await new WorkflowWorker(host).start()
