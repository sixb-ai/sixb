import { describe, expect, test } from "bun:test"
import { defineWorkflow, defineWorkflowStep, type JsonValue } from "@sixb/core"
import {
  cancelWorkflowRunWithWaits,
  wakeAfterWorkflowRunEnded,
} from "@sixb/core/internal/workflows"
import type { WorkflowNodeRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import {
  children,
  classifyThread,
  createHost,
  ended,
  failing,
  gates,
  nodeOf,
  opens,
  report,
  runs,
  start,
  threads,
  useChildrenFixture,
  waitFor,
} from "./children-fixture"

useChildrenFixture()

const listThreads = defineWorkflowStep("list-threads")
  .input({ count: "integer" })
  .output({ ids: { type: "array", items: "string" } })
  .run(({ input }) => ({ ids: Array.from({ length: input.count }, (_, index) => `t${index}`) }))

function classifyHistory(
  options: { concurrency?: number; allowFailures?: boolean; results?: boolean } = {}
) {
  return defineWorkflow("classify-history")
    .input({ count: "integer" })
    .then(listThreads)
    .forEach(classifyThread, ({ steps }) => threads(steps.listThreads.ids), options)
    .then(report)
}

/** The most children whose step overlapped at one time, from the node runs' recorded times. */
function mostAtOnce(nodes: readonly WorkflowNodeRunRecord[]): number {
  const edges = nodes.flatMap((node) => [
    { at: node.startedAt.getTime(), delta: 1 },
    { at: (node.finishedAt ?? new Date(8.64e15)).getTime(), delta: -1 },
  ])
  edges.sort((left, right) => left.at - right.at || left.delta - right.delta)

  let current = 0
  let most = 0
  for (const edge of edges) {
    current += edge.delta
    most = Math.max(most, current)
  }
  return most
}

describe(".forEach(childWorkflow, items)", () => {
  // The claim's hold is proven by removal in the storage contract ("a child waits for room among
  // its node's children"); here, end to end, the steps' recorded times never overlap by more.
  test("runs one child per item, never more than `concurrency` at once", async () => {
    const workflow = classifyHistory({ concurrency: 3 })
    const host = createHost([workflow, classifyThread])
    await createTestSixb(host).workflows.requestById({
      workflowId: workflow.id,
      runId: "history",
      input: { count: 25 },
    })
    await start(host, 8)

    const parent = await ended(host, "history")
    expect(parent.status).toBe("succeeded")
    expect(parent.output).toEqual({ line: "25 classified, 0 failed" })

    const node = await nodeOf(host, "history", "classify-thread")
    expect(node).toMatchObject({ nodeType: "forEach", input: { items: 25 } })

    const started = await children(host, "history")
    expect(started).toHaveLength(25)
    expect(started.map((child) => child.id).sort()).toEqual(
      Array.from({ length: 25 }, (_, index) => `history:workflow:1:${index}`).sort()
    )

    const steps = await runs(host).nodes.list({ projectId: host.id, nodeId: "classify" })
    expect(mostAtOnce(steps.nodes)).toBeLessThanOrEqual(3)
  })

  test("one failed child fails the node once every child has ended", async () => {
    failing.add("t3")
    const workflow = classifyHistory({ concurrency: 2 })
    const host = createHost([workflow, classifyThread])
    await createTestSixb(host).workflows.requestById({
      workflowId: workflow.id,
      runId: "history",
      input: { count: 6 },
    })
    await start(host)

    const parent = await ended(host, "history")
    expect(parent.status).toBe("failed")
    expect(parent.error).toMatchObject({
      code: "workflow.child_failed",
      details: { childRunId: "history:workflow:1:3" },
    })

    // No fail-fast: the children after the failed one ran too.
    const statuses = (await children(host, "history")).map((child) => child.status)
    expect(statuses.filter((status) => status === "succeeded")).toHaveLength(5)
  })

  test("allowFailures counts the failures and goes on", async () => {
    failing.add("t3")
    const workflow = classifyHistory({ allowFailures: true })
    const host = createHost([workflow, classifyThread])
    await createTestSixb(host).workflows.requestById({
      workflowId: workflow.id,
      runId: "history",
      input: { count: 6 },
    })
    await start(host)

    expect((await ended(host, "history")).output).toEqual({ line: "5 classified, 1 failed" })
  })

  // Reproduce: count only `counts.failed` in the node's finish (for-each-node-executor.ts); the
  // node succeeds with `failed: 0`, and allowFailures reads "6 classified, 0 failed".
  test("a cancelled child fails the node as a failed one does, and counts with allowFailures", async () => {
    for (const allowFailures of [false, true]) {
      let open = () => {}
      gates.set(
        "t3",
        new Promise<void>((resolve) => {
          open = resolve
        })
      )
      opens.push(() => open())

      const workflow = classifyHistory({ allowFailures })
      const host = createHost([workflow, classifyThread])
      await createTestSixb(host).workflows.requestById({
        workflowId: workflow.id,
        runId: "history",
        input: { count: 6 },
      })
      await start(host)

      // Someone cancels item 3's run while it runs.
      const child = "history:workflow:1:3"
      await waitFor(
        async () =>
          (await runs(host).getById({ projectId: host.id, id: child }))?.status === "running"
      )
      const cancelledAt = new Date()
      const error = {
        code: "runtime.cancelled" as const,
        message: "Cancelled.",
        retryable: false,
        at: cancelledAt.toISOString(),
      }
      const { run } = await cancelWorkflowRunWithWaits(host.storage, {
        projectId: host.id,
        runId: child,
        cancelledAt,
        error,
        agentError: () => error,
      })
      await wakeAfterWorkflowRunEnded(host.queues.workflows, runs(host), run)
      open()

      const parent = await ended(host, "history")
      if (allowFailures) {
        expect(parent.output).toEqual({ line: "5 classified, 1 failed" })
      } else {
        expect(parent).toMatchObject({
          status: "failed",
          error: { code: "workflow.child_failed", details: { childRunId: child } },
        })
      }
    }
  })

  test("results lists the outputs in item order, null for a failure", async () => {
    failing.add("t2")
    const collect = defineWorkflow("collect")
      .input({ count: "integer" })
      .then(listThreads)
      .forEach(classifyThread, ({ steps }) => threads(steps.listThreads.ids), {
        results: true,
        allowFailures: true,
        concurrency: 4,
      })
    const host = createHost([collect, classifyThread])
    await createTestSixb(host).workflows.requestById({
      workflowId: collect.id,
      runId: "collect",
      input: { count: 12 },
    })
    await start(host)

    const parent = await ended(host, "collect")
    expect(parent.output).toEqual({
      succeeded: 11,
      failed: 1,
      results: Array.from({ length: 12 }, (_, index) =>
        index === 2 ? null : { kind: index === 7 ? "invoice" : "other" }
      ),
    })
  })

  test("no items: the node succeeds at once with nothing started", async () => {
    const workflow = classifyHistory()
    const host = createHost([workflow, classifyThread])
    await createTestSixb(host).workflows.requestById({
      workflowId: workflow.id,
      runId: "history",
      input: { count: 0 },
    })
    await start(host)

    expect((await ended(host, "history")).output).toEqual({ line: "0 classified, 0 failed" })
  })

  test("more than 10,000 items fails the run with a clear error, before starting any", async () => {
    const workflow = classifyHistory()
    const host = createHost([workflow, classifyThread])
    await createTestSixb(host).workflows.requestById({
      workflowId: workflow.id,
      runId: "history",
      input: { count: 10_001 },
    })
    await start(host)

    const parent = await ended(host, "history")
    expect(parent.status).toBe("failed")
    expect(parent.error?.message).toContain("at most 10,000")
    expect(await children(host, "history")).toHaveLength(0)
  })
})

describe("a node recovered while it started its children", () => {
  // Reproduce: compare only the count in `remainingItems` (for-each-node-executor.ts). The node
  // then starts its children from items it never started from, and the run succeeds.
  test("fails with definition_changed when its items changed since it started", async () => {
    const workflow = classifyHistory()
    const host = createHost([workflow, classifyThread])
    const storage = runs(host)
    await createTestSixb(host).workflows.requestById({
      workflowId: workflow.id,
      runId: "history",
      input: { count: 2 },
    })

    // As a worker of the release before left it: the items it hashed are not today's.
    const execution = {
      token: "release-before",
      queueLeaseExpiresAt: new Date(Date.now() + 60_000),
    }
    await storage.startOrReclaim({ projectId: host.id, id: "history", execution })
    const node = (nodeIndex: number, nodeId: string, input: Record<string, JsonValue>) =>
      storage.nodes.start({
        projectId: host.id,
        id: `history:node:${nodeIndex}`,
        workflowRunId: "history",
        workflowId: workflow.id,
        nodeIndex,
        nodeType: nodeIndex === 0 ? "step" : "forEach",
        nodeId,
        nodeKey: nodeIndex === 0 ? "listThreads" : "classifyThread",
        input,
        executionToken: execution.token,
      })
    await node(0, "list-threads", { count: 2 })
    await storage.nodes.finish({
      projectId: host.id,
      id: "history:node:0",
      status: "succeeded",
      output: { ids: ["t0", "t1"] },
      executionToken: execution.token,
    })
    await node(1, "classify-thread", { items: 2, itemsHash: "the items of the release before" })
    await storage.releaseExecution({
      projectId: host.id,
      id: "history",
      executionToken: execution.token,
      spentAttempt: false,
    })

    await start(host)
    const parent = await ended(host, "history")

    expect(parent.status).toBe("failed")
    expect(parent.error?.code).toBe("workflow.definition_changed")
    expect(parent.error?.message).toContain("items changed since the node started")
    expect(await children(host, "history")).toHaveLength(0)
  })
})

describe("cancelling a parent", () => {
  test("ends its children, the queued ones and the ones in progress", async () => {
    let open = () => {}
    const held = new Promise<void>((resolve) => {
      open = resolve
    })
    opens.push(open)
    for (let index = 0; index < 8; index++) gates.set(`t${index}`, held)

    const workflow = classifyHistory({ concurrency: 2 })
    const host = createHost([workflow, classifyThread])
    await createTestSixb(host).workflows.requestById({
      workflowId: workflow.id,
      runId: "history",
      input: { count: 8 },
    })
    await start(host)

    await waitFor(async () => {
      const listed = await children(host, "history")
      return (
        listed.length === 8 && listed.filter((child) => child.status === "running").length === 2
      )
    })

    // Ended as the runs pass or a failed resume ends a run: not through the cancel route.
    const cancelledAt = new Date()
    const error = {
      code: "runtime.cancelled" as const,
      message: "Cancelled.",
      retryable: false,
      at: cancelledAt.toISOString(),
    }
    const { run } = await cancelWorkflowRunWithWaits(host.storage, {
      projectId: host.id,
      runId: "history",
      cancelledAt,
      error,
      agentError: () => error,
    })
    await wakeAfterWorkflowRunEnded(host.queues.workflows, runs(host), run)

    // Its resume job ends the children on a worker; the held ones stay held meanwhile.
    await waitFor(async () =>
      (await children(host, "history")).every((child) => child.status === "cancelled")
    )
    open()

    const statuses = (await children(host, "history")).map((child) => child.status)
    expect(new Set(statuses)).toEqual(new Set(["cancelled"]))
  })
})
