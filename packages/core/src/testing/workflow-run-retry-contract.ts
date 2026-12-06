import { describe, expect, test } from "bun:test"
import type { Storage, TakenRun, WorkflowRunRecord, WorkflowRunStorage } from "../storage"
import { WorkflowReplacedChildRetriedError, WorkflowRunError } from "../storage"
import { createTestWorkflowExecution } from "./workflow-execution"

export type WorkflowRunRetryContractStorage = Pick<
  Storage,
  "executions" | "workflowRuns" | "transaction"
>

export interface WorkflowRunRetryContractSuiteOptions<
  TStorage extends WorkflowRunRetryContractStorage,
> {
  /** Factory that returns one isolated store for each test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const projectId = "workflow-retry-contract"
// In the future, so that no claim counts these runs as long lost.
const queuedAt = new Date("2100-06-01T12:00:00.000Z")
const retriedAt = new Date("2100-06-02T09:00:00.000Z")
const failure = {
  code: "workflow.node_failed" as const,
  message: "The classifier answered 503.",
  retryable: false,
  at: "2100-06-01T12:01:00.000Z",
}
/** The workflows the claiming worker defines. */
const definitionHashes: ReadonlyMap<string, string> = new Map([
  ["classify", "classify-shape"],
  ["classify-thread", "classify-thread-shape"],
])

type Claimed = TakenRun<WorkflowRunRecord> | null

interface RetryContext {
  readonly runs: WorkflowRunStorage
  queue(id: string, options?: { readonly concurrencyKey?: string }): Promise<void>
  /** The next claim, which takes `id` or nothing: `null` while it may not start. */
  claim(id: string, limits?: ReadonlyMap<string, number>): Promise<Claimed>
  /** Starts node `index` of a running run, of `type`. */
  startNode(runId: string, index: number, type?: "step" | "forEach"): Promise<void>
  /** A run that ran `succeeded` nodes, then failed at the next one. */
  failedRun(id: string, options?: { readonly succeeded?: number }): Promise<WorkflowRunRecord>
  /** Children of `parent`'s node 1, a `.forEach()`, queued by item. */
  queueChildren(
    parent: string,
    items: readonly number[],
    options?: { readonly siblingLimit?: number; readonly replaces?: boolean }
  ): Promise<void>
  fail(id: string): Promise<WorkflowRunRecord>
}

function childId(parent: string, item: number, attempt = 1): string {
  return attempt === 1
    ? `${parent}:workflow:1:${item}`
    : `${parent}:workflow:1:attempt:${attempt}:${item}`
}

/**
 * Retrying a failed run, as stores keep it: the run goes back to the queue under its id, at the
 * node it restarts at, only from `failed` and with nothing it started still active; a child only
 * while its parent waits for it. The node runs again on its next attempt, and the children of an
 * earlier attempt a restarted node replaces leave it.
 */
export function runWorkflowRunRetryContractSuite<TStorage extends WorkflowRunRetryContractStorage>(
  label: string,
  options: WorkflowRunRetryContractSuiteOptions<TStorage>
): void {
  // The token each claim took its run under, by run id: tests run one at a time.
  let tokens = new Map<string, string>()
  const tokenOf = (id: string): string => {
    const token = tokens.get(id)
    if (!token) throw new Error(`[Test] Run '${id}' was never claimed.`)
    return token
  }

  /** The next claim must take `id`, if it takes anything. */
  const claimNext = async (
    runs: WorkflowRunStorage,
    id: string,
    input: {
      readonly limits?: ReadonlyMap<string, number>
      readonly definitionHashes?: ReadonlyMap<string, string>
    } = {}
  ): Promise<Claimed> => {
    const taken = await runs.claimNext({
      projectId,
      definitionHashes: input.definitionHashes ?? definitionHashes,
      ...(input.limits ? { concurrencyLimits: input.limits } : {}),
    })
    if (!taken) return null
    if (taken.run.id !== id) {
      throw new Error(`[Test] The next claim took '${taken.run.id}', not '${id}'.`)
    }
    if (taken.run.execution) tokens.set(id, taken.run.execution.token)
    return taken
  }

  const withRuns = async (body: (context: RetryContext) => Promise<void>): Promise<void> => {
    tokens = new Map()
    const storage = await options.createStorage()
    const runs = storage.workflowRuns
    if (!runs) throw new Error("[Test] Workflow run storage is not configured for this suite.")

    // A batch the store refused goes again with the executions it was given.
    const execution = async (id: string, workflowId: string) => {
      const existing = await storage.executions.getById({
        projectId,
        id: `test_workflow_execution:${id}`,
      })

      return (
        existing?.id ??
        createTestWorkflowExecution(storage.executions, { projectId, workflowId, runId: id })
      )
    }

    // Each run is queued a second after the one before, so claims take them in that order.
    let queuedRuns = 0
    const queue: RetryContext["queue"] = async (id, queued = {}) => {
      const executionId = await execution(id, "classify")
      await runs.queue({
        id,
        projectId,
        executionId,
        workflowId: "classify",
        input: { thread: id },
        queuedAt: new Date(queuedAt.getTime() + queuedRuns++ * 1_000),
        ...(queued.concurrencyKey === undefined ? {} : { concurrencyKey: queued.concurrencyKey }),
      })
    }

    const claim: RetryContext["claim"] = (id, limits) =>
      claimNext(runs, id, limits ? { limits } : {})

    const startNode: RetryContext["startNode"] = async (runId, index, type = "step") => {
      const run = await runs.getById({ projectId, id: runId })
      await runs.nodes.start({
        projectId,
        id: `${runId}:node:${index}`,
        workflowRunId: runId,
        workflowId: run?.workflowId ?? "classify",
        nodeIndex: index,
        nodeType: type,
        nodeId: type === "forEach" ? "classify-thread" : `step-${index}`,
        nodeKey: type === "forEach" ? "classifyThread" : `step${index}`,
        input: type === "forEach" ? { items: 3 } : {},
        executionToken: tokenOf(runId),
      })
    }

    const fail: RetryContext["fail"] = async (id) => {
      const active = await runs.nodes.list({
        projectId,
        workflowRunId: id,
        statuses: ["running"],
      })
      for (const node of active.nodes) {
        await runs.nodes.finish({
          projectId,
          id: node.id,
          status: "failed",
          error: failure,
          executionToken: tokenOf(id),
        })
      }

      return runs.finish({
        projectId,
        id,
        status: "failed",
        error: failure,
        executionToken: tokenOf(id),
      })
    }

    const failedRun: RetryContext["failedRun"] = async (id, shape = {}) => {
      await queue(id)
      await claim(id)

      const succeeded = shape.succeeded ?? 1
      for (let index = 0; index < succeeded; index++) {
        await startNode(id, index)
        await runs.nodes.finish({
          projectId,
          id: `${id}:node:${index}`,
          status: "succeeded",
          output: { index },
          executionToken: tokenOf(id),
        })
      }
      await startNode(id, succeeded)

      return fail(id)
    }

    const queueChildren: RetryContext["queueChildren"] = async (parent, items, queued = {}) => {
      const children = []
      for (const item of items) {
        const id = childId(parent, item, queued.replaces ? 2 : 1)
        children.push({
          id,
          executionId: await execution(id, "classify-thread"),
          workflowId: "classify-thread",
          input: { item },
          itemIndex: item,
          ...(queued.replaces ? { replaces: childId(parent, item) } : {}),
        })
      }

      await runs.children.queue({
        projectId,
        parentRunId: parent,
        parentNodeRunId: `${parent}:node:1`,
        executionToken: tokenOf(parent),
        queuedAt,
        ...(queued.siblingLimit === undefined ? {} : { siblingLimit: queued.siblingLimit }),
        runs: children,
      })
    }

    try {
      await body({ runs, queue, claim, startNode, failedRun, queueChildren, fail })
    } finally {
      await options.cleanup?.(storage)
    }
  }

  /** A parent `history` running its `.forEach()` node 1, after node 0. */
  const startParent = async (context: RetryContext) => {
    await context.queue("history")
    await context.claim("history")
    await context.startNode("history", 0)
    await context.runs.nodes.finish({
      projectId,
      id: "history:node:0",
      status: "succeeded",
      output: {},
      executionToken: tokenOf("history"),
    })
    await context.startNode("history", 1, "forEach")
  }

  const claimChild = async (context: RetryContext, id: string) => {
    const taken = await claimNext(context.runs, id)
    if (!taken) throw new Error(`[Test] Child '${id}' was not ready to claim.`)
    return taken
  }

  describe(label, () => {
    test("a failed run goes back to the queue under its id, at the node it restarts at", async () => {
      await withRuns(async ({ runs, failedRun, claim }) => {
        const failed = await failedRun("thread-1", { succeeded: 2 })

        const retried = await runs.retry({ projectId, id: "thread-1", nodeIndex: 2, retriedAt })
        expect(retried).toMatchObject({
          id: "thread-1",
          executionId: failed.executionId,
          status: "queued",
          input: { thread: "thread-1" },
          attempt: 0,
          currentNodeIndex: 2,
        })
        expect(retried.queuedAt?.toISOString()).toBe(retriedAt.toISOString())
        expect(retried.error).toBeUndefined()
        expect(retried.finishedAt).toBeUndefined()
        expect(retried.execution).toBeUndefined()

        // Its node runs stay as they were, for the worker to go on from.
        const nodes = await runs.nodes.list({ projectId, workflowRunId: "thread-1", order: "asc" })
        expect(nodes.nodes.map((node) => node.status)).toEqual(["succeeded", "succeeded", "failed"])
        // Only the node it restarts at is marked to restart.
        expect(nodes.nodes.map((node) => node.restartRequestedAt?.toISOString())).toEqual([
          undefined,
          undefined,
          retriedAt.toISOString(),
        ])

        await expect(claim("thread-1")).resolves.toMatchObject({ outcome: "started" })
      })
    })

    // Removal proof: record the hash on a retried run's claim in `planWorkflowRunClaim`; the run
    // shows the shape it is about to be checked against, before the check.
    test("a retried run's claim keeps the shape it ran on until the worker checks it", async () => {
      await withRuns(async ({ runs, queue }) => {
        const claimOn = (hash: string) =>
          claimNext(runs, "thread-1", { definitionHashes: new Map([["classify", hash]]) })

        await queue("thread-1")
        await expect(claimOn("v1")).resolves.toMatchObject({ run: { definitionHash: "v1" } })
        await runs.finish({
          projectId,
          id: "thread-1",
          status: "failed",
          error: failure,
          executionToken: tokenOf("thread-1"),
        })
        await runs.retry({ projectId, id: "thread-1", nodeIndex: 0 })

        await expect(claimOn("v2")).resolves.toMatchObject({
          outcome: "started",
          run: { definitionHash: "v1" },
        })
      })
    })

    test("only a failed run goes back", async () => {
      await withRuns(async ({ runs, queue, claim }) => {
        await queue("running")
        await claim("running")
        await queue("succeeded")
        await claim("succeeded")
        await runs.finish({
          projectId,
          id: "succeeded",
          status: "succeeded",
          output: {},
          executionToken: tokenOf("succeeded"),
        })
        await queue("queued")

        for (const id of ["queued", "running", "succeeded"]) {
          const refused = await runs
            .retry({ projectId, id, nodeIndex: 0 })
            .catch((error: unknown) => error)
          expect(refused).toBeInstanceOf(WorkflowRunError)
        }
        await expect(runs.getById({ projectId, id: "succeeded" })).resolves.toMatchObject({
          status: "succeeded",
        })
      })
    })

    // Removal proof: drop the active-children count from a store's retry; the parent goes back
    // while its child still runs, and a cascade that is still ending it never finishes.
    test("a run whose children are still active is refused", async () => {
      await withRuns(async (retry) => {
        const { runs, queueChildren, fail } = retry
        await startParent(retry)
        await queueChildren("history", [0])
        await fail("history")

        const refused = await runs
          .retry({ projectId, id: "history", nodeIndex: 1 })
          .catch((error: unknown) => error)
        expect(refused).toBeInstanceOf(WorkflowRunError)
        await expect(runs.getById({ projectId, id: "history" })).resolves.toMatchObject({
          status: "failed",
        })
      })
    })

    test("a retried run waits behind the runs of its key already in line", async () => {
      await withRuns(async ({ runs, queue, claim }) => {
        const limits = new Map([["classify", 1]])
        await queue("first", { concurrencyKey: "thread-1" })
        await claim("first", limits)
        await runs.finish({
          projectId,
          id: "first",
          status: "failed",
          error: failure,
          executionToken: tokenOf("first"),
        })
        await queue("second", { concurrencyKey: "thread-1" })
        await claim("second", limits)

        await runs.retry({ projectId, id: "first", nodeIndex: 0, retriedAt })

        expect(await claim("first", limits)).toBeNull()
        await expect(runs.countAhead({ projectId, id: "first" })).resolves.toBe(1)
      })
    })

    // Removal proof: drop the `joinable` condition from a store's `oldestQueued`; a request joins
    // the retried run, and the change it brought is never processed.
    test("a request joins no retried run, which its key still wakes next", async () => {
      await withRuns(async ({ runs, queue, claim }) => {
        const key = { projectId, workflowId: "classify", concurrencyKey: "thread-1" }
        await queue("first", { concurrencyKey: "thread-1" })
        await claim("first")
        await runs.finish({
          projectId,
          id: "first",
          status: "failed",
          error: failure,
          executionToken: tokenOf("first"),
        })
        await runs.retry({ projectId, id: "first", nodeIndex: 0, retriedAt })

        await expect(runs.oldestQueued({ ...key, joinable: true })).resolves.toBeNull()
        await expect(runs.oldestQueued(key)).resolves.toMatchObject({ id: "first" })

        await queue("second", { concurrencyKey: "thread-1" })
        await expect(runs.oldestQueued({ ...key, joinable: true })).resolves.toMatchObject({
          id: "second",
        })
      })
    })

    // Removal proof: skip a store's admission in its retry; the child stays queued with no turn,
    // and its parent waits on it for good.
    test("a child goes back while its parent waits on it, and takes its turn again", async () => {
      await withRuns(async (retry) => {
        const { runs, queueChildren } = retry
        await startParent(retry)
        await queueChildren("history", [0, 1, 2], { siblingLimit: 1 })
        await runs.park({
          projectId,
          id: "history",
          nodeRunId: "history:node:1",
          reason: "children",
          executionToken: tokenOf("history"),
        })

        await claimChild(retry, childId("history", 0))
        await runs.finish({
          projectId,
          id: childId("history", 0),
          status: "failed",
          error: failure,
          executionToken: tokenOf(childId("history", 0)),
        })

        const child = await runs.retry({
          projectId,
          id: childId("history", 0),
          nodeIndex: 0,
          retriedAt,
        })
        expect(child).toMatchObject({ status: "queued", parentNodeRunId: "history:node:1" })

        // Item 1 took the slot its end freed: the child waits for its turn, behind it.
        expect(child.admittedAt).toBeUndefined()
        const counts = await runs.children.count({
          projectId,
          parentNodeRunId: "history:node:1",
        })
        expect(counts).toMatchObject({ total: 3, queued: 3, failed: 0 })

        await claimChild(retry, childId("history", 1))
        const ended = await runs.finish({
          projectId,
          id: childId("history", 1),
          status: "succeeded",
          output: {},
          executionToken: tokenOf(childId("history", 1)),
        })
        const admitted = await runs.children.admitted({
          projectId,
          parentNodeRunId: "history:node:1",
          admittedAt: ended.finishedAt ?? new Date(0),
        })
        expect(admitted.map((run) => run.id)).toEqual([childId("history", 0)])
      })
    })

    test("a child whose parent no longer waits for it is refused", async () => {
      await withRuns(async (retry) => {
        const { runs, queueChildren, fail } = retry
        await startParent(retry)
        await queueChildren("history", [0])
        await claimChild(retry, childId("history", 0))
        await runs.finish({
          projectId,
          id: childId("history", 0),
          status: "failed",
          error: failure,
          executionToken: tokenOf(childId("history", 0)),
        })
        await fail("history")

        const refused = await runs
          .retry({ projectId, id: childId("history", 0), nodeIndex: 0 })
          .catch((error: unknown) => error)
        expect(refused).toBeInstanceOf(WorkflowRunError)
      })
    })

    test("a node a retry restarts runs again on its next attempt, from its new input", async () => {
      await withRuns(async ({ runs, failedRun, claim }) => {
        await failedRun("thread-1", { succeeded: 1 })
        await runs.retry({ projectId, id: "thread-1", nodeIndex: 1, retriedAt })
        await claim("thread-1")

        const restarted = await runs.nodes.restart({
          projectId,
          id: "thread-1:node:1",
          input: { fixed: true },
          startedAt: retriedAt,
          executionToken: tokenOf("thread-1"),
        })
        expect(restarted).toMatchObject({
          status: "running",
          attempt: 2,
          restartAttempt: 2,
          input: { fixed: true },
          // The failure that made it restart stays its error until it succeeds.
          error: { message: failure.message },
        })
        expect(restarted.finishedAt).toBeUndefined()
        expect(restarted.restartRequestedAt).toBeUndefined()
        expect(restarted.startedAt.toISOString()).toBe(retriedAt.toISOString())

        // Its next attempt keeps where it restarted.
        const next = await runs.nodes.retry({
          projectId,
          id: "thread-1:node:1",
          error: failure,
          executionToken: tokenOf("thread-1"),
        })
        expect(next).toMatchObject({ attempt: 3, restartAttempt: 2 })
      })
    })

    // Removal proof: drop the `restart_requested_at` condition from a store's restart; the node a
    // dead execution failed restarts, and its run, still running, goes on as if retried.
    test("a failed node restarts only once a retry of its run asked for it", async () => {
      await withRuns(async ({ runs, queue, claim, startNode }) => {
        await queue("crashed")
        await claim("crashed")
        await startNode("crashed", 0)
        await runs.nodes.finish({
          projectId,
          id: "crashed:node:0",
          status: "failed",
          error: failure,
          executionToken: tokenOf("crashed"),
        })

        // The execution died before it failed the run, which is still running.
        const refused = await runs.nodes
          .restart({
            projectId,
            id: "crashed:node:0",
            input: {},
            executionToken: tokenOf("crashed"),
          })
          .catch((error: unknown) => error)
        expect(refused).toBeInstanceOf(WorkflowRunError)
        await expect(
          runs.nodes.getById({ projectId, id: "crashed:node:0" })
        ).resolves.toMatchObject({ status: "failed", attempt: 1 })
      })
    })

    test("only a node that ended without succeeding restarts, for the run's execution", async () => {
      await withRuns(async ({ runs, failedRun, claim }) => {
        await failedRun("thread-1", { succeeded: 1 })
        await runs.retry({ projectId, id: "thread-1", nodeIndex: 1 })
        await claim("thread-1")

        const succeeded = await runs.nodes
          .restart({
            projectId,
            id: "thread-1:node:0",
            input: {},
            executionToken: tokenOf("thread-1"),
          })
          .catch((error: unknown) => error)
        expect(succeeded).toBeInstanceOf(WorkflowRunError)

        const stale = await runs.nodes
          .restart({ projectId, id: "thread-1:node:1", input: {}, executionToken: "an-older-one" })
          .catch((error: unknown) => error)
        expect(stale).toBeInstanceOf(WorkflowRunError)
        await expect(
          runs.nodes.getById({ projectId, id: "thread-1:node:1" })
        ).resolves.toMatchObject({ status: "failed", attempt: 1 })
      })
    })

    // Removal proof: drop the detach from a store's `children.queue`; the node counts six children
    // and the replaced items twice.
    test("a restarted node's new children replace the ended ones of its earlier attempt", async () => {
      await withRuns(async (retry) => {
        const { runs, queueChildren, fail, claim } = retry
        await startParent(retry)
        await queueChildren("history", [0, 1, 2])
        for (const item of [0, 1, 2]) {
          await claimChild(retry, childId("history", item))
          await runs.finish({
            projectId,
            id: childId("history", item),
            executionToken: tokenOf(childId("history", item)),
            ...(item === 1
              ? { status: "succeeded" as const, output: {} }
              : { status: "failed" as const, error: failure }),
          })
        }
        await fail("history")
        await runs.retry({ projectId, id: "history", nodeIndex: 1 })
        await claim("history")
        await runs.nodes.restart({
          projectId,
          id: "history:node:1",
          input: { items: 3 },
          executionToken: tokenOf("history"),
        })

        await queueChildren("history", [0, 2], { replaces: true })

        const counts = await runs.children.count({
          projectId,
          parentNodeRunId: "history:node:1",
        })
        expect(counts).toMatchObject({ total: 3, queued: 2, succeeded: 1, failed: 0 })

        // A replaced child keeps its parent, not its node: retrying it alone is refused.
        const replaced = await runs.getById({ projectId, id: childId("history", 0) })
        expect(replaced).toMatchObject({ status: "failed", parentRunId: "history" })
        expect(replaced?.parentNodeRunId).toBeUndefined()
        const all = await runs.list({ projectId, parentRunId: "history" })
        expect(all.total).toBe(5)

        const refused = await runs
          .retry({ projectId, id: childId("history", 0), nodeIndex: 0 })
          .catch((error: unknown) => error)
        expect(refused).toBeInstanceOf(WorkflowRunError)
      })
    })

    /** `history`'s node 1 restarted by a retry, after its children 0 and 2 failed and 1 succeeded. */
    const restartedForEach = async (retry: RetryContext) => {
      const { runs, queueChildren, fail, claim } = retry
      await startParent(retry)
      await queueChildren("history", [0, 1, 2], { siblingLimit: 2 })

      for (const item of [0, 1, 2]) {
        await claimChild(retry, childId("history", item))
        await runs.finish({
          projectId,
          id: childId("history", item),
          executionToken: tokenOf(childId("history", item)),
          ...(item === 1
            ? { status: "succeeded" as const, output: {} }
            : { status: "failed" as const, error: failure }),
        })
      }

      await fail("history")
      await runs.retry({ projectId, id: "history", nodeIndex: 1 })
      await claim("history")
      await runs.nodes.restart({
        projectId,
        id: "history:node:1",
        input: { items: 3 },
        executionToken: tokenOf("history"),
      })
    }

    // Removal proof: drop the refusal of in-flight children from a store's `children.queue`; the
    // batch detaches the retried child (in memory), or fails with a bare `WorkflowRunError`.
    test("a child retried alone after its node restarted stays the node's, counted once", async () => {
      await withRuns(async (retry) => {
        const { runs, queueChildren } = retry
        await restartedForEach(retry)

        // The node has read its ended children and replaced item 2 in a first batch. A retry of
        // child 0 alone takes it up before the batch that replaces it.
        await queueChildren("history", [2], { replaces: true, siblingLimit: 2 })
        const child = await runs.retry({
          projectId,
          id: childId("history", 0),
          nodeIndex: 0,
          retriedAt,
        })
        expect(child).toMatchObject({ status: "queued", parentNodeRunId: "history:node:1" })
        expect(child.admittedAt).toBeInstanceOf(Date)

        const refused = await queueChildren("history", [0], {
          replaces: true,
          siblingLimit: 2,
        }).catch((error: unknown) => error)
        expect(refused).toBeInstanceOf(WorkflowReplacedChildRetriedError)
        expect(refused).toMatchObject({ runIds: [childId("history", 0)] })
        await expect(runs.getById({ projectId, id: childId("history", 0, 2) })).resolves.toBeNull()

        // The retried child keeps item 0, beside item 2's replacement; both hold a slot.
        await expect(
          runs.children.count({ projectId, parentNodeRunId: "history:node:1" })
        ).resolves.toMatchObject({ total: 3, queued: 2, succeeded: 1, failed: 0 })
        await expect(
          runs.getById({ projectId, id: childId("history", 2, 2) })
        ).resolves.toMatchObject({ admittedAt: expect.any(Date) })

        // The node counts each once: the parent wakes when the last of the two ends, not before.
        // Claims take the replacement first: it was queued before the retry.
        await runs.park({
          projectId,
          id: "history",
          nodeRunId: "history:node:1",
          reason: "children",
          executionToken: tokenOf("history"),
        })
        for (const id of [childId("history", 2, 2), childId("history", 0)]) {
          const before = await runs.getById({ projectId, id: "history" })
          expect(before?.wait?.wakeAt).toBeUndefined()

          await claimChild(retry, id)
          await runs.finish({
            projectId,
            id,
            status: "succeeded",
            output: {},
            executionToken: tokenOf(id),
          })
        }
        const parent = await runs.getById({ projectId, id: "history" })
        expect(parent?.wait?.wakeAt).toBeInstanceOf(Date)
      })
    })

    test("a child retried alone and the batch that replaces it, at once: one of them wins", async () => {
      await withRuns(async (retry) => {
        const { runs, queueChildren } = retry
        await restartedForEach(retry)
        await queueChildren("history", [2], { replaces: true, siblingLimit: 2 })

        const [retried, replaced] = await Promise.allSettled([
          runs.retry({ projectId, id: childId("history", 0), nodeIndex: 0, retriedAt }),
          queueChildren("history", [0], { replaces: true, siblingLimit: 2 }),
        ])

        const counts = await runs.children.count({
          projectId,
          parentNodeRunId: "history:node:1",
        })
        expect(counts).toMatchObject({ total: 3, queued: 2, succeeded: 1, failed: 0 })

        if (retried.status === "fulfilled") {
          expect(replaced.status === "rejected" ? replaced.reason : null).toBeInstanceOf(
            WorkflowReplacedChildRetriedError
          )
        } else {
          expect(replaced.status).toBe("fulfilled")
          expect(retried.reason).toBeInstanceOf(WorkflowRunError)
        }
      })
    })

    // Removal proof: drop `isParentBusy` from `assertMayRetryRun`; the retry while the node runs
    // with every child ended is taken, and the node ends on the count it read before it.
    test("a child is retried while its node waits, never while it runs with no child in progress", async () => {
      await withRuns(async (retry) => {
        const { runs, queueChildren } = retry
        await startParent(retry)
        await queueChildren("history", [0, 1])
        for (const item of [0, 1]) {
          await claimChild(retry, childId("history", item))
          await runs.finish({
            projectId,
            id: childId("history", item),
            executionToken: tokenOf(childId("history", item)),
            ...(item === 1
              ? { status: "succeeded" as const, output: {} }
              : { status: "failed" as const, error: failure }),
          })
        }

        // The node runs, about to end on what it counted: the retry would come after its count.
        const busy = await runs
          .retry({ projectId, id: childId("history", 0), nodeIndex: 0, retriedAt })
          .catch((error: unknown) => error)
        expect(busy).toBeInstanceOf(WorkflowRunError)
        await expect(
          runs.children.count({ projectId, parentNodeRunId: "history:node:1" })
        ).resolves.toMatchObject({ queued: 0, failed: 1 })

        // Parked, it counts its children again when it resumes: the retry is taken.
        await runs.park({
          projectId,
          id: "history",
          nodeRunId: "history:node:1",
          reason: "children",
          executionToken: tokenOf("history"),
        })
        await expect(
          runs.retry({ projectId, id: childId("history", 0), nodeIndex: 0, retriedAt })
        ).resolves.toMatchObject({ status: "queued", parentNodeRunId: "history:node:1" })
      })
    })

    test("a child still active is never replaced", async () => {
      await withRuns(async (retry) => {
        const { runs, queueChildren } = retry
        await startParent(retry)
        await queueChildren("history", [0])

        const refused = await queueChildren("history", [0], { replaces: true }).catch(
          (error: unknown) => error
        )
        expect(refused).toBeInstanceOf(WorkflowRunError)
        await expect(runs.getById({ projectId, id: childId("history", 0, 2) })).resolves.toBeNull()
      })
    })
  })
}
