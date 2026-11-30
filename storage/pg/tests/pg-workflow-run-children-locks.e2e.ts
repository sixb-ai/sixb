import { afterEach, expect, test } from "bun:test"
import { WorkflowReplacedChildRetriedError } from "@sixb/core/storage"
import { createTestWorkflowExecution } from "@sixb/core/testing"
import { SQL } from "bun"
import type { PostgresStorage } from "../src"
import { createTestStorage, disposeTestStorage, waitForLockWait } from "./helpers"

// The locks a node's children take on PostgreSQL, against what another transaction holds: a cancel
// that has ended the parent and not committed yet, a cancel holding a queued child's row, and a
// retry holding the ended child a batch replaces.

const projectId = "children-locks"
const claimedAt = new Date("2100-06-01T12:00:00.000Z")
const later = new Date("2100-06-01T12:10:00.000Z")
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A parent running node 0, with `items` children queued under `siblingLimit`. */
async function parentWithChildren(storage: PostgresStorage, items: number, siblingLimit?: number) {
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
    nodeType: siblingLimit === undefined ? "workflow" : "forEach",
    nodeId: "child",
    nodeKey: "child",
    input: {},
    executionToken: "p",
  })

  const children = []
  for (let item = 0; item < items; item++) {
    const id = `p:workflow:0:${item}`
    children.push({
      id,
      workflowId: "child",
      executionId: await exec(id, "child"),
      input: {},
      itemIndex: item,
    })
  }
  await runs.children.queue({
    projectId,
    parentRunId: "p",
    parentNodeRunId: "p:node:0",
    executionToken: "p",
    ...(siblingLimit === undefined ? {} : { siblingLimit }),
    runs: children,
  })
}

/** Another session's open transaction, holding what `statement` locked until `commit()`. */
async function holding(connectionString: string, statement: string) {
  const sql = new SQL({ url: connectionString, max: 1 })
  const reserved = await sql.reserve()
  await reserved.unsafe("BEGIN ISOLATION LEVEL READ COMMITTED")
  await reserved.unsafe(statement)
  let open = true
  const commit = async () => {
    if (!open) return
    open = false
    await reserved.unsafe("COMMIT")
    reserved.release()
    await sql.close()
  }
  cleanups.push(commit)
  return commit
}

// Reproduce: drop `FOR SHARE` from `readParentStatus` (pg-workflow-run-storage.ts). The claim then
// reads the parent still running, before the cancel commits, and starts a child of an ended run.
test("an admitted child's claim waits for a cancel of its parent, and leaves the child queued", async () => {
  const { storage, connectionString, schemaName } = await createTestStorage()
  cleanups.push(() => disposeTestStorage(storage))
  await parentWithChildren(storage, 1)

  const commit = await holding(
    connectionString,
    `UPDATE "${schemaName}".workflow_runs SET status = 'cancelled', finished_at = now() WHERE id = 'p'`
  )
  const claim = storage.workflowRuns.startOrReclaim({
    projectId,
    id: "p:workflow:0:0",
    execution: { token: "child", queueLeaseExpiresAt: later },
    claimedAt,
  })
  await waitForLockWait(connectionString, claim)
  await commit()

  await expect(claim).resolves.toMatchObject({ outcome: "settled" })
}, 60_000)

