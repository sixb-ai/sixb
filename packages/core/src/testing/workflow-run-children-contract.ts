import { describe, expect, test } from "bun:test"
import type { RunExecution, Storage, WorkflowRunRecord, WorkflowRunStorage } from "../storage"
import { WorkflowRunError } from "../storage"
import { createTestWorkflowExecution } from "./workflow-execution"

export type WorkflowRunChildrenContractStorage = Pick<
  Storage,
  "executions" | "workflowRuns" | "transaction"
>

export interface WorkflowRunChildrenContractSuiteOptions<
  TStorage extends WorkflowRunChildrenContractStorage,
> {
  /** Factory that returns one isolated store for each test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const projectId = "workflow-children-contract"
// In the future, so the leases these claims take are live whatever the clock says.
const claimedAt = new Date("2100-06-01T12:00:00.000Z")
const later = new Date("2100-06-01T12:10:00.000Z")
const queuedAt = new Date("2026-06-01T12:00:00.000Z")
const parentNode = "history:node:1"

interface ChildrenContext {
  readonly runs: WorkflowRunStorage
  /** Starts the parent `history`, and its node 1, which the children belong to. */
  startParent(): Promise<void>
  /** Queues children of that node, by item. */
  queueChildren(
    items: readonly number[],
    options?: { readonly siblingLimit?: number; readonly concurrencyKey?: string }
  ): Promise<void>
  /** The execution a child of this id runs under. */
  executionFor(id: string): Promise<string>
  claim(id: string): Promise<Awaited<ReturnType<WorkflowRunStorage["startOrReclaim"]>>>
  succeed(id: string): Promise<WorkflowRunRecord>
}

function held(token: string): RunExecution {
  return { token, queueLeaseExpiresAt: later }
}

function childId(item: number): string {
  return `history:workflow:1:${item}`
}

/**
 * The runs a workflow node starts, as stores keep them: linked to their parent, queued only for a
 * parent still running under the execution that asks, held to their node's concurrency in item
 * order, counted by status, and waking their parent when the last of them ends.
 */
export function runWorkflowRunChildrenContractSuite<
  TStorage extends WorkflowRunChildrenContractStorage,
