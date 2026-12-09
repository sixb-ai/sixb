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
  // Each batch is announced once it committed: the third waits here, before it starts.
  const emit = host.events.emit.bind(host.events)
  let batches = 0
  host.events.emit = async (input, options) => {
    const children = input.events.filter(
      (event) => event.type === "workflow.run.queued" && "parentRunId" in event.payload
    )
    if (children.length > 0 && ++batches === 2) {
      console.log("dispatching")
      await new Promise(() => {})
    }
    return emit(input, options)
  }
  await sixb.workflows.requestById({
    workflowId: classifyHistory.id,
    runId,
    input: { count: 1_000 },
  })
}

await new WorkflowWorker(host).start()
