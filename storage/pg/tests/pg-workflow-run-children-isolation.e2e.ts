import { afterEach, expect, test } from "bun:test"
import { createTestWorkflowExecution } from "@sixb/core/testing"
import { SQL } from "bun"
import { PostgresStorage } from "../src"
import { createTestStorage, disposeTestStorage, waitForLockWait } from "./helpers"

// What a node's children decide under its row's lock holds whatever isolation the server defaults
// to: on a database that defaults to REPEATABLE READ, the last of many children ending at once
// wakes its parent, and a batch or a park that a caller opens as `storage.transaction(...)` locks
// the node after a sibling's end without failing.
//
// Reproduce: open transactions with a bare `BEGIN` again in `runPgTransaction` (transactions.ts).
// The ends of one node's children then read snapshots taken before each other's commits and fail
// with serialization errors, and so do the batch and the park.

const projectId = "children-isolation"
const claimedAt = new Date("2100-06-01T12:00:00.000Z")
const later = new Date("2100-06-01T12:10:00.000Z")
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A test database whose sessions default to REPEATABLE READ, and a store on it. */
async function repeatableReadStorage(max = 40) {
  const { storage: template, connectionString, schemaName } = await createTestStorage()
  cleanups.push(() => disposeTestStorage(template))

  const database = new URL(connectionString).pathname.slice(1)
  const admin = new SQL({ url: process.env.DATABASE_URL ?? "", max: 1 })
  await admin.unsafe(
    `ALTER DATABASE "${database}" SET default_transaction_isolation = 'repeatable read'`
  )
  await admin.close()

  const check = new SQL({ url: connectionString, max: 1 })
  const [shown] = await check.unsafe("SHOW default_transaction_isolation")
  await check.close()
  expect(shown).toEqual({ default_transaction_isolation: "repeatable read" })

  const open = () => {
    const storage = new PostgresStorage({ connectionString, schemaName, max })
    cleanups.push(() => storage.close())
    return storage
  }
  return { storage: open(), other: open(), connectionString, schemaName }
}

/** A parent running node 0, a forEach of `items` children, its first two queued, the first running. */
async function parentWithTwoChildren(storage: PostgresStorage) {
  const runs = storage.workflowRuns
  const exec = (id: string, workflowId: string) =>
    createTestWorkflowExecution(storage.executions, { projectId, workflowId, runId: id })
  const later = new Date("2100-06-01T12:10:00.000Z")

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
    execution: { token: "pt", queueLeaseExpiresAt: later },
    claimedAt,
  })
  await runs.nodes.start({
    projectId,
    id: "p:node:0",
    workflowRunId: "p",
    workflowId: "parent",
    nodeIndex: 0,
    nodeType: "forEach",
    nodeId: "each",
    nodeKey: "each",
    input: { items: 3 },
    executionToken: "pt",
  })

  const child = async (item: number) => {
    const id = `p:workflow:0:${item}`
    return {
      id,
      workflowId: "child",
      executionId: await exec(id, "child"),
      input: {},
      itemIndex: item,
    }
  }
  await runs.children.queue({
    projectId,
    parentRunId: "p",
    parentNodeRunId: "p:node:0",
    executionToken: "pt",
    siblingLimit: 2,
    runs: [await child(0), await child(1)],
  })
  await runs.startOrReclaim({
    projectId,
    id: "p:workflow:0:0",
    execution: { token: "c0", queueLeaseExpiresAt: later },
    claimedAt,
  })

  return { child }
}

test("a batch a caller opens as a transaction queues while a sibling ends, at REPEATABLE READ", async () => {
  const { storage, other } = await repeatableReadStorage(10)
  const { child } = await parentWithTwoChildren(storage)
  const third = await child(2)

  // As `dispatchWorkflowChildren` does: one transaction, its snapshot taken before the batch.
  const error = await storage
    .transaction(async (tx) => {
      await tx.executions.getById({ projectId, id: third.executionId })
      await other.workflowRuns.finish({
        projectId,
        id: "p:workflow:0:0",
        executionToken: "c0",
        status: "succeeded",
        output: {},
      })
      return tx.workflowRuns?.children.queue({
        projectId,
        parentRunId: "p",
        parentNodeRunId: "p:node:0",
        executionToken: "pt",
        siblingLimit: 2,
        runs: [third],
      })
    })
    .then(
      () => null,
      (failure: unknown) => failure
    )

  expect(error).toBeNull()
}, 60_000)

