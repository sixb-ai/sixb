import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { InMemoryQueues, migrateStorage, type SixbHost } from "@sixb/core"
import type { WorkflowRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { SQL } from "bun"
import type { PostgresStorage } from "../../../storage/pg/src"
import { WorkflowWorker } from "../../workflow-worker/src"
import { createSixbApi, SixbServer } from "../src/server"
import {
  classifyEmail,
  classifyHistory,
  createProjectHost,
  world,
} from "./fixtures/workflow-run-retries/project"
import { createTestBrowserPolicy } from "./helpers"

// A failed run retried where it failed, on PostgreSQL with real workers: a step that failed on
// every attempt, fixed by a deploy; a nightly pass whose child runs failed on 3 threads of 100; a
// filing the ledger refused while it was read-only.
//
// To see what the guards prove, remove one and run this file:
// - `childrenToReplace` in `runChildren`: the restarted `.forEach()` finds its 3 failed children
//   again and fails, and "a nightly pass" times out.
// - the attempt in `workflowActionRunId`: the restarted action node gets the failed action run
//   back, and "a filing" fails again.
// - `isParentBusy` in `assertMayRetryRun` with the retry of a batch without the children retried
//   alone (`queueBatch`, child-dispatch.ts): "retrying a pass, then one of its failed children"
//   fails the pass again.

const projectId = "mailroom"
const thread = { objectTypeId: "EmailThread", primaryId: "thread-417" }

let connectionString: string
const cleanups: (() => Promise<void>)[] = []

beforeAll(() => {
  if (!process.env.DATABASE_URL) {
    throw new Error("Run server E2E tests with bun run test:e2e to provision the test database")
  }
  connectionString = process.env.DATABASE_URL
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()

  world.ledgerReadOnly = false
  world.brokenThreads.clear()
  world.loads = 0
  world.classifications = 0
  world.filed = []
})

async function createSchema(): Promise<string> {
  const schemaName = `workflow_retries_${randomUUID().replaceAll("-", "_")}`
  const { storage } = createProjectHost({ connectionString, schemaName })
  await migrateStorage(storage)
  await storage.close()

  cleanups.push(async () => {
    const sql = new SQL({ url: connectionString, max: 1 })
    try {
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
    } finally {
      await sql.close()
    }
  })
  return schemaName
}

/** A process of the deployment, on one version of the code: its host, its worker and its API. */
async function startProcess(options: {
  readonly schemaName: string
  readonly queues: InMemoryQueues
  readonly version?: "v1" | "v2"
}) {
  const { host, storage } = createProjectHost({ connectionString, ...options })
  const worker = new WorkflowWorker(host, { concurrency: 8 })
  await worker.start()

  const app = createSixbApi(
    new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
  )
  const server = Bun.serve({ port: 0, fetch: (request) => app.fetch(request) })

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    server.stop(true)
    await worker.stop()
    await storage.close()
  }
  cleanups.push(stop)

  return { host, storage, baseUrl: server.url.toString(), stop }
}

async function request(host: SixbHost, workflowId: string, runId: string, input: object) {
  await createTestSixb(host).workflows.requestById({ workflowId, runId, input: { ...input } })
}

/** Waits for the run to reach a state the workers write; bounded, never a fixed sleep. */
async function waitForRun(
  storage: PostgresStorage,
  runId: string,
  reached: (run: WorkflowRunRecord | null) => boolean,
  timeoutMs = 30_000
): Promise<WorkflowRunRecord> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const run = await storage.workflowRuns.getById({ projectId, id: runId })
    if (reached(run) && run) return run
    if (Date.now() > deadline) {
      throw new Error(`[Test] Run '${runId}' is still ${run?.status ?? "missing"}.`)
    }
    await Bun.sleep(20)
  }
}

const failed = (run: WorkflowRunRecord | null) => run?.status === "failed"
const succeeded = (run: WorkflowRunRecord | null) => run?.status === "succeeded"

