import { describe, expect, test } from "bun:test"
import type { RunExecution, Storage, WorkflowRunStorage } from "../storage"
import { isStorageSerializationFailure } from "../storage/errors"
import { claimTestRun } from "./run-claim"
import { createTestWorkflowExecution } from "./workflow-execution"

export type WorkflowRunStorageContractStorage = Pick<
  Storage,
  "executions" | "workflowRuns" | "transaction"
>

export interface WorkflowRunStorageContractSuiteOptions<
  TStorage extends WorkflowRunStorageContractStorage,
> {
  /** Factory that returns one isolated store for each test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const projectId = "workflow-run-contract"
const workflowId = "resolve-invoice"
/** The workflows the claiming worker defines. */
const definitionHashes: ReadonlyMap<string, string> = new Map([
  [workflowId, "resolve-invoice-shape"],
])

// In the future: whether a write with no token may pass reads the clock, and these leases are live.
const at = (time: string) => new Date(`2100-06-01T${time}:00.000Z`)
const lease = at("13:00")

/**
 * How a workflow run waits and wakes, whichever store holds it: one fenced park, a durable wake
 * time, the due runs the `runs` pass reads, and a resume that only one delivery wins.
 */
export function runWorkflowRunStorageContractSuite<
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
    test("a run's node runs come in node order, whenever each started", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")

        // Twelve nodes in one millisecond, and one whose worker's clock ran behind: by start time
        // and id, `node:10` would come before `node:2`.
        for (let index = 0; index < 12; index++) {
          await startNode(runs, "run", index, worker, index === 5 ? at("11:59") : at("12:00"))
        }

        const ascending = await runs.nodes.list({ projectId, workflowRunId: "run", order: "asc" })
        const descending = await runs.nodes.list({ projectId, workflowRunId: "run" })

        const indexes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
        expect(ascending.nodes.map((node) => node.nodeIndex)).toEqual(indexes)
        expect(descending.nodes.map((node) => node.nodeIndex)).toEqual([...indexes].reverse())
      })
    })

    test("a park moves the run and its node to waiting, fenced by the execution's token", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)

        const stale = await runs
          .park({ ...park("run", 0), executionToken: "stale" })
          .catch((error) => error)
        expect(stale).toBeInstanceOf(Error)
        expect(await runs.getById({ projectId, id: "run" })).toMatchObject({ status: "running" })

        const parked = await runs.park({ ...park("run", 0), executionToken: worker })

        expect(parked.run).toMatchObject({
          status: "waiting",
          wait: { reason: "agent", nodeRunId: "run:node:0" },
        })
        expect(parked.run.execution).toBeUndefined()
        expect(parked.run.wait?.wakeAt).toBeUndefined()
        expect(parked.node).toMatchObject({ id: "run:node:0", status: "waiting" })
        expect(await runs.nodes.getById({ projectId, id: "run:node:0" })).toMatchObject({
          status: "waiting",
        })
      })
    })

    test("a park needs one of the run's running nodes", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)
        await runs.nodes.finish({
          projectId,
          id: "run:node:0",
          status: "succeeded",
          output: {},
          executionToken: worker,
        })

        const finished = await runs
          .park({ ...park("run", 0), executionToken: worker })
          .catch((error) => error)
        const unknown = await runs
          .park({ ...park("run", 1), executionToken: worker })
          .catch((error) => error)

        expect(finished).toBeInstanceOf(Error)
        expect(unknown).toBeInstanceOf(Error)
        expect(await runs.getById({ projectId, id: "run" })).toMatchObject({ status: "running" })
      })
    })

    test("what a wait needs commits with its park, or neither does", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)

        // What the run waits for is recorded with its park: here, the execution of an agent step.
        const waitedFor = "execution:waited-for"
        const parkWithExecution = (token: string) =>
          storage.transaction(async (tx) => {
            await createTestWorkflowExecution(tx.executions, {
              projectId,
              workflowId,
              runId: "waited-for",
              executionId: waitedFor,
            })
            return tx.workflowRuns?.park({ ...park("run", 0), executionToken: token })
          })

        const stale = await parkWithExecution("stale").catch((error) => error)

        expect(stale).toBeInstanceOf(Error)
        expect(await storage.executions.getById({ projectId, id: waitedFor })).toBeNull()

        await parkWithExecution(worker)

        expect(await runs.getById({ projectId, id: "run" })).toMatchObject({ status: "waiting" })
        expect(await storage.executions.getById({ projectId, id: waitedFor })).toMatchObject({
          id: waitedFor,
        })
      })
    })

    test("a park at a known time is due then", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)

        const { run } = await runs.park({
          ...park("run", 0),
          wakeAt: at("12:05"),
          executionToken: worker,
        })

        expect(run.wait?.wakeAt?.toISOString()).toBe(at("12:05").toISOString())
        expect(await dueIds(runs, at("12:04"))).toEqual([])
        expect(await dueIds(runs, at("12:05"))).toEqual(["run"])
      })
    })

    test("a wake makes a run due on the node it waits on, and the earliest wake counts", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        await parkedRun(storage, "run")

        const otherNode = await runs.wake({
          projectId,
          id: "run",
          nodeRunId: "run:node:7",
          wakeAt: at("12:01"),
        })
        expect(otherNode).toBeNull()
        expect((await runs.getById({ projectId, id: "run" }))?.wait?.wakeAt).toBeUndefined()

        const wake = (wakeAt: Date) =>
          runs.wake({ projectId, id: "run", nodeRunId: "run:node:0", wakeAt })

        expect(await wake(at("12:10"))).toMatchObject({
          earlier: true,
          run: { wait: { wakeAt: at("12:10") } },
        })
        expect(await wake(at("12:03"))).toMatchObject({
          earlier: true,
          run: { wait: { wakeAt: at("12:03") } },
        })
        expect(await wake(at("12:20"))).toMatchObject({
          earlier: false,
          run: { wait: { reason: "agent", nodeRunId: "run:node:0", wakeAt: at("12:03") } },
        })
      })
    })

    // The children of a `forEach` that end together each wake their parent.
    // Reproduce: let a wake at the time the run already has count as earlier, in `planWake`.
    test("a hundred wakes of one run at once move its time once, so one asks for its resume", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        await parkedRun(storage, "run")

        const woken = await Promise.all(
          Array.from({ length: 100 }, () =>
            runs.wake({ projectId, id: "run", nodeRunId: "run:node:0", wakeAt: at("12:05") })
          )
        )

        expect(woken.filter((wake) => wake?.earlier)).toHaveLength(1)
        expect(await dueIds(runs, at("12:05"))).toEqual(["run"])
      })
    })

    test("a wake that lands while the run runs is kept for its park on that node", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)

        // Between a resume and its next park: what the run will wait on has already ended.
        const kept = await runs.wake({
          projectId,
          id: "run",
          nodeRunId: "run:node:0",
          wakeAt: at("12:01"),
        })
        expect(kept).toMatchObject({ earlier: true, run: { status: "running" } })
        expect(kept?.run.wait).toBeUndefined()

        const { run } = await runs.park({ ...park("run", 0), executionToken: worker })

        expect(run.wait).toMatchObject({ nodeRunId: "run:node:0", wakeAt: at("12:01") })
        expect(await dueIds(runs, at("12:01"))).toEqual(["run"])
      })
    })

    test("a wake kept for one node does not make a park on another due", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)

        await runs.wake({ projectId, id: "run", nodeRunId: "run:node:9", wakeAt: at("12:01") })
        const { run } = await runs.park({ ...park("run", 0), executionToken: worker })

        expect(run.wait?.wakeAt).toBeUndefined()
        expect(await dueIds(runs, at("13:00"))).toEqual([])
      })
    })

    test("a wake leaves a run that neither waits nor runs alone", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        await parkedRun(storage, "ended")
        await runs.finish({ projectId, id: "ended", status: "cancelled" })

        const ended = await runs.wake({ projectId, id: "ended", nodeRunId: "ended:node:0" })

        expect(ended).toBeNull()
        expect((await runs.getById({ projectId, id: "ended" }))?.wait).toBeUndefined()
      })
    })

    test("a cancel ends the run and its running and waiting nodes, with no token", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        const worker = await startRun(storage, "run")
        await startNode(runs, "run", 0, worker)
        await runs.nodes.finish({
          projectId,
          id: "run:node:0",
          status: "succeeded",
          output: {},
          executionToken: worker,
        })
        await startNode(runs, "run", 1, worker)

        const cancelled = await runs.cancel({ projectId, id: "run", cancelledAt: at("12:30") })
        const again = await runs
          .cancel({ projectId, id: "run", cancelledAt: at("12:31") })
          .catch((error) => error)
        const stale = await runs.nodes
          .finish({
            projectId,
            id: "run:node:1",
            status: "succeeded",
            output: {},
            executionToken: worker,
          })
          .catch((error) => error)

        expect(cancelled.run).toMatchObject({ status: "cancelled" })
        expect(cancelled.run.execution).toBeUndefined()
        expect(cancelled.nodes.map((node) => `${node.id}:${node.status}`)).toEqual([
          "run:node:1:cancelled",
        ])
        expect(again).toBeInstanceOf(Error)
        expect(stale).toBeInstanceOf(Error)
      })
    })

    test("a cancel that finds a node its caller did not see refuses, and can be tried again", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        await parkedRun(storage, "run")

        // The caller read the run's nodes before its park landed.
        const refused = await runs
          .cancel({ projectId, id: "run", nodeRunIds: [] })
          .catch((error) => error)

        expect(isStorageSerializationFailure(refused)).toBe(true)
        expect(await runs.getById({ projectId, id: "run" })).toMatchObject({ status: "waiting" })

        const cancelled = await runs.cancel({ projectId, id: "run", nodeRunIds: ["run:node:0"] })
        expect(cancelled.nodes.map((node) => node.id)).toEqual(["run:node:0"])
      })
    })

    test("due runs are the waiting ones past their wake time, earliest first", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        for (const id of ["late", "early", "unwoken", "future", "finished"]) {
          await parkedRun(storage, id)
        }

        await wakeAt(runs, "late", at("12:02"))
        await wakeAt(runs, "early", at("12:01"))
        await wakeAt(runs, "future", at("12:30"))
        await wakeAt(runs, "finished", at("12:00"))
        await runs.finish({ projectId, id: "finished", status: "cancelled" })

        expect(await dueIds(runs, at("12:10"))).toEqual(["early", "late"])
        expect(await dueIds(runs, at("12:10"), 1)).toEqual(["early"])
        expect(await dueIds(runs, at("12:00"))).toEqual([])
      })
    })

    test("one delivery resumes a due run; the next finds it held", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        await parkedRun(storage, "run")
        await wakeAt(runs, "run", at("12:01"))

        const first = await runs.resume({
          projectId,
          id: "run",
          nodeRunId: "run:node:0",
          execution: held("first"),
        })
        const second = await runs.resume({
          projectId,
          id: "run",
          nodeRunId: "run:node:0",
          execution: held("second"),
        })

        expect(first.outcome).toBe("resumed")
        expect(first.run).toMatchObject({
          status: "running",
          attempt: 1,
          execution: { token: "first" },
        })
        expect(first.run.wait).toBeUndefined()
        expect(second).toMatchObject({ outcome: "held", run: { execution: { token: "first" } } })
        expect(second.outcome === "held" && second.ownedUntil.toISOString()).toBe(
          lease.toISOString()
        )
        expect(await dueIds(runs, at("12:10"))).toEqual([])
      })
    })

    test("a resume for another node, or of a run that ended, takes nothing", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        await parkedRun(storage, "run")
        await parkedRun(storage, "ended")
        await runs.finish({ projectId, id: "ended", status: "cancelled" })

        const otherNode = await runs.resume({
          projectId,
          id: "run",
          nodeRunId: "run:node:3",
          execution: held("late"),
        })
        const ended = await runs.resume({
          projectId,
          id: "ended",
          nodeRunId: "ended:node:0",
          execution: held("late"),
        })

        expect(otherNode).toMatchObject({ outcome: "settled", run: { status: "waiting" } })
        expect(ended).toMatchObject({ outcome: "settled", run: { status: "cancelled" } })
      })
    })

    test("a run that ends forgets its wait", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage)
        await parkedRun(storage, "run")
        await wakeAt(runs, "run", at("12:01"))

        const failed = await runs.finish({ projectId, id: "run", status: "failed" })

        expect(failed.wait).toBeUndefined()
        expect(await dueIds(runs, at("12:10"))).toEqual([])
      })
    })
  })
}