>(label: string, options: WorkflowRunChildrenContractSuiteOptions<TStorage>): void {
  const withRuns = async (body: (context: ChildrenContext) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    const runs = storage.workflowRuns
    if (!runs) throw new Error("[Test] Workflow run storage is not configured for this suite.")

    const queueRun = async (id: string, workflowId: string) => {
      const executionId = await createTestWorkflowExecution(storage.executions, {
        projectId,
        workflowId,
        runId: id,
      })
      return { id, executionId, workflowId }
    }

    const startParent = async () => {
      const parent = await queueRun("history", "classify-history")
      await runs.queue({ ...parent, projectId, input: {}, queuedAt })
      await runs.startOrReclaim({ projectId, id: "history", execution: held("history"), claimedAt })
      await runs.nodes.start({
        projectId,
        id: parentNode,
        workflowRunId: "history",
        workflowId: "classify-history",
        nodeIndex: 1,
        nodeType: "forEach",
        nodeId: "classify-thread",
        nodeKey: "classifyThread",
        input: { items: 3 },
        executionToken: "history",
      })
    }

    const queueChildren = async (
      items: readonly number[],
      queued: { readonly siblingLimit?: number; readonly concurrencyKey?: string } = {}
    ) => {
      const children = []
      for (const item of items) {
        const child = await queueRun(childId(item), "classify-thread")
        children.push({
          ...child,
          input: { item },
          itemIndex: item,
          ...(queued.concurrencyKey === undefined ? {} : { concurrencyKey: queued.concurrencyKey }),
        })
      }

      await runs.children.queue({
        projectId,
        parentRunId: "history",
        parentNodeRunId: parentNode,
        executionToken: "history",
        queuedAt,
        ...(queued.siblingLimit === undefined ? {} : { siblingLimit: queued.siblingLimit }),
        runs: children,
      })
    }

    const claim = (id: string) =>
      runs.startOrReclaim({ projectId, id, execution: held(id), claimedAt })

    const succeed = (id: string) =>
      runs.finish({ projectId, id, executionToken: id, status: "succeeded", output: {} })

    try {
      const executionFor = async (id: string) => (await queueRun(id, "classify-thread")).executionId

      await body({ runs, startParent, queueChildren, executionFor, claim, succeed })
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe(label, () => {
    test("children are queued linked to the run and node that started them", async () => {
      await withRuns(async ({ runs, startParent, queueChildren }) => {
        await startParent()
        await queueChildren([0, 1], { siblingLimit: 2 })

        await expect(runs.getById({ projectId, id: childId(1) })).resolves.toMatchObject({
          status: "queued",
          workflowId: "classify-thread",
          input: { item: 1 },
          parentRunId: "history",
          parentNodeRunId: parentNode,
          itemIndex: 1,
          siblingLimit: 2,
        })

        const children = await runs.list({ projectId, parentRunId: "history" })
        expect(children.runs.map((run) => run.id).sort()).toEqual([childId(0), childId(1)])
        const topLevel = await runs.list({ projectId, parentRunId: null })
        expect(topLevel.runs.map((run) => run.id)).toEqual(["history"])
        const ofNode = await runs.list({ projectId, parentNodeRunId: parentNode })
        expect(ofNode.total).toBe(2)
      })
    })

    test("a parent no longer running under the token queues no child", async () => {
      await withRuns(async ({ runs, startParent, executionFor }) => {
        await startParent()
        const executionId = await executionFor(childId(0))

        const stale = await runs.children
          .queue({
            projectId,
            parentRunId: "history",
            parentNodeRunId: parentNode,
            executionToken: "an-older-execution",
            runs: [{ id: childId(0), executionId, workflowId: "classify-thread", input: {} }],
          })
          .catch((error: unknown) => error)

        expect(stale).toBeInstanceOf(WorkflowRunError)
        await expect(runs.getById({ projectId, id: childId(0) })).resolves.toBeNull()
      })
    })

    test("a child id queued twice is refused", async () => {
      await withRuns(async ({ startParent, queueChildren }) => {
        await startParent()
        await queueChildren([0])

        const again = await queueChildren([0]).catch((error: unknown) => error)
        expect(again).toBeInstanceOf(Error)
      })
    })

    test("children are counted by status", async () => {
      await withRuns(async ({ runs, startParent, queueChildren, claim, succeed }) => {
        await startParent()
        await queueChildren([0, 1, 2])
        await claim(childId(0))
        await succeed(childId(0))
        await claim(childId(1))

        await expect(
          runs.children.count({ projectId, parentNodeRunId: parentNode })
        ).resolves.toEqual({
          total: 3,
          queued: 1,
          running: 1,
          waiting: 0,
          succeeded: 1,
          failed: 0,
          cancelled: 0,
        })
      })
    })

    // Removal proof: return before `admitChildren` in a store; no child of the node is admitted.
    test("a node admits its children in item order, as many as its limit, the next as one ends", async () => {
      await withRuns(async ({ runs, startParent, queueChildren, claim, succeed }) => {
        await startParent()
        await queueChildren([0, 1, 2], { siblingLimit: 2 })

        const first = await runs.children.admitted({
          projectId,
          parentNodeRunId: parentNode,
          admittedAt: queuedAt,
        })
        expect(first.map((run) => run.id)).toEqual([childId(0), childId(1)])

        // Not admitted yet: its delivery settles, and it holds no place anywhere.
        await expect(claim(childId(2))).resolves.toMatchObject({ outcome: "settled" })
        await expect(claim(childId(0))).resolves.toMatchObject({ outcome: "started" })
        await expect(claim(childId(1))).resolves.toMatchObject({ outcome: "started" })

        const ended = await succeed(childId(0))
        const next = await runs.children.admitted({
          projectId,
          parentNodeRunId: parentNode,
          admittedAt: ended.finishedAt ?? new Date(0),
        })
        expect(next.map((run) => run.id)).toEqual([childId(2)])
        await expect(claim(childId(2))).resolves.toMatchObject({ outcome: "started" })
      })
    })

    // Reproduce: order a key's line by `(queued_at, id)` again, or count children their node has
    // not admitted in it. Item 2 then waits on the key behind item 100, which waits for a slot of
    // its node behind item 2, and no claim ever starts one.
    test("children sharing a key and a node's limit never wait on each other for good", async () => {
      await withRuns(async ({ runs, startParent, queueChildren }) => {
        await startParent()
        const items = Array.from({ length: 120 }, (_, item) => item)
        await queueChildren(items, { siblingLimit: 2, concurrencyKey: "thread-1" })

        const limits = new Map([["classify-thread", 1]])
        const started: string[] = []
        for (let round = 0; started.length < items.length && round < 400; round++) {
          const before = started.length
          for (const item of items) {
            const id = childId(item)
            const claimed = await runs.startOrReclaim({
              projectId,
              id,
              execution: held(id),
              claimedAt,
              concurrencyLimits: limits,
            })
            if (claimed.outcome !== "started") continue

            started.push(id)
            await runs.finish({
              projectId,
              id,
              executionToken: id,
              status: "succeeded",
              output: {},
            })
          }
          expect(started.length).toBeGreaterThan(before)
        }

        expect(started).toEqual(items.map(childId))
      })
    })

    test("a claim leaves a child of an ended parent as it is", async () => {
      await withRuns(async ({ runs, startParent, queueChildren, claim }) => {
        await startParent()
        await queueChildren([0])
        await runs.cancel({ projectId, id: "history" })

        await expect(claim(childId(0))).resolves.toMatchObject({ outcome: "settled" })
        await expect(runs.getById({ projectId, id: childId(0) })).resolves.toMatchObject({
          status: "queued",
        })
      })
    })

    // Removal proof: return early from the store's wake of a parent; its run keeps no wake time.
    test("the last child to end makes its waiting parent due, and only the last", async () => {
      await withRuns(async ({ runs, startParent, queueChildren, claim, succeed }) => {
        await startParent()
        await queueChildren([0, 1])
        await runs.park({
          projectId,
          id: "history",
          nodeRunId: parentNode,
          reason: "children",
          executionToken: "history",
        })

        await claim(childId(0))
        await succeed(childId(0))
        const first = await runs.getById({ projectId, id: "history" })
        expect(first?.wait?.wakeAt).toBeUndefined()

        await claim(childId(1))
        await runs.finish({
          projectId,
          id: childId(1),
          executionToken: childId(1),
          status: "failed",
        })
        const parent = await runs.getById({ projectId, id: "history" })
        expect(parent?.wait).toMatchObject({ reason: "children", nodeRunId: parentNode })
        expect(parent?.wait?.wakeAt).toBeInstanceOf(Date)
      })
    })

    test("a parent still running keeps the wake of its last child for its park", async () => {
      await withRuns(async ({ runs, startParent, queueChildren, claim, succeed }) => {
        await startParent()
        await queueChildren([0])
        await claim(childId(0))
        await succeed(childId(0))

        const parked = await runs.park({
          projectId,
          id: "history",
          nodeRunId: parentNode,
          reason: "children",
          wakeAt: new Date("2100-06-01T13:00:00.000Z"),
          executionToken: "history",
        })
        expect(parked.run.wait?.wakeAt?.getTime()).toBeLessThan(
          new Date("2100-06-01T13:00:00.000Z").getTime()
        )
      })
    })

    test("a cancelled parent's queued children are cancelled in batches, oldest first", async () => {
      await withRuns(async ({ runs, startParent, queueChildren }) => {
        await startParent()
        await queueChildren([0, 1, 2], { siblingLimit: 1 })
        await runs.cancel({ projectId, id: "history" })

        const orphans = await runs.children.listOrphaned({ projectId, limit: 10 })
        expect(orphans.map((run) => run.id).sort()).toEqual([childId(0), childId(1), childId(2)])

        const first = await runs.children.cancelQueued({
          projectId,
          parentRunId: "history",
          limit: 2,
        })
        expect(first.map((run) => run.id)).toEqual([childId(0), childId(1)])
        expect(first.every((run) => run.status === "cancelled")).toBe(true)

        const rest = await runs.children.cancelQueued({
          projectId,
          parentRunId: "history",
          limit: 2,
        })
        expect(rest.map((run) => run.id)).toEqual([childId(2)])
        await expect(runs.children.listOrphaned({ projectId, limit: 10 })).resolves.toEqual([])
      })
    })

    // Removal proof: drop the parent condition from a store's `oldestQueued`; a request with `join`
    // joins the queued child, and the parent's cancel takes the request's change with it.
    test("a request joins a queued run of its key, never a queued child", async () => {
      await withRuns(async ({ runs, startParent, queueChildren, executionFor }) => {
        const key = { projectId, workflowId: "classify-thread", concurrencyKey: "thread-1" }
        await startParent()
        await queueChildren([0], { concurrencyKey: "thread-1" })

        await expect(runs.oldestQueued({ ...key, joinable: true })).resolves.toBeNull()
        // The end of a run of the key still wakes the child.
        await expect(runs.oldestQueued(key)).resolves.toMatchObject({ id: childId(0) })

        const executionId = await executionFor("thread-change")
        await runs.queue({
          ...key,
          id: "thread-change",
          executionId,
          input: { item: 1 },
          queuedAt: later,
        })

        await expect(runs.oldestQueued({ ...key, joinable: true })).resolves.toMatchObject({
          id: "thread-change",
        })
      })
    })

    // Guard check: drop `simulate` from a store's insert of a run, or of its children, or from its
    // row reading; the decision comes back missing.
    test("a run and a child keep what their request decided for the writebacks", async () => {
      await withRuns(async ({ runs, startParent, executionFor }) => {
        const simulate = {
          createInvoice: { fail: "Customer not found" },
          remind: { sendEmail: { writeback: { id: "m_1" } } },
        }
        await startParent()

        const queued = await runs.queue({
          projectId,
          id: "decided",
          executionId: await executionFor("decided"),
          workflowId: "classify-thread",
          input: {},
          simulate,
        })

        const [child] = await runs.children.queue({
          projectId,
          parentRunId: "history",
          parentNodeRunId: parentNode,
          executionToken: "history",
          runs: [
            {
              id: childId(0),
              executionId: await executionFor(childId(0)),
              workflowId: "classify-thread",
              input: { item: 0 },
              itemIndex: 0,
              simulate: simulate.remind,
            },
          ],
        })

        expect(queued.simulate).toEqual(simulate)
        expect(child?.simulate).toEqual(simulate.remind)

        const requested = await runs.getRequested({ projectId, id: "decided" })
        expect(requested.run?.simulate).toEqual(simulate)
        expect((await runs.getById({ projectId, id: childId(0) }))?.simulate).toEqual(
          simulate.remind
        )

        const undecided = await runs.getById({ projectId, id: "history" })
        expect(undecided !== null && !("simulate" in undecided)).toBe(true)
      })
    })

    // Guard check: drop the `simulate` condition from a store's `oldestQueued`; a request joins the
    // run another request decided the writebacks of.
    test("a request never joins a queued run whose request decided its writebacks", async () => {
      await withRuns(async ({ runs, executionFor }) => {
        const key = { projectId, workflowId: "classify-thread", concurrencyKey: "thread-1" }

        await runs.queue({
          ...key,
          id: "decided",
          executionId: await executionFor("decided"),
          input: {},
          simulate: { createInvoice: { writeback: { id: "in_1" } } },
          queuedAt,
        })
        await runs.queue({
          ...key,
          id: "plain",
          executionId: await executionFor("plain"),
          input: {},
          queuedAt: later,
        })

        await expect(runs.oldestQueued({ ...key, joinable: true })).resolves.toMatchObject({
          id: "plain",
        })
        // The end of a run of the key still wakes it.
        await expect(runs.oldestQueued(key)).resolves.toMatchObject({ id: "decided" })
      })
    })

    // Removal proof: drop `admitted_at` from a store's lost children; every queued child is lost.
    test("a child its node has not admitted is never lost; one admitted, without a job, is", async () => {
      await withRuns(async ({ runs, startParent, queueChildren, claim }) => {
        await startParent()
        await queueChildren([0, 1, 2], { siblingLimit: 1 })

        const lostWindow = {
          projectId,
          queuedBefore: claimedAt,
          lapsedBy: queuedAt,
          orphanedBefore: queuedAt,
          limit: 10,
        }

        const idle = await runs.listLost(lostWindow)
        expect(idle.filter((run) => run.parentRunId).map((run) => run.id)).toEqual([childId(0)])

        await claim(childId(0))
        const busy = await runs.listLost(lostWindow)
        expect(busy.filter((run) => run.parentRunId)).toEqual([])
      })
    })
  })
}