// Reproduce: drop `FOR UPDATE SKIP LOCKED` from `admitChildren` (pg-workflow-run-storage.ts). The
// end then waits on the queued child the cancel holds, which waits on the node the end holds.
test("a child's end admits past a queued sibling a cancel holds, without waiting on it", async () => {
  const { storage, connectionString, schemaName } = await createTestStorage()
  cleanups.push(() => disposeTestStorage(storage))
  await parentWithChildren(storage, 3, 1)
  await storage.workflowRuns.startOrReclaim({
    projectId,
    id: "p:workflow:0:0",
    execution: { token: "c0", queueLeaseExpiresAt: later },
    claimedAt,
  })

  const commit = await holding(
    connectionString,
    `SELECT 1 FROM "${schemaName}".workflow_runs WHERE id = 'p:workflow:0:1' FOR UPDATE`
  )
  let settled = false
  const ended = storage.workflowRuns
    .finish({
      projectId,
      id: "p:workflow:0:0",
      executionToken: "c0",
      status: "succeeded",
      output: {},
    })
    .finally(() => {
      settled = true
    })
  await waitForLockWait(connectionString, ended)
  const endedFirst = settled
  await commit()
  await ended

  expect(endedFirst).toBe(true)
  const admitted = await storage.workflowRuns.list({
    projectId,
    parentNodeRunId: "p:node:0",
    statuses: ["queued"],
    order: "asc",
  })
  expect(admitted.runs.map((run) => [run.id, run.admittedAt !== undefined])).toEqual([
    ["p:workflow:0:1", false],
    ["p:workflow:0:2", true],
  ])
}, 60_000)

// Reproduce: drop the lock `children.queue` takes on the children it replaces before the node
// (pg-workflow-run-storage.ts). The batch then holds the node while it waits on the child, and the
// retry holding the child waits on the node: the retry's node lock times out.
test("a batch that replaces a child waits for a retry of that child, before it takes the node", async () => {
  const { storage, connectionString, schemaName } = await createTestStorage()
  cleanups.push(() => disposeTestStorage(storage))
  await parentWithChildren(storage, 1, 1)
  const runs = storage.workflowRuns
  const child = "p:workflow:0:0"
  await runs.startOrReclaim({
    projectId,
    id: child,
    execution: { token: "c0", queueLeaseExpiresAt: later },
    claimedAt,
  })
  await runs.finish({
    projectId,
    id: child,
    executionToken: "c0",
    status: "failed",
    error: {
      code: "workflow.node_failed",
      message: "Failed.",
      retryable: false,
      at: "2026-06-01T12:01:00.000Z",
    },
  })

  // A retry of the child alone, as `workflowRuns.retry` takes its locks: the child, then the node.
  const sql = new SQL({ url: connectionString, max: 1 })
  const retry = await sql.reserve()
  cleanups.push(async () => {
    retry.release()
    await sql.close()
  })
  await retry.unsafe("BEGIN ISOLATION LEVEL READ COMMITTED")
  await retry.unsafe("SET LOCAL lock_timeout = '2s'")
  await retry.unsafe(`SELECT 1 FROM "${schemaName}".workflow_runs WHERE id = '${child}' FOR UPDATE`)

  const replacement = "p:workflow:0:attempt:2:0"
  const queued = runs.children.queue({
    projectId,
    parentRunId: "p",
    parentNodeRunId: "p:node:0",
    executionToken: "p",
    siblingLimit: 1,
    runs: [
      {
        id: replacement,
        workflowId: "child",
        executionId: await createTestWorkflowExecution(storage.executions, {
          projectId,
          workflowId: "child",
          runId: replacement,
        }),
        input: {},
        itemIndex: 0,
        replaces: child,
      },
    ],
  })
  const refused = queued.catch((error: unknown) => error)
  await waitForLockWait(connectionString, queued)

  await retry.unsafe(
    `UPDATE "${schemaName}".workflow_node_runs SET children_active = children_active + 1 WHERE id = 'p:node:0'`
  )
  await retry.unsafe(
    `UPDATE "${schemaName}".workflow_runs SET status = 'queued', finished_at = NULL WHERE id = '${child}'`
  )
  await retry.unsafe("COMMIT")

  expect(await refused).toBeInstanceOf(WorkflowReplacedChildRetriedError)
  await expect(runs.getById({ projectId, id: replacement })).resolves.toBeNull()
  await expect(runs.getById({ projectId, id: child })).resolves.toMatchObject({
    status: "queued",
    parentNodeRunId: "p:node:0",
  })
}, 60_000)
