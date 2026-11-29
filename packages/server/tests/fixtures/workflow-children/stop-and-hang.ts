import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../../../../workflow-worker/src"
import { createProjectHost, holdThread, onHeld, routeThread, thread } from "./project"

// A worker process that the test kills at a point it names:
// - `child`: a route's child has started classifying its thread, and never finishes.

const [connectionString, schemaName, runId, point] = process.argv.slice(2)
if (!connectionString || !schemaName || !runId || point !== "child") {
  throw new Error("[Test] Usage: stop-and-hang.ts <connection-string> <schema> <run-id> <point>")
}

const { host } = createProjectHost({ connectionString, schemaName })
const sixb = createTestSixb(host)

holdThread("t7")
onHeld.started = () => console.log("holding")
await sixb.workflows.requestById({ workflowId: routeThread.id, runId, input: thread("t7") })

await new WorkflowWorker(host).start()
