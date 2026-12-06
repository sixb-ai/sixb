import { describe, expect, test } from "bun:test"
import { InMemoryStorage, type Storage } from "../src"
import type { SixbFailure } from "../src/errors/types"
import {
  claimTestWorkflowRun,
  createTestAgentExecution,
  createTestWorkflowExecution,
} from "../src/testing"
import { cancelWorkflowRunWithWaits } from "../src/workflows/cancel"

const projectId = "workflow-cancel"
const failure = {
  code: "runtime.cancelled",
  message: "Execution was cancelled.",
  retryable: false,
  at: "2026-11-29T10:00:00.000Z",
} as const satisfies SixbFailure<"runtime.cancelled">

describe("cancelWorkflowRunWithWaits", () => {
  // Before the fix an agent step parked between the cancel's first read and its locks stayed
  // queued on the cancelled run: reproduce by dropping `nodeRunIds` from `cancelOnce` in
  // workflows/cancel.ts.
  test("ends an agent step that parked while the cancel read the run's nodes", async () => {
    const storage = new InMemoryStorage()
    await parkOnAgentStep(storage, "run")

    const cancelled = await cancelWorkflowRunWithWaits(missingTheFirstPark(storage), {
      projectId,
      runId: "run",
      cancelledAt: new Date("2026-11-29T10:00:00.000Z"),
      error: failure,
      agentError: () => failure,
    })

    const agentStep = await storage.workflowRuns.agentNodes.getByNodeRunId({
      projectId,
      nodeRunId: "run:node:0",
    })
    expect(cancelled.run.status).toBe("cancelled")
    expect(cancelled.nodes.map((node) => `${node.id}:${node.status}`)).toEqual([
      "run:node:0:cancelled",
    ])
    expect(agentStep?.status).toBe("cancelled")
  })
})

/** Storage whose first transaction lists no node of the run, as if it read before the park. */
function missingTheFirstPark(storage: Storage): Storage {
  let first = true
  const transaction: Storage["transaction"] = (run, options) =>
    storage.transaction((tx) => {
      const runs = tx.workflowRuns
      if (!first || !runs) return run(tx)

      first = false
      const nodes = new Proxy(runs.nodes, {
        get: (store, name) =>
          name === "list"
            ? async () => ({ nodes: [], hasMore: false, total: 0 })
            : bound(store, name),
      })
      const stale = new Proxy(runs, {
        get: (store, name) => (name === "nodes" ? nodes : bound(store, name)),
      })

      return run(
        new Proxy(tx, {
          get: (target, name) => (name === "workflowRuns" ? stale : bound(target, name)),
        })
      )
    }, options)

  return new Proxy(storage, {
    get: (target, name) => (name === "transaction" ? transaction : bound(target, name)),
  })
}

function bound(target: object, property: string | symbol): unknown {
  const value: unknown = Reflect.get(target, property)
  return typeof value === "function" ? value.bind(target) : value
}

async function parkOnAgentStep(storage: InMemoryStorage, id: string): Promise<void> {
  const runs = storage.workflowRuns
  const workflowId = "resolve-invoice"
  const nodeRunId = `${id}:node:0`
  const actorId = "invoice-resolver"

  const executionId = await createTestWorkflowExecution(storage.executions, {
    projectId,
    workflowId,
    runId: id,
  })
  await runs.queue({ id, projectId, executionId, workflowId, input: {} })
  const { execution } = await claimTestWorkflowRun(runs, { projectId, id })

  await runs.nodes.start({
    id: nodeRunId,
    projectId,
    workflowRunId: id,
    workflowId,
    nodeIndex: 0,
    nodeType: "agent",
    nodeId: "resolve-invoice",
    nodeKey: "resolveInvoice",
    input: {},
    executionToken: execution.token,
  })
  await runs.park({
    projectId,
    id,
    nodeRunId,
    reason: "agent",
    executionToken: execution.token,
  })

  const agentExecutionId = await createTestAgentExecution(storage, {
    projectId,
    actorId,
    runId: nodeRunId,
    sourceExecutionId: executionId,
  })
  await runs.agentNodes.create({
    projectId,
    nodeRunId,
    executionId: agentExecutionId,
    actorId,
    prompt: "Resolve the invoice.",
  })
}
