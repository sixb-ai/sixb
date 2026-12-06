import { describe, expect, test } from "bun:test"
import type { WorkflowNodeRunType, WorkflowRunStorage } from "../storage"
import { claimTestRun } from "./run-claim"
import { createTestWorkflowExecution } from "./workflow-execution"
import type {
  WorkflowRunStorageContractStorage,
  WorkflowRunStorageContractSuiteOptions,
} from "./workflow-run-storage-contract"

const projectId = "workflow-node-conditions-contract"
const workflowId = "classify-thread"
/** The workflows the claiming worker defines. */
const definitionHashes: ReadonlyMap<string, string> = new Map([[workflowId, `${workflowId}-shape`]])

// In the future: whether a write with no token may pass reads the clock.
const at = (time: string) => new Date(`2100-06-01T${time}:00.000Z`)

/**
 * How a store records the outcome of a node's condition, whichever store holds it: a node whose
 * condition was false is `skipped`, in one write, and stays so; an `.endIf()` is a node of its own.
 */
export function runWorkflowNodeConditionsContractSuite<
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
    // Drop `finished_at` from a skip in the store's `start` to watch the node read as unfinished.
    test("a skipped node is recorded finished as it starts, with no output", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")

        const skipped = await startNode(runs, { nodeIndex: 0, status: "skipped", token: worker })

        expect(skipped).toMatchObject({ status: "skipped", attempt: 1, input: {} })
        expect(skipped.startedAt).toEqual(at("12:05"))
        expect(skipped.finishedAt).toEqual(at("12:05"))
        expect(skipped.output).toBeUndefined()
        expect(skipped.error).toBeUndefined()
        expect(await runs.nodes.getById({ projectId, id: "run:node:0" })).toEqual(skipped)

        const listed = await runs.nodes.list({
          projectId,
          workflowRunId: "run",
          statuses: ["skipped"],
        })
        expect(listed.nodes.map((node) => node.id)).toEqual(["run:node:0"])
      })
    })

    test("a skip is fenced by the execution's token, as a start is", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        await startRun(storage, "run")

        const stale = await startNode(runs, {
          nodeIndex: 0,
          status: "skipped",
          token: "stale",
        }).catch((error) => error)

        expect(stale).toBeInstanceOf(Error)
        expect(await runs.nodes.getById({ projectId, id: "run:node:0" })).toBeNull()
      })
    })

    test("a skipped node stays skipped: nothing finishes it, and a cancel leaves it", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        const skipped = await startNode(runs, { nodeIndex: 0, status: "skipped", token: worker })
        await startNode(runs, { nodeIndex: 1, token: worker })

        const finished = await runs.nodes
          .finish({ projectId, id: "run:node:0", status: "succeeded", executionToken: worker })
          .catch((error) => error)
        expect(finished).toBeInstanceOf(Error)

        const cancelled = await runs.cancel({ projectId, id: "run", cancelledAt: at("12:30") })

        expect(cancelled.nodes.map((node) => node.id)).toEqual(["run:node:1"])
        expect(await runs.nodes.getById({ projectId, id: "run:node:0" })).toEqual(skipped)
      })
    })

    test("an end node records the output its run ends with", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, { nodeIndex: 0, nodeType: "end", token: worker })

        const ended = await runs.nodes.finish({
          projectId,
          id: "run:node:0",
          status: "succeeded",
          output: { kind: "decided" },
          executionToken: worker,
        })
        const run = await runs.finish({
          projectId,
          id: "run",
          status: "succeeded",
          output: { kind: "decided" },
          executionToken: worker,
        })

        expect(ended).toMatchObject({ nodeType: "end", status: "succeeded" })
        expect(ended.output).toEqual({ kind: "decided" })
        expect(run).toMatchObject({ status: "succeeded", output: { kind: "decided" } })
      })
    })
  })
}

function requireRuns(storage: Pick<WorkflowRunStorageContractStorage, "workflowRuns">) {
  if (!storage.workflowRuns) throw new Error("Workflow run storage is not configured.")
  return storage.workflowRuns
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

function startNode(
  runs: WorkflowRunStorage,
  node: {
    readonly nodeIndex: number
    readonly nodeType?: WorkflowNodeRunType
    readonly status?: "running" | "skipped"
    readonly token: string
  }
) {
  return runs.nodes.start({
    id: `run:node:${node.nodeIndex}`,
    projectId,
    workflowRunId: "run",
    workflowId,
    nodeIndex: node.nodeIndex,
    nodeType: node.nodeType ?? "step",
    nodeId: `record-${node.nodeIndex}`,
    nodeKey: `record${node.nodeIndex}`,
    input: {},
    ...(node.status ? { status: node.status } : {}),
    startedAt: at("12:05"),
    executionToken: node.token,
  })
}
