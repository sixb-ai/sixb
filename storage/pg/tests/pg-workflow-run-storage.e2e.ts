import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  type AgentRunFailureCode,
  isStorageSerializationFailure,
  type QueueWorkflowRunInput,
  type SixbFailure,
  WorkflowRunError,
  type WorkflowRunFailureCode,
} from "@sixb/core/storage"
import {
  claimTestWorkflowRun,
  createTestAgentExecution,
  createTestAutomaticWorkflowExecution,
  createTestWorkflowExecution,
  startTestWorkflowRun,
} from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createPgClient } from "../src/pg-client"
import { PgWorkflowRunStorage } from "../src/pg-workflow-run-storage"
import { createTestStorage, disposeTestStorage } from "./helpers"

function failure(
  message: string,
  code: WorkflowRunFailureCode = "internal.unexpected"
): SixbFailure<WorkflowRunFailureCode> {
  return {
    code,
    message,
    retryable: false,
    at: "2026-05-08T10:00:01.000Z",
    details: { workflowId: "reconcile-transaction" },
  }
}

function agentFailure(
  message: string,
  code: AgentRunFailureCode = "internal.unexpected"
): SixbFailure<AgentRunFailureCode> {
  return { code, message, retryable: false, at: "2026-05-08T10:00:01.000Z" }
}

