import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../../../../workflow-worker/src"
import {
  classifyHistory,
  createProjectHost,
  holdThread,
  onHeld,
  routeThread,
  thread,
} from "./project"

// A worker process that the test kills at a point it names:
// - `child`: a route's child has started classifying its thread, and never finishes;
// - `dispatch`: a history's forEach has queued its first 400 children, and never queues more.

const [connectionString, schemaName, runId, point] = process.argv.slice(2)
if (!connectionString || !schemaName || !runId || (point !== "child" && point !== "dispatch")) {
  throw new Error("[Test] Usage: stop-and-hang.ts <connection-string> <schema> <run-id> <point>")
}

const { host } = createProjectHost({ connectionString, schemaName })
const sixb = createTestSixb(host)

if (point === "child") {
  holdThread("t7")
  onHeld.started = () => console.log("holding")
  await sixb.workflows.requestById({ workflowId: routeThread.id, runId, input: thread("t7") })
} else {
  // Each batch commits in a transaction of its own: the second holds the worker once it committed.
  const transaction = host.storage.transaction.bind(host.storage)
  let batches = 0
  host.storage.transaction = async (run, options) => {
    const result = await transaction(run, options)
    if (isChildBatch(result) && ++batches === 2) {
      console.log("dispatching")
      await new Promise(() => {})
    }
    return result
  }
  await sixb.workflows.requestById({
    workflowId: classifyHistory.id,
    runId,
    input: { count: 1_000 },
  })
}

await new WorkflowWorker(host).start()

function isChildBatch(result: unknown): boolean {
  return Array.isArray(result) && result.length > 0 && result[0].parentRunId === runId
}
