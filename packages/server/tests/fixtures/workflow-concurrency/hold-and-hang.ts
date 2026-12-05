import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../../../../workflow-worker/src"
import { classifyThread, createProjectHost, holdThread, onHeld, thread } from "./project"

// A worker process that starts classifying a thread and never finishes: it holds the thread's key
// when the test kills it.

const [connectionString, schemaName, runId, threadId] = process.argv.slice(2)
if (!connectionString || !schemaName || !runId || !threadId) {
  throw new Error("[Test] Usage: hold-and-hang.ts <connection-string> <schema> <run-id> <thread>")
}

const { host } = createProjectHost({ connectionString, schemaName })

holdThread(threadId)
onHeld.started = () => console.log("holding")

await createTestSixb(host).workflows.requestById({
  workflowId: classifyThread.id,
  runId,
  input: thread(threadId),
})

await new WorkflowWorker(host).start()
