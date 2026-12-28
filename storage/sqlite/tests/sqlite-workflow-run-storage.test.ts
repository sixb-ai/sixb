import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test"
import {
  type AgentRunFailureCode,
  type QueueWorkflowRunInput,
  type SixbFailure,
  WorkflowRunError,
  type WorkflowRunFailureCode,
} from "@sixb/core/storage"
import {
  createTestAgentExecution,
  createTestAutomaticWorkflowExecution,
  createTestWorkflowExecution,
  startTestWorkflowRun,
} from "@sixb/core/testing"
import { SqliteStorage } from "../src"
import { getSqliteStorageTestingAdapter } from "../src/testing"
import { SqliteWorkflowRunStorage } from "../src/workflow-run-storage"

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

describe("SqliteWorkflowRunStorage", () => {
  let root: SqliteStorage
  let storage: ReturnType<typeof createWorkflowRunStorage>

  beforeEach(() => {
    root = new SqliteStorage()
    storage = createWorkflowRunStorage(root)
  })

  afterEach(() => {
    root.close()
  })

  test("starts and finishes workflow runs with JSON input", async () => {
    await storage.start({
      id: "wf-run-1",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: {
        transaction: { objectTypeId: "Transaction", primaryId: "txn_123" },
      },
      startedAt: new Date("2026-05-08T10:00:00.000Z"),
    })

    const finished = await storage.finish({
      id: "wf-run-1",
      projectId: "my-app",
      status: "succeeded",
      output: { reconciled: true },
      finishedAt: new Date("2026-05-08T10:00:04.500Z"),
    })

    const stored = await storage.getById({
      projectId: "my-app",
      id: "wf-run-1",
    })

    expect(finished.status).toBe("succeeded")
    expect(finished.output).toEqual({ reconciled: true })
    expect(finished.error).toBeUndefined()
    expect(stored?.input).toEqual({
      transaction: { objectTypeId: "Transaction", primaryId: "txn_123" },
    })
    expect(stored?.startedAt.toISOString()).toBe("2026-05-08T10:00:00.000Z")
    expect(stored?.finishedAt?.toISOString()).toBe("2026-05-08T10:00:04.500Z")
  })

  test("requires a queued run linked to its matching workflow execution", async () => {
    const executionId = await createTestWorkflowExecution(root.executions, {
      projectId: "my-app",
      workflowId: "other-workflow",
      runId: "wf-run-mismatched",
    })
    await expect(
      SqliteWorkflowRunStorage.prototype.queue.call(root.workflowRuns, {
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
      SqliteWorkflowRunStorage.prototype.queue.call(root.workflowRuns, {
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
    await storage.queue({
      id: "wf-run-claim",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: {},
    })

    const results = await Promise.allSettled([
      storage.start({
        id: "wf-run-claim",
        projectId: "my-app",
        workflowId: "reconcile-transaction",
        input: {},
      }),
      storage.start({
        id: "wf-run-claim",
        projectId: "my-app",
        workflowId: "reconcile-transaction",
        input: {},
      }),
    ])

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
    await expect(
      storage.getById({ projectId: "my-app", id: "wf-run-claim" })
    ).resolves.toMatchObject({ status: "running" })
  })

  // SQLite sorts NULL first, PostgreSQL last. Reproduce: drop `ready_at IS NULL` from the claim's
  // ORDER BY; the run with no queue time is claimed first.
  test("a claim takes a run with no queue time after the queued ones", async () => {
    const run = { projectId: "my-app", workflowId: "reconcile-transaction", input: {} }
    await storage.queue({ ...run, id: "a-before-queues" })
    await storage.queue({ ...run, id: "b-queued" })
    getSqliteStorageTestingAdapter(root)
      .db.query("UPDATE workflow_runs SET queued_at = NULL WHERE id = 'a-before-queues'")
      .run()

    const claim = {
      projectId: "my-app",
      definitionHashes: new Map([["reconcile-transaction", "shape"]]),
    }
    const first = await storage.claimNext(claim)
    const second = await storage.claimNext(claim)
    expect([first?.run.id, second?.run.id]).toEqual(["b-queued", "a-before-queues"])
  })

  test("waits and resumes workflow and agent node runs", async () => {
    await storage.start({
      id: "wf-run-waiting",
      projectId: "my-app",
      workflowId: "review-workflow",
      input: { draftId: "draft-1" },
    })
    await storage.nodes.start({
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

    const { node: waitingNode, run: waitingRun } = await storage.park({
      id: "wf-run-waiting",
      projectId: "my-app",
      nodeRunId: "node-waiting",
      reason: "agent",
    })

    expect(waitingNode.status).toBe("waiting")
    expect(waitingRun.status).toBe("waiting")
    await expect(
      storage.finish({
        id: "wf-run-waiting",
        projectId: "my-app",
        status: "succeeded",
        output: { decision: "approve" },
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    const { run: resumedRun } = await storage.resume({
      id: "wf-run-waiting",
      projectId: "my-app",
    })
    const finishedNode = await storage.nodes.finish({
      id: "node-waiting",
      projectId: "my-app",
      status: "succeeded",
      output: { decision: "approve" },
    })
    const finishedRun = await storage.finish({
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
    await storage.start({
      id: "run-1",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_1" },
      startedAt: new Date("2026-05-08T10:00:00.000Z"),
    })
    await storage.finish({
      id: "run-1",
      projectId: "my-app",
      status: "failed",
      error: failure("No invoice candidate"),
    })

    await storage.start({
      id: "run-2",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_2" },
      startedAt: new Date("2026-05-08T11:00:00.000Z"),
    })
    await storage.finish({
      id: "run-2",
      projectId: "my-app",
      status: "succeeded",
      output: { transactionId: "txn_2" },
    })

    await storage.start({
      id: "run-3",
      projectId: "my-app",
      workflowId: "review-transaction",
      input: { transactionId: "txn_3" },
      startedAt: new Date("2026-05-08T12:00:00.000Z"),
    })

    const page = await storage.list({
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

    const empty = await storage.list({
      projectId: "my-app",
      statuses: [],
    })
    expect(empty).toEqual({
      runs: [],
      hasMore: false,
      total: 0,
    })

    const failed = await storage.getById({
      projectId: "my-app",
      id: "run-1",
    })
    expect(failed?.error).toEqual(failure("No invoice candidate"))
  })

  test("lists the latest run for multiple workflow ids", async () => {
    await storage.start({
      id: "run-reconcile-a",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_1" },
      startedAt: new Date("2026-05-08T11:00:00.000Z"),
    })
    await storage.start({
      id: "run-reconcile-z",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_2" },
      startedAt: new Date("2026-05-08T11:00:00.000Z"),
    })
    await storage.start({
      id: "run-review",
      projectId: "my-app",
      workflowId: "review-transaction",
      input: { transactionId: "txn_3" },
      startedAt: new Date("2026-05-08T10:00:00.000Z"),
    })
    await storage.start({
      id: "run-other-project",
      projectId: "other-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_4" },
      startedAt: new Date("2026-05-08T12:00:00.000Z"),
    })

    const latest = await storage.listLatestByWorkflowIds({
      projectId: "my-app",
      workflowIds: ["review-transaction", "missing", "reconcile-transaction"],
    })

    expect(latest.runs.map((run) => run.id)).toEqual(["run-review", "run-reconcile-z"])
  })

  test("reads the runs of several executions at once", async () => {
    const run = (id: string) =>
      storage.start({
        id,
        projectId: "my-app",
        workflowId: "reconcile-transaction",
        input: { transactionId: id },
        startedAt: new Date("2026-05-08T11:00:00.000Z"),
      })
    const first = await run("run-first")
    const second = await run("run-second")

    const runs = await storage.getByExecutionIds({
      projectId: "my-app",
      executionIds: [second.executionId, "missing", first.executionId, second.executionId],
    })
    expect(runs).toEqual([second, first])

    await expect(
      storage.getByExecutionIds({ projectId: "other-app", executionIds: [first.executionId] })
    ).resolves.toEqual([])
  })

  test("starts and finishes node runs with JSON input and output", async () => {
    await storage.start({
      id: "wf-run-1",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_123" },
    })

    await storage.nodes.start({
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

    const finished = await storage.nodes.finish({
      id: "node-1",
      projectId: "my-app",
      status: "succeeded",
      finishedAt: new Date("2026-05-08T10:00:01.200Z"),
      output: {
        invoiceId: "invoice_123",
        confidence: 0.98,
      },
    })

    const nodes = await storage.nodes.list({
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
    await storage.start({
      id: "wf-run-1",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: { transactionId: "txn_123" },
    })

    await storage.nodes.start({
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
    await storage.nodes.finish({
      id: "node-1",
      projectId: "my-app",
      status: "failed",
      error: failure("No match"),
    })

    await storage.nodes.start({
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
    await storage.nodes.finish({
      id: "node-2",
      projectId: "my-app",
      status: "succeeded",
      output: {},
    })

    await storage.nodes.start({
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

    const page = await storage.nodes.list({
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

    const failedNodes = await storage.nodes.list({
      projectId: "my-app",
      statuses: ["failed"],
    })
    expect(failedNodes.nodes[0]?.output).toBeUndefined()
    expect(failedNodes.nodes[0]?.error).toEqual(failure("No match"))
  })

  test("rejects invalid workflow and node run lifecycle transitions", async () => {
    await storage.start({
      id: "wf-run-1",
      projectId: "my-app",
      workflowId: "reconcile-transaction",
      input: {},
    })

    await expect(
      storage.finish({
        id: "missing",
        projectId: "my-app",
        status: "failed",
        error: failure("boom"),
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    await expect(
      storage.nodes.start({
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
      storage.nodes.start({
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

    await storage.nodes.start({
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
      storage.nodes.start({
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

    await storage.nodes.finish({
      id: "node-1",
      projectId: "my-app",
      status: "cancelled",
      error: failure("Stopped", "runtime.cancelled"),
    })

    await expect(
      storage.nodes.finish({
        id: "node-1",
        projectId: "my-app",
        status: "failed",
        error: failure("Too late"),
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)

    await storage.finish({
      id: "wf-run-1",
      projectId: "my-app",
      status: "cancelled",
      error: failure("Stopped", "runtime.cancelled"),
    })

    await expect(
      storage.nodes.start({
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
      storage.finish({
        id: "wf-run-1",
        projectId: "my-app",
        status: "failed",
        error: failure("Too late"),
      })
    ).rejects.toBeInstanceOf(WorkflowRunError)
  })

  test("stores agent workflow node execution metadata", async () => {
    await storage.start({
      id: "wf-run-agent",
      projectId: "my-app",
      workflowId: "agent-workflow",
      input: {},
    })
    await storage.nodes.start({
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
    const workflowRun = await storage.getById({ projectId: "my-app", id: "wf-run-agent" })
    if (!workflowRun) throw new Error("Expected workflow run.")
    const wrongExecutionId = await createTestAgentExecution(root, {
      projectId: "my-app",
      actorId: "resolver-agent",
      runId: "wf-run-agent:node:0",
      executionId: "test_agent_execution:wrong-parent",
      sourceExecutionId: "unrelated-workflow-execution",
    })
    await expect(
      storage.agentNodes.create({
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
    await storage.agentNodes.create({
      projectId: "my-app",
      nodeRunId: "wf-run-agent:node:0",
      executionId,
      actorId: "resolver-agent",
      prompt: "Resolve tr_1.",
    })
    const taken = await storage.agentNodes.claimNext({ projectId: "my-app" })
    const running = taken?.run
    if (!running) throw new Error("Expected the agent node to be claimed.")
    expect(running).toMatchObject({ status: "running", attempt: 1 })
    expect(
      await storage.agentNodes.renew({
        projectId: "my-app",
        nodeRunId: running.nodeRunId,
        executionToken: "stale-agent-exec",
      })
    ).toBe(false)
    const cancelled = await storage.agentNodes.cancel({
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
})

describe("claiming from a backlog", () => {
  // Reproduce: in `claimNext`, drop the `LIMIT 1` of `next_queued`. Each claim then looks up every
  // queued run's key, and holds the process the whole time.
  test("a claim stops at the first run it may take, however many are queued behind it", async () => {
    const root = new SqliteStorage()
    const { db } = getSqliteStorageTestingAdapter(root)

    try {
      // Rows only: each run's execution is left out, which no claim reads.
      db.exec("PRAGMA foreign_keys = OFF")
      const queuedAt = new Date(Date.now() - 60_000).toISOString()
      db.query(
        `
        WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 4000)
        INSERT INTO workflow_runs (project_id, id, execution_id, workflow_id, status, input,
          queued_at, started_at, attempt, concurrency_key)
        SELECT 'inbox', printf('change-%05d', n), 'execution-' || n, 'classify-thread', 'queued',
          '{}', ?1, ?1, 0, 'thread-' || n
        FROM numbers
      `
      ).run(queuedAt)

      const claimed: (string | undefined)[] = []
      for (let claim = 0; claim < 3; claim += 1) {
        const taken = await root.workflowRuns.claimNext({
          projectId: "inbox",
          definitionHashes: new Map([["classify-thread", "hash"]]),
          concurrencyLimits: new Map([["classify-thread", 1]]),
        })
        claimed.push(taken?.run.id)
      }

      expect(claimed).toEqual(["change-00001", "change-00002", "change-00003"])
    } finally {
      root.close()
    }
  })
})

type TestQueueWorkflowRunInput = Omit<QueueWorkflowRunInput, "executionId"> & {
  readonly executionId?: string
}

type TestStartWorkflowRunInput = {
  readonly id: string
  readonly projectId: string
  /** Pins the clock for the queue and the claim, so the run's times are exact. */
  readonly startedAt?: Date
  readonly workflowId?: string
  readonly input?: QueueWorkflowRunInput["input"]
}

function createWorkflowRunStorage(root: SqliteStorage) {
  const storage = root.workflowRuns
  const queue = storage.queue.bind(storage)
  const queueFixture = async (input: TestQueueWorkflowRunInput) => {
    const executionId = await createTestWorkflowExecution(root.executions, {
      projectId: input.projectId,
      workflowId: input.workflowId,
      runId: input.id,
      ...(input.executionId === undefined ? {} : { executionId: input.executionId }),
    })
    return queue({ ...input, executionId })
  }

  return Object.assign(storage, {
    queue: queueFixture,
    start: async (input: TestStartWorkflowRunInput) => {
      if (input.startedAt) setSystemTime(input.startedAt)
      try {
        const existing = await storage.getById({ projectId: input.projectId, id: input.id })
        if (!existing && input.workflowId && input.input) {
          await queueFixture({
            id: input.id,
            projectId: input.projectId,
            workflowId: input.workflowId,
            input: input.input,
          })
        }
        return await startTestWorkflowRun(storage, { id: input.id, projectId: input.projectId })
      } finally {
        if (input.startedAt) setSystemTime()
      }
    },
  })
}
