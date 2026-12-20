import { expect, test } from "bun:test"
import { InMemoryStorage, type Storage, type StorageTransaction } from "../src"
import {
  claimTestWorkflowRun,
  createTestWorkflowExecution,
  dieLogging,
  readLoggedEvents,
} from "../src/testing"
import { cancelWorkflowChildren, cancelWorkflowRunWithWaits } from "../src/workflows/cancel"

const projectId = "cancel-children"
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
  const { storage, ids } = await startChildren()
  const runs = storage.workflowRuns
  for (const id of ids) await claimTestWorkflowRun(runs, { projectId, id })
  await runs.cancel({ projectId, id: "p" })

  // The last child, which a page lists first, cannot be cancelled now: its cancel fails inside the
  // cascade's transaction.
  const flaky = {
    workflowRuns: runs,
    executions: storage.executions,
    transaction: <T>(
      write: (tx: StorageTransaction) => Promise<T>,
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
    })
    more = ended.more
  }

  const statuses = await Promise.all(
    ids.map(async (id) => (await runs.getById({ projectId, id }))?.status)
  )
  expect(statuses).toEqual(["cancelled", "cancelled", "running"])
})

// A process that dies between the cancel and its events left children cancelled that nobody heard
// of. Reproduce: end them in `cancelOnce` or `cancelQueuedChildren` and log their events after.
test("a process that dies cancelling children leaves them to the next, which says each ended once", async () => {
  const { storage, ids } = await startChildren()
  const [runningId = ""] = ids
  const { execution } = await claimTestWorkflowRun(storage.workflowRuns, {
    projectId,
    id: runningId,
  })
  await storage.workflowRuns.nodes.start({
    projectId,
    id: `${runningId}:node:0`,
    workflowRunId: runningId,
    workflowId: "child",
    nodeIndex: 0,
    nodeType: "step",
    nodeId: "classify",
    nodeKey: "classify",
    input: {},
    executionToken: execution.token,
  })

  const cancelled = {
    projectId,
    cancelledAt: new Date(),
    error,
    agentError: () => error,
  }
  const statuses = async () =>
    (await Promise.all(ids.map((id) => storage.workflowRuns.getById({ projectId, id })))).map(
      (run) => run?.status
    )

  for (const cancel of [
    () => cancelWorkflowRunWithWaits(storage, { ...cancelled, runId: runningId }),
    () => cancelWorkflowChildren(storage, { ...cancelled, parentRunId: "p", budget: 200 }),
  ]) {
    const before = await statuses()
    const process = dieLogging(storage, "workflow.run.finished")
    await cancel().catch(() => {})
    expect(process.died).toBe(true)
    expect(await statuses()).toEqual(before)

    process.revive()
    await cancel()
  }

  expect(await statuses()).toEqual(["cancelled", "cancelled", "cancelled"])
  const events = await readLoggedEvents(storage, projectId)
  expect(events.map(({ type, payload }) => [type, (payload as { runId: string }).runId])).toEqual([
    ["workflow.run.node.finished", runningId],
    ...ids.map((id) => ["workflow.run.finished", id]),
  ])
})

/** Run `p`, running on a node that started three children, still queued. */
async function startChildren(): Promise<{
  readonly storage: InMemoryStorage
  readonly ids: readonly string[]
}> {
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
  const parent = await claimTestWorkflowRun(runs, { projectId, id: "p" })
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
    executionToken: parent.execution.token,
  })

  const ids = ["p:workflow:0:a", "p:workflow:0:b", "p:workflow:0:c"]
  const children = []
  for (const id of ids)
    children.push({ id, workflowId: "child", executionId: await exec(id, "child"), input: {} })
  await runs.children.queue({
    projectId,
    parentRunId: "p",
    parentNodeRunId: "p:node:0",
    executionToken: parent.execution.token,
    runs: children,
  })

  return { storage, ids }
}
