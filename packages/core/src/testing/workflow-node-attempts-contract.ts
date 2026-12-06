import { describe, expect, test } from "bun:test"
import type { SixbFailure } from "../errors/types"
import type {
  RunExecution,
  WorkflowNodeRunType,
  WorkflowRunFailureCode,
  WorkflowRunStorage,
} from "../storage"
import { claimTestRun } from "./run-claim"
import { createTestWorkflowExecution } from "./workflow-execution"
import type {
  WorkflowRunStorageContractStorage,
  WorkflowRunStorageContractSuiteOptions,
} from "./workflow-run-storage-contract"

const projectId = "workflow-node-attempts-contract"
const workflowId = "classify-thread"
/** The workflows the claiming worker defines. */
const definitionHashes: ReadonlyMap<string, string> = new Map([[workflowId, `${workflowId}-shape`]])

// In the future: whether a write with no token may pass reads the clock, and these leases are live.
const at = (time: string) => new Date(`2100-06-01T${time}:00.000Z`)
const lease = at("13:00")

/**
 * How a node records its attempts, whichever store holds it: the attempt it is on, the error of
 * its latest attempt, the most recent earlier ones, and a step that parks between two attempts.
 */
export function runWorkflowNodeAttemptsContractSuite<
  TStorage extends WorkflowRunStorageContractStorage,
>(label: string, options: WorkflowRunStorageContractSuiteOptions<TStorage>): void {
  const withStorage = async (body: (storage: TStorage) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await body(storage)
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe(label, () => {
    test("a node starts on its first attempt, with no earlier errors", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)

        const node = await runs.nodes.getById({ projectId, id: "run:node:0" })

        expect(node).toMatchObject({ status: "running", attempt: 1 })
        expect(node?.error).toBeUndefined()
        expect(node?.earlierErrors).toBeUndefined()
      })
    })

    test("a retry moves a running node to its next attempt, fenced by the execution's token", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)

        const stale = await runs.nodes
          .retry({ projectId, id: "run:node:0", error: failure(1), executionToken: "stale" })
          .catch((error) => error)
        expect(stale).toBeInstanceOf(Error)

        await retry(runs, worker, "run", 1)
        const second = await retry(runs, worker, "run", 2)

        expect(second).toMatchObject({ status: "running", attempt: 3, error: failure(2) })
        expect(second.earlierErrors).toEqual([failure(1)])
        expect(await runs.nodes.getById({ projectId, id: "run:node:0" })).toEqual(second)
      })
    })

    test("a node keeps its ten most recent earlier errors", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)

        for (let attempt = 1; attempt <= 12; attempt++) await retry(runs, worker, "run", attempt)
        const node = await runs.nodes.getById({ projectId, id: "run:node:0" })

        expect(node?.attempt).toBe(13)
        expect(node?.error).toEqual(failure(12))
        expect(node?.earlierErrors?.map((error) => error.message)).toEqual(
          [2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((attempt) => failure(attempt).message)
        )
      })
    })

    test("a node that finishes adds its latest error to the earlier ones", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)
        await startNode(runs, "run", 1, worker)
        await retry(runs, worker, "run", 1, 0)
        await retry(runs, worker, "run", 1, 1)

        const succeeded = await runs.nodes.finish({
          projectId,
          id: "run:node:0",
          status: "succeeded",
          output: { kind: "invoice" },
          executionToken: worker,
        })
        const failed = await runs.nodes.finish({
          projectId,
          id: "run:node:1",
          status: "failed",
          error: failure(2),
          executionToken: worker,
        })

        expect(succeeded).toMatchObject({ status: "succeeded", attempt: 2 })
        expect(succeeded.error).toBeUndefined()
        expect(succeeded.earlierErrors).toEqual([failure(1)])
        expect(failed).toMatchObject({ status: "failed", attempt: 2, error: failure(2) })
        expect(failed.earlierErrors).toEqual([failure(1)])
      })
    })

    // Drop the `earlier_errors` (or `withEarlierError`) part of the store's cancel to watch the
    // node lose the error of its eleventh attempt.
    test("a cancel keeps the error a node had among its earlier ones, the ten most recent", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)
        for (let attempt = 1; attempt <= 11; attempt++) await retry(runs, worker, "run", attempt)

        const cancelled = await runs.cancel({ projectId, id: "run", error: failure(59) })

        const [node] = cancelled.nodes
        expect(node).toMatchObject({ status: "cancelled", attempt: 12, error: failure(59) })
        expect(node?.earlierErrors?.map((error) => error.message)).toEqual(
          [2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((attempt) => failure(attempt).message)
        )
        expect(await runs.nodes.getById({ projectId, id: "run:node:0" })).toEqual(node)
      })
    })

    test("a step parks between attempts with its error, and resumes on the attempt it is due", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)

        await storage.transaction(async (tx) => {
          await tx.workflowRuns?.nodes.retry({
            projectId,
            id: "run:node:0",
            error: failure(1),
            executionToken: worker,
          })
          await tx.workflowRuns?.park({
            projectId,
            id: "run",
            nodeRunId: "run:node:0",
            reason: "retry",
            waitingAt: at("12:00"),
            wakeAt: at("12:01"),
            executionToken: worker,
          })
        })

        expect(await runs.nodes.getById({ projectId, id: "run:node:0" })).toMatchObject({
          status: "waiting",
          attempt: 2,
          error: failure(1),
        })
        expect(await runs.getById({ projectId, id: "run" })).toMatchObject({
          status: "waiting",
          wait: { reason: "retry", nodeRunId: "run:node:0", wakeAt: at("12:01") },
        })

        // Nothing takes the node back while the run still waits.
        const early = await runs.nodes
          .resume({ projectId, id: "run:node:0", executionToken: worker })
          .catch((error) => error)
        expect(early).toBeInstanceOf(Error)

        const resumed = await storage.transaction(async (tx) => {
          const runStorage = requireRuns(tx)
          await runStorage.resume({
            projectId,
            id: "run",
            nodeRunId: "run:node:0",
            resumedAt: at("12:01"),
            execution: held("next"),
          })
          return runStorage.nodes.resume({ projectId, id: "run:node:0", executionToken: "next" })
        })

        expect(resumed).toMatchObject({ status: "running", attempt: 2, error: failure(1) })
      })
    })

    test("a sleep is a node of its own, which parks until its time", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker, "sleep")

        const parked = await runs.park({
          projectId,
          id: "run",
          nodeRunId: "run:node:0",
          reason: "sleep",
          waitingAt: at("12:00"),
          wakeAt: at("14:00"),
          executionToken: worker,
        })

        expect(parked.node).toMatchObject({ nodeType: "sleep", status: "waiting" })
        expect(parked.run.wait).toEqual({
          reason: "sleep",
          nodeRunId: "run:node:0",
          wakeAt: at("14:00"),
        })
        expect(
          (await runs.listDue({ projectId, dueBy: at("13:59"), limit: 10 })).map((run) => run.id)
        ).toEqual([])
        expect(
          (await runs.listDue({ projectId, dueBy: at("14:00"), limit: 10 })).map((run) => run.id)
        ).toEqual(["run"])
      })
    })
  })
}

