import { describe, expect, test } from "bun:test"
import { defineWorkflow, defineWorkflowStep, WorkflowValidationError } from "@sixb/core"
import { WorkflowRunError } from "@sixb/core/storage"
import { workflowNodeFailure } from "../src/execution/node-failure"

// What a node's failure keeps of the error that ended it, as `details.reason`: whoever reads the
// run sees why the node failed, beside the public message.

const classifyOne = defineWorkflowStep("classify-one")
  .input({ thread: "string" })
  .output({ kind: "string" })
  .run(() => ({ kind: "other" }))

const classifyThread = defineWorkflow("classify-thread")
  .input({ thread: "string" })
  .then(classifyOne)

const listThreads = defineWorkflowStep("list-threads")
  .input({})
  .output({ ids: { type: "array", items: "string" } })
  .run(() => ({ ids: ["t0"] }))

const classifyHistory = defineWorkflow("classify-history")
  .input({})
  .then(listThreads)
  .forEach(classifyThread, ({ steps }) => steps.listThreads.ids.map((thread) => ({ thread })))

const forEachNode = classifyHistory.nodes[1]
if (!forEachNode) throw new Error("[Test] The pass has no .forEach() node.")

const context = {
  workflow: classifyHistory,
  job: {
    id: "backfill",
    workflowId: classifyHistory.id,
    execution: { token: "backfill", queueLeaseExpiresAt: new Date("2100-01-01T00:00:00.000Z") },
  },
}

describe("a node's failure", () => {
  // Removal proof: keep the reason for steps only in node-failure.ts, as before; this has none.
  test("keeps what an error nobody expected said, in any node", () => {
    const failure = workflowNodeFailure(
      new WorkflowRunError("[SixbPg] The store refused the batch.\nDETAIL: a second line"),
      { node: forEachNode, context, nodeRunId: "backfill:node:1" }
    )

    expect(failure).toMatchObject({
      code: "workflow.node_failed",
      details: { nodeId: "classify-thread", reason: "[SixbPg] The store refused the batch." },
    })
  })

  test("leaves out what a validation error said outside a step: it may quote the value", () => {
    const failure = workflowNodeFailure(
      new WorkflowValidationError("[Sixb] Item 3 'ACME-42' is not a thread."),
      { node: forEachNode, context }
    )

    expect(failure).toMatchObject({ code: "workflow.node_failed" })
    expect(failure).not.toMatchObject({ details: { reason: expect.anything() } })
  })
})
