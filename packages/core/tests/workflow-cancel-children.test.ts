import { expect, test } from "bun:test"
import { InMemoryQueues, InMemoryStorage, type Storage } from "../src"
import { createTestWorkflowExecution } from "../src/testing"
import { cancelWorkflowChildren } from "../src/workflows/cancel"

const projectId = "cancel-children"
const claimedAt = new Date("2100-06-01T12:00:00.000Z")
const later = new Date("2100-06-01T12:10:00.000Z")
const error = {
  code: "runtime.cancelled" as const,
  message: "Its parent was cancelled.",
  retryable: false,
  at: "2026-11-29T12:00:00.000Z",
}

// Reproduce: decide `more` from one listed child again, or list a page of `batch` children only.
// The child that cannot be cancelled then fills the page, and the cascade stops with two children
// running that it never tried.
test("a cascade goes on past a child it could not end, until none it has not tried is left", async () => {
  const storage = new InMemoryStorage()
  const runs = storage.workflowRuns
  const exec = (id: string, workflowId: string) =>
    createTestWorkflowExecution(storage.executions, { projectId, workflowId, runId: id })

  await runs.queue({
    id: "p",
    workflowId: "parent",
    executionId: await exec("p", "parent"),
    projectId,
    input: {},
  })
  await runs.startOrReclaim({
    projectId,
    id: "p",
    execution: { token: "p", queueLeaseExpiresAt: later },
    claimedAt,
  })
  await runs.nodes.start({
    projectId,
    id: "p:node:0",
    workflowRunId: "p",
    workflowId: "parent",
    nodeIndex: 0,
    nodeType: "workflow",
    nodeId: "child",
    nodeKey: "child",
    input: {},
    executionToken: "p",
  })

  const ids = ["p:workflow:0:a", "p:workflow:0:b", "p:workflow:0:c"]
  const children = []
  for (const id of ids)
    children.push({ id, workflowId: "child", executionId: await exec(id, "child"), input: {} })
  await runs.children.queue({
    projectId,
    parentRunId: "p",
    parentNodeRunId: "p:node:0",
    executionToken: "p",
    runs: children,
  })
  for (const id of ids) {
    await runs.startOrReclaim({
      projectId,
      id,
      execution: { token: id, queueLeaseExpiresAt: later },
      claimedAt,
    })
  }
  await runs.cancel({ projectId, id: "p" })

  // The last child, which a page lists first, cannot be cancelled now: its cancel fails inside the
  // cascade's transaction.
  const flaky = {
    workflowRuns: runs,
    executions: storage.executions,
    transaction: <T>(
      write: (tx: Storage) => Promise<T>,
      options?: Parameters<Storage["transaction"]>[1]
    ) =>
      storage.transaction((tx) => {
        const txRuns = tx.workflowRuns
        if (!txRuns) throw new Error("[Test] No workflow runs.")
        const cancel = txRuns.cancel.bind(txRuns)
        const workflowRuns = new Proxy(txRuns, {
          get: (target, name) =>
            name === "cancel"
              ? async (input: Parameters<typeof cancel>[0]) => {
                  if (input.id === ids[2]) throw new Error("[Test] It cannot be cancelled now.")
                  return cancel(input)
                }
              : Reflect.get(target, name),
        })
        return write(
          new Proxy(tx, {
            get: (target, name) =>
              name === "workflowRuns" ? workflowRuns : Reflect.get(target, name),
          })
        )
      }, options),
  }

  const queues = new InMemoryQueues()
  const events = { emit: async () => {} }
  let calls = 0
  for (let more = true; more; calls++) {
    if (calls > 10) throw new Error("[Test] The cascade does not end.")
    const ended = await cancelWorkflowChildren(flaky, {
      projectId,
      parentRunId: "p",
      cancelledAt: new Date(),
      error,
      agentError: () => error,
      budget: 1,
      queue: queues.workflows,
      events,
      source: "Test",
    })
    more = ended.more
  }

  const statuses = await Promise.all(
    ids.map(async (id) => (await runs.getById({ projectId, id }))?.status)
  )
  expect(statuses).toEqual(["cancelled", "cancelled", "running"])
})