function requireRuns(storage: Pick<WorkflowRunStorageContractStorage, "workflowRuns">) {
  if (!storage.workflowRuns) throw new Error("Workflow run storage is not configured.")
  return storage.workflowRuns
}

function held(token: string): RunExecution {
  return { token, leaseExpiresAt: lease }
}

function failure(attempt: number): SixbFailure<WorkflowRunFailureCode> {
  return {
    code: "workflow.node_failed",
    message: `The classifier's provider answered 503 on attempt ${attempt}.`,
    retryable: false,
    at: at(`12:${String(attempt).padStart(2, "0")}`).toISOString(),
  }
}

async function retry(
  runs: WorkflowRunStorage,
  token: string,
  runId: string,
  attempt: number,
  nodeIndex = 0
) {
  return runs.nodes.retry({
    projectId,
    id: `${runId}:node:${nodeIndex}`,
    error: failure(attempt),
    executionToken: token,
  })
}

/** Queues a run and claims it as a worker does: the token its claim holds it under. */
async function startRun(storage: WorkflowRunStorageContractStorage, id: string): Promise<string> {
  const runs = requireRuns(storage)
  const executionId = await createTestWorkflowExecution(storage.executions, {
    projectId,
    workflowId,
    runId: id,
  })

  await runs.queue({ id, projectId, executionId, workflowId, input: {}, queuedAt: at("12:00") })
  const { execution } = await claimTestRun(runs, { projectId, id, definitionHashes })
  return execution.token
}

async function startNode(
  runs: WorkflowRunStorage,
  runId: string,
  nodeIndex: number,
  token: string,
  nodeType: WorkflowNodeRunType = "step"
): Promise<void> {
  await runs.nodes.start({
    id: `${runId}:node:${nodeIndex}`,
    projectId,
    workflowRunId: runId,
    workflowId,
    nodeIndex,
    nodeType,
    nodeId: `classify-${nodeIndex}`,
    nodeKey: `classify${nodeIndex}`,
    input: {},
    startedAt: at("12:00"),
    executionToken: token,
  })
}