function post(baseUrl: string, path: string) {
  return fetch(new URL(path, baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
}

describe("retrying a failed run on PostgreSQL", () => {
  test("a step that failed on every attempt, fixed by a deploy, restarts where it failed", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()

    const v1 = await startProcess({ schemaName, queues, version: "v1" })
    await request(v1.host, "classify-email", "email-417", { thread })
    await waitForRun(v1.storage, "email-417", failed)
    expect(world.classifications).toBe(2)
    await v1.stop()

    // The deploy: v2 fixes the step, in the same shape.
    const v2 = await startProcess({ schemaName, queues, version: "v2" })
    const detail = await fetch(new URL("api/workflow-runs/email-417", v2.baseUrl))
    expect((await detail.json()).run.retry).toEqual({
      retryable: true,
      nodeIndex: 1,
      node: { type: "step", id: "classify", key: "classify" },
    })

    const retried = await post(v2.baseUrl, "api/workflow-runs/email-417/retry")
    expect(retried.status).toBe(202)
    expect(await retried.json()).toMatchObject({
      nodeIndex: 1,
      run: { id: "email-417", status: "queued" },
    })

    const run = await waitForRun(v2.storage, "email-417", succeeded)
    expect(run.output).toEqual({ kind: "invoice", subject: "Invoice thread-417" })
    expect(world.loads).toBe(1)
    expect(world.classifications).toBe(3)
    expect(world.filed).toEqual(["Invoice thread-417"])

    const { nodes } = await v2.storage.workflowRuns.nodes.list({
      projectId,
      workflowRunId: "email-417",
      order: "asc",
    })
    expect(nodes.map((node) => [node.nodeId, node.status, node.attempt])).toEqual([
      ["load-thread", "succeeded", 1],
      ["classify", "succeeded", 3],
      ["file-invoice", "succeeded", 1],
    ])
    expect(nodes[2]?.output).toEqual({ actionRunId: "email-417:action:2" })

    // Retrying it again is refused, and says why.
    const again = await post(v2.baseUrl, "api/workflow-runs/email-417/retry")
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ reason: "not_failed" })
    const missing = await post(v2.baseUrl, "api/workflow-runs/nowhere/retry")
    expect(missing.status).toBe(404)
  }, 60_000)

  test("a nightly pass with 3 of 100 child runs failed starts only those 3 again", async () => {
    const schemaName = await createSchema()
    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })
    for (const id of ["t3", "t50", "t99"]) world.brokenThreads.add(id)

    await request(host, classifyHistory.id, "nightly", { count: 100 })
    const first = await waitForRun(storage, "nightly", failed, 60_000)
    expect(first.error).toMatchObject({ code: "workflow.child_failed" })

    world.brokenThreads.clear()
    const retry = await createTestSixb(host).workflows.runs.retry("nightly")
    expect(retry?.nodeIndex).toBe(1)

    const run = await waitForRun(storage, "nightly", succeeded, 60_000)
    expect(run.output).toEqual({ line: "100 classified, 0 failed" })

    const all = await storage.workflowRuns.list({ projectId, parentRunId: "nightly", limit: 200 })
    expect(all.total).toBe(103)

    const current = await storage.workflowRuns.list({
      projectId,
      parentNodeRunId: "nightly:node:1",
      limit: 200,
    })
    expect(current.total).toBe(100)
    expect(
      current.runs
        .filter((child) => child.id.includes(":attempt:"))
        .map((child) => child.id)
        .sort()
    ).toEqual([
      "nightly:workflow:1:attempt:2:3",
      "nightly:workflow:1:attempt:2:50",
      "nightly:workflow:1:attempt:2:99",
    ])
    await expect(
      storage.workflowRuns.children.count({ projectId, parentNodeRunId: "nightly:node:1" })
    ).resolves.toMatchObject({ total: 100, succeeded: 100, failed: 0 })
  }, 90_000)

  test("retrying a pass, then one of its failed children, leaves the pass to succeed", async () => {
    const schemaName = await createSchema()
    const { host, storage, baseUrl } = await startProcess({
      schemaName,
      queues: new InMemoryQueues(),
    })
    for (const id of ["t1", "t3"]) world.brokenThreads.add(id)

    await request(host, classifyHistory.id, "backfill", { count: 4 })
    await waitForRun(storage, "backfill", failed)
    world.brokenThreads.clear()

    // The restarted node's read of the children it replaces returns only once the child's own
    // retry has been answered, as an operator retrying every failed run of a list gets it.
    const lookup = { armed: true, reached: Promise.withResolvers<void>() }
    const release = Promise.withResolvers<void>()
    const list = storage.workflowRuns.list.bind(storage.workflowRuns)
    storage.workflowRuns.list = async (input) => {
      if (!lookup.armed || !input.parentNodeRunId || !input.statuses?.includes("failed")) {
        return list(input)
      }

      lookup.armed = false
      const page = await list(input)
      lookup.reached.resolve()
      await release.promise
      return page
    }
    cleanups.push(async () => release.resolve())

    expect((await post(baseUrl, "api/workflow-runs/backfill/retry")).status).toBe(202)
    await lookup.reached.promise
    // The node is between its read of the children and its first batch: the child waits for it.
    const child = await post(baseUrl, "api/workflow-runs/backfill:workflow:1:1/retry")
    release.resolve()
    expect(child.status).toBe(409)
    expect(await child.json()).toMatchObject({ reason: "parent_busy" })

    // Guard proof: drop `isParentBusy` from `assertMayRetryRun` and rethrow
    // `WorkflowReplacedChildRetriedError` in `queueBatch` (child-dispatch.ts); the pass fails
    // again, and its end cancels the child retried alone.
    const run = await waitForRun(
      storage,
      "backfill",
      (current) =>
        current?.status !== "queued" &&
        current?.status !== "running" &&
        current?.status !== "waiting"
    )
    expect(run).toMatchObject({ status: "succeeded", output: { line: "4 classified, 0 failed" } })

    // The pass started items 1 and 3 again, under the node's new attempt.
    const current = await storage.workflowRuns.list({
      projectId,
      parentNodeRunId: "backfill:node:1",
      order: "asc",
    })
    expect(current.runs.map((run) => `${run.id}:${run.status}`).sort()).toEqual([
      "backfill:workflow:1:0:succeeded",
      "backfill:workflow:1:2:succeeded",
      "backfill:workflow:1:attempt:2:1:succeeded",
      "backfill:workflow:1:attempt:2:3:succeeded",
    ])
  }, 90_000)

  test("a filing the ledger refused asks the action afresh once retried", async () => {
    const schemaName = await createSchema()
    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })
    world.ledgerReadOnly = true

    await request(host, classifyEmail("v2").id, "email-418", {
      thread: { objectTypeId: "EmailThread", primaryId: "thread-418" },
    })
    await waitForRun(storage, "email-418", failed)

    world.ledgerReadOnly = false
    await createTestSixb(host).workflows.runs.retry("email-418")
    await waitForRun(storage, "email-418", succeeded)

    const filing = await storage.workflowRuns.nodes.getById({ projectId, id: "email-418:node:2" })
    expect(filing).toMatchObject({
      attempt: 2,
      output: { actionRunId: "email-418:action:2:attempt:2" },
    })
    expect(world.loads).toBe(1)
    expect(world.filed).toEqual(["Invoice thread-418"])

    const actionRuns = storage.actionRuns
    await expect(
      actionRuns.getById({ projectId, id: "email-418:action:2" })
    ).resolves.toMatchObject({ status: "failed" })
    await expect(
      actionRuns.getById({ projectId, id: "email-418:action:2:attempt:2" })
    ).resolves.toMatchObject({ status: "succeeded" })
  }, 60_000)
})