test("a park waits for a sibling's end holding the node, at REPEATABLE READ", async () => {
  const { storage, connectionString, schemaName } = await repeatableReadStorage(10)
  await parentWithTwoChildren(storage)

  // A child's end holds the node's row: it took its counters down and has not committed yet.
  const holder = new SQL({ url: connectionString, max: 1 })
  const reserved = await holder.reserve()
  await reserved.unsafe("BEGIN ISOLATION LEVEL READ COMMITTED")
  await reserved.unsafe(
    `UPDATE "${schemaName}".workflow_node_runs SET children_active = children_active - 1 WHERE id = 'p:node:0'`
  )

  const parked = storage
    .transaction(async (tx) =>
      tx.workflowRuns?.park({
        projectId,
        id: "p",
        nodeRunId: "p:node:0",
        reason: "children",
        executionToken: "pt",
      })
    )
    .then(
      () => null,
      (failure: unknown) => failure
    )
  await waitForLockWait(connectionString, parked)
  await reserved.unsafe("COMMIT")
  reserved.release()
  await holder.close()

  expect(await parked).toBeNull()
}, 60_000)

test("the last of 4 children ending together wakes each of 25 parents at REPEATABLE READ", async () => {
  const { storage } = await repeatableReadStorage()
  const runs = storage.workflowRuns

  const queue = async (id: string, workflowId: string) => ({
    id,
    workflowId,
    executionId: await createTestWorkflowExecution(storage.executions, {
      projectId,
      workflowId,
      runId: id,
    }),
  })

  const children: string[] = []
  for (let parent = 0; parent < 25; parent++) {
    const parentId = `history-${parent}`
    const nodeRunId = `${parentId}:node:0`
    await runs.queue({ ...(await queue(parentId, "history")), projectId, input: {} })
    await runs.startOrReclaim({
      projectId,
      id: parentId,
      execution: { token: parentId, queueLeaseExpiresAt: later },
      claimedAt,
    })
    await runs.nodes.start({
      projectId,
      id: nodeRunId,
      workflowRunId: parentId,
      workflowId: "history",
      nodeIndex: 0,
      nodeType: "forEach",
      nodeId: "classify",
      nodeKey: "classify",
      input: { items: 4 },
      executionToken: parentId,
    })

    const batch = []
    for (let item = 0; item < 4; item++) {
      const child = await queue(`${parentId}:workflow:0:${item}`, "classify")
      batch.push({ ...child, input: {}, itemIndex: item })
    }
    await runs.children.queue({
      projectId,
      parentRunId: parentId,
      parentNodeRunId: nodeRunId,
      executionToken: parentId,
      siblingLimit: 4,
      runs: batch,
    })
    for (const child of batch) {
      await runs.startOrReclaim({
        projectId,
        id: child.id,
        execution: { token: child.id, queueLeaseExpiresAt: later },
        claimedAt,
      })
      children.push(child.id)
    }

    await runs.park({
      projectId,
      id: parentId,
      nodeRunId,
      reason: "children",
      executionToken: parentId,
    })
  }

  await Promise.all(
    children.map((id) =>
      runs.finish({ projectId, id, executionToken: id, status: "succeeded", output: {} })
    )
  )

  const parents = await runs.list({ projectId, workflowId: "history", limit: 100 })
  const woken = parents.runs.filter((run) => run.wait?.wakeAt !== undefined)
  expect(woken).toHaveLength(25)
}, 60_000)

// Reproduce: drop `assertJoinable` from `runPgTransaction` (transactions.ts). The end then joins
// the serializable transaction, and decides on a snapshot older than the commits before it.
test("an operation that needs READ COMMITTED refuses to join a SERIALIZABLE transaction", async () => {
  const { storage } = await repeatableReadStorage(4)
  await parentWithTwoChildren(storage)

  const refused = await storage
    .transaction(
      async (tx) =>
        tx.workflowRuns?.finish({
          projectId,
          id: "p:workflow:0:0",
          executionToken: "c0",
          status: "succeeded",
          output: {},
        }),
      { isolation: "serializable" }
    )
    .catch((error: unknown) => error)

  expect(refused).toBeInstanceOf(Error)
  expect((refused as Error).message).toContain("needs READ COMMITTED")
  await expect(
    storage.workflowRuns.getById({ projectId, id: "p:workflow:0:0" })
  ).resolves.toMatchObject({ status: "running" })
}, 60_000)
