import { describe, expect, test } from "bun:test"
import { defineAgentStep, defineWorkflow, defineWorkflowStep } from "@sixb/core"
import { planWorkflowRunRetry } from "@sixb/core/internal/workflows"
import type { WorkflowNodeRunRecord, WorkflowRunRecord } from "@sixb/core/storage"

const startedAt = new Date("2026-11-29T09:00:00.000Z")

const load = defineWorkflowStep("load")
  .input({})
  .output({ subject: "string" })
  .run(() => ({
    subject: "Invoice 417",
  }))
const classify = defineWorkflowStep("classify")
  .input({ subject: "string" })
  .output({ kind: "string" })
  .run(() => ({ kind: "invoice" }))
const summarize = defineAgentStep("summarize", { instructions: "Summarize the thread." })
  .input({ subject: "string" })
  .output({ summary: "string" })
  .prompt(({ input }) => input.subject)

const classifyEmail = defineWorkflow("classify-email").input({}).then(load).then(classify)

const failed: WorkflowRunRecord = {
  id: "run-1",
  projectId: "mailroom",
  executionId: "exec-1",
  workflowId: "classify-email",
  status: "failed",
  input: {},
  startedAt,
  attempt: 1,
}

function nodeRun(
  index: number,
  status: WorkflowNodeRunRecord["status"],
  node: {
    readonly type: WorkflowNodeRunRecord["nodeType"]
    readonly id: string
    readonly key: string
  }
): WorkflowNodeRunRecord {
  return {
    id: `run-1:node:${index}`,
    projectId: "mailroom",
    workflowRunId: "run-1",
    workflowId: "classify-email",
    nodeIndex: index,
    nodeType: node.type,
    nodeId: node.id,
    nodeKey: node.key,
    status,
    input: {},
    startedAt,
    attempt: 1,
  }
}

const loaded = nodeRun(0, "succeeded", { type: "step", id: "load", key: "load" })
const classifyFailed = nodeRun(1, "failed", { type: "step", id: "classify", key: "classify" })

describe("planWorkflowRunRetry", () => {
  test("restarts at the node that failed", () => {
    const plan = planWorkflowRunRetry({
      run: failed,
      workflow: classifyEmail,
      nodeRuns: [loaded, classifyFailed],
      activeChildren: 0,
    })
    expect(plan).toEqual({
      retryable: true,
      nodeIndex: 1,
      node: { type: "step", id: "classify", key: "classify" },
    })
  })

  test("restarts at the next node when the run failed before starting it", () => {
    const plan = planWorkflowRunRetry({
      run: failed,
      workflow: classifyEmail,
      nodeRuns: [loaded],
      activeChildren: 0,
    })
    expect(plan).toMatchObject({ retryable: true, nodeIndex: 1, node: { id: "classify" } })
  })

  test("refuses, with a reason, what it can't restart", () => {
    const base = { run: failed, workflow: classifyEmail, nodeRuns: [loaded], activeChildren: 0 }
    const reasons = [
      planWorkflowRunRetry({ ...base, run: { ...failed, status: "succeeded" } }),
      planWorkflowRunRetry({ ...base, workflow: null }),
      planWorkflowRunRetry({
        ...base,
        // The deploy moved the step the run already ran.
        workflow: defineWorkflow("classify-email")
          .input({})
          .then(classify, () => ({ subject: "Invoice 417" }))
          .then(load),
      }),
      planWorkflowRunRetry({
        ...base,
        workflow: defineWorkflow("classify-email").input({}).then(load).then(summarize),
        nodeRuns: [
          loaded,
          nodeRun(1, "failed", { type: "agent", id: "summarize", key: "summarize" }),
        ],
      }),
      planWorkflowRunRetry({ ...base, activeChildren: 2 }),
      planWorkflowRunRetry({ ...base, run: { ...failed, parentRunId: "history" } }),
      planWorkflowRunRetry({
        ...base,
        run: { ...failed, parentRunId: "history", parentNodeRunId: "history:node:1" },
        parent: { ...failed, id: "history", status: "failed" },
        parentNode: null,
      }),
      planWorkflowRunRetry({
        ...base,
        run: { ...failed, parentRunId: "history", parentNodeRunId: "history:node:1" },
        parent: { ...failed, id: "history", status: "running" },
        parentNode: { ...classifyFailed, id: "history:node:1", status: "running" },
        siblingsActive: 0,
      }),
    ].map((plan) => (plan.retryable ? "retryable" : plan.reason))

    expect(reasons).toEqual([
      "not_failed",
      "workflow_removed",
      "workflow_changed",
      "agent_step",
      "children_active",
      "replaced",
      "parent_ended",
      "parent_busy",
    ])
  })

  test("a child whose parent still waits on its node restarts", () => {
    const plan = planWorkflowRunRetry({
      run: { ...failed, parentRunId: "history", parentNodeRunId: "history:node:1" },
      workflow: classifyEmail,
      nodeRuns: [loaded, classifyFailed],
      parent: { ...failed, id: "history", status: "waiting" },
      parentNode: { ...classifyFailed, id: "history:node:1", status: "waiting" },
      activeChildren: 0,
    })
    expect(plan).toMatchObject({ retryable: true, nodeIndex: 1 })
  })
})