function requireRuns(storage: WorkflowRunStorageContractStorage): WorkflowRunStorage {
  if (!storage.workflowRuns) throw new Error("Workflow run storage is not configured.")
  return storage.workflowRuns
}

function held(token: string): RunExecution {
  return { token, leaseExpiresAt: lease }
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
  startedAt = at("12:00")
): Promise<void> {
  await runs.nodes.start({
    id: `${runId}:node:${nodeIndex}`,
    projectId,
    workflowRunId: runId,
    workflowId,
    nodeIndex,
    nodeType: "agent",
    nodeId: `resolve-${nodeIndex}`,
    nodeKey: `resolve${nodeIndex}`,
    input: {},
    startedAt,
    executionToken: token,
  })
}

/** A run parked on its first node, an agent step that has not ended yet. */
async function parkedRun(storage: WorkflowRunStorageContractStorage, id: string): Promise<void> {
  const runs = requireRuns(storage)
  const token = await startRun(storage, id)
  await startNode(runs, id, 0, token)
  await runs.park({ ...park(id, 0), executionToken: token })
}

function park(runId: string, nodeIndex: number) {
  return {
    projectId,
    id: runId,
    nodeRunId: `${runId}:node:${nodeIndex}`,
    reason: "agent" as const,
    waitingAt: at("12:00"),
  }
}

async function wakeAt(runs: WorkflowRunStorage, id: string, time: Date): Promise<void> {
  await runs.wake({ projectId, id, nodeRunId: `${id}:node:0`, wakeAt: time })
}

async function dueIds(runs: WorkflowRunStorage, dueBy: Date, limit = 10): Promise<string[]> {
  const due = await runs.listDue({ projectId, dueBy, limit })
  return due.map((run) => run.id)
}