describe("PgWorkflowRunStorage", () => {
  let root: PostgresStorage
  let storage: ReturnType<typeof createWorkflowRunStorage>

  beforeEach(async () => {
    ;({ storage: root } = await createTestStorage())
    storage = createWorkflowRunStorage(root)
  })

  afterEach(async () => {
    await disposeTestStorage(root)
  })

  test("starts and finishes workflow runs with JSON input", async () => {
    const started = await storage.workflowRuns.start({
      id: "wf-run-1",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: {
        transaction: { objectTypeId: "Transaction", primaryId: "txn_123" },
      },
    })

    const finishedAt = new Date(started.startedAt.getTime() + 4_500)
    const finished = await storage.workflowRuns.finish({
      id: "wf-run-1",
      projectId: "my-app",
      status: "succeeded",
      output: { reconciled: true },
      finishedAt,
    })

    const stored = await storage.workflowRuns.getById({
      projectId: "my-app",
      id: "wf-run-1",
    })

    expect(finished.status).toBe("succeeded")
    expect(finished.output).toEqual({ reconciled: true })
    expect(finished.error).toBeUndefined()
    expect(stored?.input).toEqual({
      transaction: { objectTypeId: "Transaction", primaryId: "txn_123" },
    })
    expect(stored?.startedAt.toISOString()).toBe(started.startedAt.toISOString())
    expect(stored?.finishedAt?.toISOString()).toBe(finishedAt.toISOString())
  })

  test("requires a queued run linked to its matching workflow execution", async () => {
    const executionId = await createTestWorkflowExecution(root.executions, {
      projectId: "my-app",
      workflowId: "other-workflow",
      runId: "wf-run-mismatched",
    })
    await expect(
      PgWorkflowRunStorage.prototype.queue.call(root.workflowRuns, {
        id: "wf-run-mismatched",
        projectId: "my-app",
        executionId,
        workflowId: "reconcile-transaction",
        input: {},
        requesterGroupIds: [],
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    const automaticExecutionId = await createTestAutomaticWorkflowExecution(root.executions, {
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      runId: "wf-run-automatic",
      source: { type: "event", eventId: "source-event-1" },
    })
    await expect(
      PgWorkflowRunStorage.prototype.queue.call(root.workflowRuns, {
        id: "wf-run-automatic",
        projectId: "my-app",
        executionId: automaticExecutionId,
        workflowId: "reconcile-transaction",
        input: {},
        requesterGroupIds: [],
      })
    ).resolves.toMatchObject({ id: "wf-run-automatic", executionId: automaticExecutionId })
  })

  test("allows exactly one concurrent claim of a queued workflow run", async () => {
    await storage.workflowRuns.queue({
      id: "wf-run-claim",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: {},
    })

    const results = await Promise.allSettled([
      storage.workflowRuns.start({
        id: "wf-run-claim",
        projectId: "my-app",
        workflowId: "reconcile-transaction",
        input: {},
      }),
      storage.workflowRuns.start({
        id: "wf-run-claim",
        projectId: "my-app",
        workflowId: "reconcile-transaction",
        input: {},
      }),
    ])

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
    await expect(
      storage.workflowRuns.getById({ projectId: "my-app", id: "wf-run-claim" })
    ).resolves.toMatchObject({ status: "running" })
  })

  test("waits and resumes workflow and agent node runs", async () => {
    await storage.workflowRuns.start({
      id: "wf-run-waiting",
      projectId: "my-app",
      workflowId: "review-workflow",
      input: { draftId: "draft-1" },
    })
    await storage.workflowRuns.nodes.start({
      id: "node-waiting",
      projectId: "my-app",
      workflowRunId: "wf-run-waiting",
      workflowId: "review-workflow",
      nodeIndex: 0,
      nodeType: "agent",
      nodeId: "review-draft",
      nodeKey: "reviewDraft",
      input: { draftId: "draft-1" },
    })

    const { node: waitingNode, run: waitingRun } = await storage.workflowRuns.park({
      id: "wf-run-waiting",
      projectId: "my-app",
      nodeRunId: "node-waiting",
      reason: "agent",
    })

    expect(waitingNode.status).toBe("waiting")
    expect(waitingRun.status).toBe("waiting")
    await expect(
      storage.workflowRuns.finish({
        id: "wf-run-waiting",
        projectId: "my-app",
        status: "succeeded",
        output: { decision: "approve" },
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    const { run: resumedRun } = await storage.workflowRuns.resume({
      id: "wf-run-waiting",
      projectId: "my-app",
    })
    const finishedNode = await storage.workflowRuns.nodes.finish({
      id: "node-waiting",
      projectId: "my-app",
      status: "succeeded",
      output: { decision: "approve" },
    })
    const finishedRun = await storage.workflowRuns.finish({
      id: "wf-run-waiting",
      projectId: "my-app",
      status: "succeeded",
      output: { decision: "approve" },
    })

    expect(resumedRun.status).toBe("running")
    expect(finishedNode.output).toEqual({ decision: "approve" })
    expect(finishedRun.status).toBe("succeeded")
  })

  test("stores failures and supports filtered workflow run paging", async () => {
    await storage.workflowRuns.start({
      id: "run-1",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_1" },
    })
    await storage.workflowRuns.finish({
      id: "run-1",
      projectId: "my-app",
      status: "failed",
      error: failure("No invoice candidate"),
    })

    await storage.workflowRuns.start({
      id: "run-2",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_2" },
    })
    await storage.workflowRuns.finish({
      id: "run-2",
      projectId: "my-app",
      status: "succeeded",
      output: { transactionId: "txn_2" },
    })

    await storage.workflowRuns.start({
      id: "run-3",
      projectId: "my-app",
      workflowId: "review-transaction",
      input: { transactionId: "txn_3" },
    })

    const page = await storage.workflowRuns.list({
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      statuses: ["running", "succeeded"],
      startedAfter: new Date("2026-05-08T10:30:00.000Z"),
      limit: 1,
      offset: 0,
    })

    expect(page.total).toBe(1)
    expect(page.hasMore).toBe(false)
    expect(page.runs.map((run) => run.id)).toEqual(["run-2"])

    const empty = await storage.workflowRuns.list({
      projectId: "my-app",
      statuses: [],
    })
    expect(empty).toEqual({
      runs: [],
      hasMore: false,
      total: 0,
    })

    const failed = await storage.workflowRuns.getById({
      projectId: "my-app",
      id: "run-1",
    })
    expect(failed?.error).toEqual(failure("No invoice candidate"))
  })

  test("lists the latest run for multiple workflow ids", async () => {
    await storage.workflowRuns.start({
      id: "run-reconcile-a",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_1" },
    })
    await storage.workflowRuns.start({
      id: "run-reconcile-z",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_2" },
    })
    await storage.workflowRuns.start({
      id: "run-review",
      projectId: "my-app",
      workflowId: "review-transaction",
      input: { transactionId: "txn_3" },
    })
    await storage.workflowRuns.start({
      id: "run-other-project",
      projectId: "other-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_4" },
    })

    const latest = await storage.workflowRuns.listLatestByWorkflowIds({
      projectId: "my-app",
      workflowIds: ["review-transaction", "missing", "reconcile-transaction"],
    })

    expect(latest.runs.map((run) => run.id)).toEqual(["run-review", "run-reconcile-z"])
  })

  test("reads the runs of several executions at once", async () => {
    const run = (id: string) =>
      storage.workflowRuns.start({
        id,
        projectId: "my-app",
        workflowId: "reconcile-transaction",
        input: { transactionId: id },
      })
    const first = await run("run-first")
    const second = await run("run-second")

    const runs = await storage.workflowRuns.getByExecutionIds({
      projectId: "my-app",
      executionIds: [second.executionId, "missing", first.executionId, second.executionId],
    })
    expect(runs).toEqual([second, first])

    await expect(
      storage.workflowRuns.getByExecutionIds({
        projectId: "other-app",
        executionIds: [first.executionId],
      })
    ).resolves.toEqual([])
  })

  test("starts and finishes node runs with JSON input and output", async () => {
    await storage.workflowRuns.start({
      id: "wf-run-1",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_123" },
    })

    await storage.workflowRuns.nodes.start({
      id: "node-1",
      projectId: "my-app",
      workflowRunId: "wf-run-1",
      workflowId: "reconcile-transaction",
      nodeIndex: 0,
      nodeType: "step",
      nodeId: "find-best-invoice",
      nodeKey: "find-best-invoice",
      input: { transactionId: "txn_123" },
      startedAt: new Date("2026-05-08T10:00:00.000Z"),
    })

    const finished = await storage.workflowRuns.nodes.finish({
      id: "node-1",
      projectId: "my-app",
      status: "succeeded",
      finishedAt: new Date("2026-05-08T10:00:01.200Z"),
      output: {
        invoiceId: "invoice_123",
        confidence: 0.98,
      },
    })

    const nodes = await storage.workflowRuns.nodes.list({
      projectId: "my-app",
      workflowRunId: "wf-run-1",
    })

    expect(finished).toMatchObject({
      status: "succeeded",
      input: {
        transactionId: "txn_123",
      },
      output: {
        invoiceId: "invoice_123",
        confidence: 0.98,
      },
    })
    expect(nodes.total).toBe(1)
    expect(nodes.nodes.map((node) => node.id)).toEqual(["node-1"])
  })

  test("stores failed node runs and supports filtered node paging", async () => {
    await storage.workflowRuns.start({
      id: "wf-run-1",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_123" },
    })

    await storage.workflowRuns.nodes.start({
      id: "node-1",
      projectId: "my-app",
      workflowRunId: "wf-run-1",
      workflowId: "reconcile-transaction",
      nodeIndex: 0,
      nodeType: "step",
      nodeId: "find-best-invoice",
      nodeKey: "find-best-invoice",
      input: {},
      startedAt: new Date("2026-05-08T10:00:00.000Z"),
    })
    await storage.workflowRuns.nodes.finish({
      id: "node-1",
      projectId: "my-app",
      status: "failed",
      error: failure("No match"),
    })

    await storage.workflowRuns.nodes.start({
      id: "node-2",
      projectId: "my-app",
      workflowRunId: "wf-run-1",
      workflowId: "reconcile-transaction",
      nodeIndex: 1,
      nodeType: "action",
      nodeId: "request-review",
      nodeKey: "request-review",
      input: {},
      startedAt: new Date("2026-05-08T11:00:00.000Z"),
    })
    await storage.workflowRuns.nodes.finish({
      id: "node-2",
      projectId: "my-app",
      status: "succeeded",
      output: {},
    })

    await storage.workflowRuns.nodes.start({
      id: "node-3",
      projectId: "my-app",
      workflowRunId: "wf-run-1",
      workflowId: "reconcile-transaction",
      nodeIndex: 2,
      nodeType: "step",
      nodeId: "summarize",
      nodeKey: "summarize",
      input: {},
      startedAt: new Date("2026-05-08T12:00:00.000Z"),
    })

    const page = await storage.workflowRuns.nodes.list({
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      statuses: ["running", "succeeded"],
      startedAfter: new Date("2026-05-08T10:30:00.000Z"),
      limit: 1,
      offset: 1,
    })

    expect(page.total).toBe(2)
    expect(page.hasMore).toBe(false)
    expect(page.nodes.map((node) => node.id)).toEqual(["node-2"])

    const failedNodes = await storage.workflowRuns.nodes.list({
      projectId: "my-app",
      statuses: ["failed"],
    })
    expect(failedNodes.nodes[0]?.output).toBeUndefined()
    expect(failedNodes.nodes[0]?.error).toEqual(failure("No match"))
  })

  test("rejects invalid workflow and node run lifecycle transitions", async () => {
    await storage.workflowRuns.start({
      id: "wf-run-1",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: {},
    })

    await expect(
      storage.workflowRuns.finish({
        id: "missing",
        projectId: "my-app",
        status: "failed",
        error: failure("boom"),
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    await expect(
      storage.workflowRuns.nodes.start({
        id: "bad-index",
        projectId: "my-app",
        workflowRunId: "wf-run-1",
        workflowId: "reconcile-transaction",
        nodeIndex: 1.5,
        nodeType: "step",
        nodeId: "bad-index",
        nodeKey: "bad-index",
        input: {},
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    await expect(
      storage.workflowRuns.nodes.start({
        id: "wrong-workflow",
        projectId: "my-app",
        workflowRunId: "wf-run-1",
        workflowId: "other-workflow",
        nodeIndex: 0,
        nodeType: "step",
        nodeId: "wrong-workflow",
        nodeKey: "wrong-workflow",
        input: {},
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    await storage.workflowRuns.nodes.start({
      id: "node-1",
      projectId: "my-app",
      workflowRunId: "wf-run-1",
      workflowId: "reconcile-transaction",
      nodeIndex: 0,
      nodeType: "step",
      nodeId: "find-best-invoice",
      nodeKey: "find-best-invoice",
      input: {},
    })

    await expect(
      storage.workflowRuns.nodes.start({
        id: "node-1",
        projectId: "my-app",
        workflowRunId: "wf-run-1",
        workflowId: "reconcile-transaction",
        nodeIndex: 1,
        nodeType: "step",
        nodeId: "duplicate",
        nodeKey: "duplicate",
        input: {},
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    await storage.workflowRuns.nodes.finish({
      id: "node-1",
      projectId: "my-app",
      status: "cancelled",
      error: failure("Stopped", "runtime.cancelled"),
    })

    await expect(
      storage.workflowRuns.nodes.finish({
        id: "node-1",
        projectId: "my-app",
        status: "failed",
        error: failure("Too late"),
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    await storage.workflowRuns.finish({
      id: "wf-run-1",
      projectId: "my-app",
      status: "cancelled",
      error: failure("Stopped", "runtime.cancelled"),
    })

    await expect(
      storage.workflowRuns.nodes.start({
        id: "too-late",
        projectId: "my-app",
        workflowRunId: "wf-run-1",
        workflowId: "reconcile-transaction",
        nodeIndex: 2,
        nodeType: "step",
        nodeId: "too-late",
        nodeKey: "too-late",
        input: {},
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    await expect(
      storage.workflowRuns.finish({
        id: "wf-run-1",
        projectId: "my-app",
        status: "failed",
        error: failure("Too late"),
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)
  })

  test("fences stale workflow work after a reclaim", async () => {
    await storage.workflowRuns.queue({
      id: "wf-run-fenced",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: {},
    })
    const first = await claimTestWorkflowRun(storage.workflowRuns, {
      projectId: "my-app",
      id: "wf-run-fenced",
    })
    await storage.workflowRuns.nodes.start({
      id: "wf-run-fenced:node:0",
      projectId: "my-app",
      workflowRunId: "wf-run-fenced",
      workflowId: "reconcile-transaction",
      nodeIndex: 0,
      nodeType: "step",
      nodeId: "resolve",
      nodeKey: "resolve",
      input: {},
      executionToken: first.execution.token,
    })

    await storage.workflowRuns.handBack({
      projectId: "my-app",
      id: "wf-run-fenced",
      executionToken: first.execution.token,
      spentAttempt: true,
    })
    const second = await claimTestWorkflowRun(storage.workflowRuns, {
      projectId: "my-app",
      id: "wf-run-fenced",
    })
    expect(second.run.attempt).toBe(2)
    await expect(
      storage.workflowRuns.nodes.finish({
        id: "wf-run-fenced:node:0",
        projectId: "my-app",
        status: "succeeded",
        output: {},
        executionToken: first.execution.token,
      })
    ).rejects.toThrow("Execution token is no longer current")
    await storage.workflowRuns.nodes.finish({
      id: "wf-run-fenced:node:0",
      projectId: "my-app",
      status: "succeeded",
      output: {},
      executionToken: second.execution.token,
    })
  })

  test("stores and cancels agent workflow node execution metadata", async () => {
    await storage.workflowRuns.start({
      id: "wf-run-agent",
      projectId: "my-app",
      workflowId: "agent-workflow",
      input: {},
    })
    await storage.workflowRuns.nodes.start({
      id: "wf-run-agent:node:0",
      projectId: "my-app",
      workflowRunId: "wf-run-agent",
      workflowId: "agent-workflow",
      nodeIndex: 0,
      nodeType: "agent",
      nodeId: "resolver",
      nodeKey: "resolver",
      input: { transcriptId: "tr_1" },
    })
    const workflowRun = await storage.workflowRuns.getById({
      projectId: "my-app",
      id: "wf-run-agent",
    })
    if (!workflowRun) throw new Error("Expected workflow run.")
    const wrongExecutionId = await createTestAgentExecution(root, {
      projectId: "my-app",
      actorId: "resolver-agent",
      runId: "wf-run-agent:node:0",
      executionId: "test_agent_execution:wrong-parent",
      sourceExecutionId: "unrelated-workflow-execution",
    })
    await expect(
      storage.workflowRuns.agentNodes.create({
        projectId: "my-app",
        nodeRunId: "wf-run-agent:node:0",
        executionId: wrongExecutionId,
        actorId: "resolver-agent",
        prompt: "Resolve tr_1.",
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)
    const executionId = await createTestAgentExecution(root, {
      projectId: "my-app",
      actorId: "resolver-agent",
      runId: "wf-run-agent:node:0",
      sourceExecutionId: workflowRun.executionId,
    })
    await storage.workflowRuns.agentNodes.create({
      projectId: "my-app",
      nodeRunId: "wf-run-agent:node:0",
      executionId,
      actorId: "resolver-agent",
      prompt: "Resolve tr_1.",
    })
    const taken = await storage.workflowRuns.agentNodes.claimNext({ projectId: "my-app" })
    const running = taken?.run
    if (!running) throw new Error("Expected the agent node to be claimed.")
    expect(running).toMatchObject({ status: "running", attempt: 1 })
    await expect(
      storage.workflowRuns.agentNodes.finish({
        projectId: "my-app",
        nodeRunId: running.nodeRunId,
        executionToken: "stale-agent-exec",
        status: "succeeded",
      })
    ).rejects.toThrow("Execution token is no longer current")

    const cancelled = await storage.workflowRuns.agentNodes.cancel({
      projectId: "my-app",
      nodeRunId: running.nodeRunId,
      error: agentFailure("Workflow cancelled.", "runtime.cancelled"),
    })
    expect(cancelled).toMatchObject({
      status: "cancelled",
      error: agentFailure("Workflow cancelled.", "runtime.cancelled"),
      prompt: "Resolve tr_1.",
    })
    expect(cancelled.execution).toBeUndefined()
  })

  // Removal proof: write the trace with JSON.stringify; jsonb refuses the NUL a command printed, and
  // the step fails after its work was done.
  test("keeps the trace of an agent step that read a NUL", async () => {
    const node = { projectId: "my-app", nodeRunId: "wf-run-nul:node:0" }
    const { executionId: sourceExecutionId } = await storage.workflowRuns.start({
      id: "wf-run-nul",
      projectId: node.projectId,
      workflowId: "agent-workflow",
      input: {},
    })
    await storage.workflowRuns.nodes.start({
      id: node.nodeRunId,
      projectId: node.projectId,
      workflowRunId: "wf-run-nul",
      workflowId: "agent-workflow",
      nodeIndex: 0,
      nodeType: "agent",
      nodeId: "resolver",
      nodeKey: "resolver",
      input: {},
    })
    const executionId = await createTestAgentExecution(root, {
      projectId: node.projectId,
      actorId: "resolver-agent",
      runId: node.nodeRunId,
      sourceExecutionId,
    })
    await storage.workflowRuns.agentNodes.create({
      ...node,
      executionId,
      actorId: "resolver-agent",
      prompt: "Read it.",
    })
    const taken = await storage.workflowRuns.agentNodes.claimNext({ projectId: node.projectId })
    if (!taken?.run.execution) throw new Error("Expected the agent node to be claimed.")

    const finished = await storage.workflowRuns.agentNodes.finish({
      ...node,
      executionToken: taken.run.execution.token,
      status: "succeeded",
      trace: [{ type: "text", text: "a\u0000b" }],
    })
    expect(finished.trace).toEqual([{ type: "text", text: "a\ufffdb" }])
  })
})

type TestQueueWorkflowRunInput = Omit<QueueWorkflowRunInput, "executionId"> & {
  readonly executionId?: string
}

type TestStartWorkflowRunInput = {
  readonly id: string
  readonly projectId: string
  readonly workflowId?: string
  readonly input?: QueueWorkflowRunInput["input"]
}

function createWorkflowRunStorage(root: PostgresStorage) {
  const workflowRuns = root.workflowRuns
  const queue = workflowRuns.queue.bind(workflowRuns)
  const start = (input: { readonly projectId: string; readonly id: string }) =>
    startTestWorkflowRun(workflowRuns, input)
  const queueFixture = async (input: TestQueueWorkflowRunInput) => {
    const executionId = await createTestWorkflowExecution(root.executions, {
      projectId: input.projectId,
      workflowId: input.workflowId,
      runId: input.id,
      ...(input.executionId === undefined ? {} : { executionId: input.executionId }),
    })
    return queue({ ...input, executionId })
  }
  const testWorkflowRuns = Object.assign(workflowRuns, {
    queue: queueFixture,
    start: async (input: TestStartWorkflowRunInput) => {
      const existing = await workflowRuns.getById({ projectId: input.projectId, id: input.id })
      if (!existing && input.workflowId && input.input) {
        await queueFixture({
          id: input.id,
          projectId: input.projectId,
          workflowId: input.workflowId,
          input: input.input,
        })
      }
      return start({ id: input.id, projectId: input.projectId })
    },
  })
  return Object.assign(root, { workflowRuns: testWorkflowRuns })
}

describe("PgWorkflowRunStorage cancel", () => {
  // Before the fix the cancel locked the run, then its nodes, while a worker finishing a node locks
  // it, then the run: PostgreSQL ended one of them with `deadlock detected`. Reproduce by moving the
  // node `SELECT ... FOR UPDATE` in `cancel` after `lockWorkflowRun`.
  test("locks the nodes before the run, as a worker finishing a node does", async () => {
    const { storage, connectionString, schemaName } = await createTestStorage()
    const sql = createPgClient({ connectionString, schemaName, max: 2 })
    const projectId = "my-app"
    const runId = "wf-run-cancelled-mid-finish"
    const nodeRunId = `${runId}:node:0`

    try {
      const executionId = await createTestWorkflowExecution(storage.executions, {
        projectId,
        workflowId: "review-workflow",
        runId,
      })
      await storage.workflowRuns.queue({
        id: runId,
        projectId,
        executionId,
        workflowId: "review-workflow",
        input: {},
      })
      const { execution } = await claimTestWorkflowRun(storage.workflowRuns, {
        projectId,
        id: runId,
      })
      await storage.workflowRuns.nodes.start({
        id: nodeRunId,
        projectId,
        workflowRunId: runId,
        workflowId: "review-workflow",
        nodeIndex: 0,
        nodeType: "step",
        nodeId: "review",
        nodeKey: "review",
        input: {},
        executionToken: execution.token,
      })

      // The worker's finish has its node, and is about to take the run.
      const worker = await sql.reserve()
      await worker.unsafe("BEGIN")
      await worker.unsafe("SELECT id FROM workflow_node_runs WHERE id = $1 FOR UPDATE", [nodeRunId])

      const cancelling = storage.workflowRuns.cancel({ projectId, id: runId })
      await waitForLockWait(sql)

      await worker.unsafe("SET LOCAL lock_timeout = '3s'")
      const runLock = await worker
        .unsafe("SELECT id FROM workflow_runs WHERE id = $1 FOR UPDATE", [runId])
        .then(() => "taken")
        .catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
      await worker.unsafe("COMMIT")
      worker.release()

      const cancelled = await cancelling
      expect(runLock).toBe("taken")
      expect(cancelled.run.status).toBe("cancelled")
      expect(cancelled.nodes.map((node) => node.status)).toEqual(["cancelled"])
    } finally {
      await sql.end()
      await disposeTestStorage(storage)
    }
  })
})

describe("PgWorkflowRunStorage cancel of a run whose node starts meanwhile", () => {
  // Before the fix a node that started between the cancel's two locks was skipped, and stayed
  // running on the cancelled run: reproduce by dropping the first `assertCancelSawNodes` in
  // `cancel`, and the first cancel below succeeds with that node left running.
  test("refuses, so that the next try ends the node with the run", async () => {
    const { storage, connectionString, schemaName } = await createTestStorage()
    const sql = createPgClient({ connectionString, schemaName, max: 2 })
    const projectId = "my-app"
    const runId = "wf-run-node-starts-mid-cancel"

    try {
      const executionId = await createTestWorkflowExecution(storage.executions, {
        projectId,
        workflowId: "review-workflow",
        runId,
      })
      await storage.workflowRuns.queue({
        id: runId,
        projectId,
        executionId,
        workflowId: "review-workflow",
        input: {},
      })
      await claimTestWorkflowRun(storage.workflowRuns, { projectId, id: runId })

      // The worker's node start holds the run while it inserts the node.
      const worker = await sql.reserve()
      await worker.unsafe("BEGIN")
      await worker.unsafe("SELECT id FROM workflow_runs WHERE id = $1 FOR UPDATE", [runId])

      const cancelling = storage.workflowRuns
        .cancel({ projectId, id: runId })
        .catch((error: unknown) => error)
      await waitForLockWait(sql)

      await worker.unsafe(
        `INSERT INTO workflow_node_runs (project_id, id, workflow_run_id, workflow_id, node_index,
           node_type, node_id, node_key, status, input, started_at)
         VALUES ($1, $2, $3, 'review-workflow', 0, 'step', 'review', 'review', 'running', '{}', now())`,
        [projectId, `${runId}:node:0`, runId]
      )
      await worker.unsafe("COMMIT")
      worker.release()

      expect(isStorageSerializationFailure(await cancelling)).toBe(true)

      const cancelled = await storage.workflowRuns.cancel({ projectId, id: runId })
      expect(cancelled.run.status).toBe("cancelled")
      expect(cancelled.nodes.map((node) => `${node.id}:${node.status}`)).toEqual([
        `${runId}:node:0:cancelled`,
      ])
    } finally {
      await sql.end()
      await disposeTestStorage(storage)
    }
  })
})

describe("PgWorkflowRunStorage resume of a parked run", () => {
  // Before the fix the resume locked the run, then the worker moved its node on in the same
  // transaction, while a cancel locks the node, then the run: PostgreSQL ended one of them with
  // `deadlock detected`. Reproduce by dropping the node `SELECT ... FOR UPDATE` in `resume`.
  test("locks the node before the run, as a cancel does", async () => {
    const { storage, connectionString, schemaName } = await createTestStorage()
    const sql = createPgClient({ connectionString, schemaName, max: 2 })
    const projectId = "my-app"
    const runId = "wf-run-resumed-mid-cancel"
    const nodeRunId = `${runId}:node:0`

    try {
      const executionId = await createTestWorkflowExecution(storage.executions, {
        projectId,
        workflowId: "send-reminder",
        runId,
      })
      await storage.workflowRuns.queue({
        id: runId,
        projectId,
        executionId,
        workflowId: "send-reminder",
        input: {},
      })
      const later = new Date(Date.now() + 60_000)
      const { execution: parked } = await claimTestWorkflowRun(storage.workflowRuns, {
        projectId,
        id: runId,
      })
      await storage.workflowRuns.nodes.start({
        id: nodeRunId,
        projectId,
        workflowRunId: runId,
        workflowId: "send-reminder",
        nodeIndex: 0,
        nodeType: "step",
        nodeId: "send",
        nodeKey: "send",
        input: {},
        executionToken: parked.token,
      })
      await storage.workflowRuns.park({
        projectId,
        id: runId,
        nodeRunId,
        reason: "retry",
        wakeAt: new Date(),
        executionToken: parked.token,
      })

      // A cancel has the node, and is about to take the run.
      const cancel = await sql.reserve()
      await cancel.unsafe("BEGIN")
      await cancel.unsafe("SELECT id FROM workflow_node_runs WHERE id = $1 FOR UPDATE", [nodeRunId])

      // The worker's wake: the run, and its node, in one transaction.
      const execution = { token: "woken", leaseExpiresAt: later }
      const resuming = storage.transaction(async (tx) => {
        await tx.workflowRuns!.resume({ projectId, id: runId, nodeRunId, execution })
        return tx.workflowRuns!.nodes.resume({ projectId, id: nodeRunId, executionToken: "woken" })
      })
      await waitForLockWait(sql)

      await cancel.unsafe("SET LOCAL lock_timeout = '3s'")
      const runLock = await cancel
        .unsafe("SELECT id FROM workflow_runs WHERE id = $1 FOR UPDATE", [runId])
        .then(() => "taken")
        .catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
      await cancel.unsafe("COMMIT")
      cancel.release()

      const node = await resuming.catch((error: unknown) => error)
      expect(runLock).toBe("taken")
      expect(node).toMatchObject({ id: nodeRunId, status: "running" })
    } finally {
      await sql.end()
      await disposeTestStorage(storage)
    }
  })
})

describe("claiming from a backlog", () => {
  // Reproduce: in `claimNext`, read the head of every key first (`DISTINCT ON`) and count each one's
  // running runs, then order them. With no statistics yet, as after a burst, PostgreSQL 17 reads
  // every run for each key: 20 s a claim here, past this test's limit.
  test("a claim costs the same however many keys are queued behind it", async () => {
    const { storage, schemaName, connectionString } = await createTestStorage()
    const sql = createPgClient({ connectionString, schemaName, max: 1 })

    try {
      // Rows only: each run's execution is left out, which no claim reads.
      await sql.unsafe("SET session_replication_role = replica")
      await sql.unsafe("ALTER TABLE workflow_runs SET (autovacuum_enabled = false)")
      await sql.unsafe(`
        INSERT INTO workflow_runs (project_id, id, execution_id, workflow_id, status, input,
          queued_at, started_at, attempt, concurrency_key)
        SELECT 'inbox', 'change-' || n, 'execution-' || n, 'classify-thread', 'queued', '{}',
          now() - interval '1 hour' + n * interval '1 ms', now(), 0, 'thread-' || n
        FROM generate_series(1, 13000) AS n
      `)

      const claimed: (string | undefined)[] = []
      for (let claim = 0; claim < 3; claim += 1) {
        const taken = await storage.workflowRuns.claimNext({
          projectId: "inbox",
          definitionHashes: new Map([["classify-thread", "hash"]]),
          concurrencyLimits: new Map([["classify-thread", 1]]),
        })
        claimed.push(taken?.run.id)
      }

      expect(claimed).toEqual(["change-1", "change-2", "change-3"])
    } finally {
      await sql.end()
      await disposeTestStorage(storage)
    }
  }, 10_000)
})

/** Until another session of this database waits on a row lock. */
async function waitForLockWait(sql: ReturnType<typeof createPgClient>): Promise<void> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const [row] = await sql.unsafe<{ waiting: number }[]>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`
    )
    if ((row?.waiting ?? 0) > 0) return
    if (Date.now() > deadline) throw new Error("[Test] The cancel never waited on a lock.")
    await Bun.sleep(5)
  }
}
