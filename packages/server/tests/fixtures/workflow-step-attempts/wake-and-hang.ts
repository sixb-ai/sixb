import { createTestSixb } from "@sixb/core/testing"
import { PgWorkflowNodeRunStorage } from "../../../../../storage/pg/src/pg-workflow-run-storage"
import { WorkflowWorker } from "../../../../workflow-worker/src"
import { createProjectHost, followUp } from "./project"

// A worker process that puts one follow-up to sleep for a second, wakes it, and stops as it ends
// the sleep: that write never returns, wherever the worker makes it. The test kills this process
// there, before the next node starts.

const [connectionString, schemaName, runId] = process.argv.slice(2)
if (!connectionString || !schemaName || !runId) {
  throw new Error("[Test] Usage: wake-and-hang.ts <connection-string> <schema> <run-id>")
}

const sleepNodeRunId = `${runId}:node:0`
const finish = PgWorkflowNodeRunStorage.prototype.finish
PgWorkflowNodeRunStorage.prototype.finish = function (input) {
  if (input.id !== sleepNodeRunId) return finish.call(this, input)

  console.log("waking")
  return new Promise<never>(() => {})
}

const { host } = createProjectHost({ connectionString, schemaName })

await createTestSixb(host).workflows.requestById({
  workflowId: followUp.id,
  runId,
  input: {
    thread: { objectTypeId: "EmailThread", primaryId: runId },
    followUpAt: new Date(Date.now() + 1_000).toISOString(),
  },
})

await new WorkflowWorker(host).start()
