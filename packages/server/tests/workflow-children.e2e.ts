import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { InMemoryQueues, migrateStorage, type SixbHost } from "@sixb/core"
import { republishLostRuns } from "@sixb/core/internal/workers"
import { enqueueWorkflowResume } from "@sixb/core/internal/workflows"
import type { WorkflowRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { SQL } from "bun"
import type { PostgresStorage } from "../../../storage/pg/src"
import { WorkflowWorker } from "../../workflow-worker/src"
import { createSixbApi, SixbServer } from "../src/server"
import {
  createProjectHost,
  failingThreads,
  flakyThreads,
  heldThreads,
  holdThread,
  onHeld,
  routeSettled,
  routeThread,
  thread,
} from "./fixtures/workflow-children/project"
import { createTestBrowserPolicy } from "./helpers"

// A workflow runs another, on PostgreSQL with real workers: a thread's classification run as a
// child; its parent cancelled while the child runs; a worker killed while a child runs; a child
// that retries a flaky provider, and one that sleeps.
//
// To see what the guards prove, remove one and run this file:
// - the wake in `settleEndedChildren` (pg-workflow-run-storage.ts): parents wait for their
//   15-minute recheck, and every scenario times out.
// - `cascadeFromEndedRun` in `wakeAfterWorkflowRunEnded`: the child runs on after its parent was
//   cancelled.

const STOPPED_PROCESS = join(import.meta.dir, "fixtures/workflow-children/stop-and-hang.ts")
const PROCESS_BUDGET_MS = 30_000
const SIGKILL_EXIT_CODE = 137
const projectId = "mailbox"

let connectionString: string
const cleanups: (() => Promise<void>)[] = []

beforeAll(() => {
  if (!process.env.DATABASE_URL) {
    throw new Error("Run server E2E tests with bun run test:e2e to provision the test database")
  }
  connectionString = process.env.DATABASE_URL
})

afterEach(async () => {
  for (const held of heldThreads.values()) held.resolve()
  heldThreads.clear()
  failingThreads.clear()
  flakyThreads.clear()
  onHeld.started = () => {}
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function createSchema(): Promise<string> {
  const schemaName = `workflow_children_${randomUUID().replaceAll("-", "_")}`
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

/** A process of the deployment: its host, its workers, and its API when it serves one. */
async function startProcess(options: {
  readonly schemaName: string
  readonly queues: InMemoryQueues
  readonly workers?: number
  readonly concurrency?: number
  readonly api?: boolean
}) {
  const { host, storage } = createProjectHost({
    connectionString,
    schemaName: options.schemaName,
    queues: options.queues,
    poolSize: 12,
  })
  cleanups.push(() => storage.close())

  for (let index = 0; index < (options.workers ?? 1); index++) {
    const worker = new WorkflowWorker(host, { concurrency: options.concurrency ?? 4 })
    await worker.start()
    cleanups.push(() => worker.stop())
  }

  let baseUrl = ""
  if (options.api) {
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )
    const server = Bun.serve({ port: 0, fetch: (request) => app.fetch(request) })
    cleanups.push(() => server.stop(true))
    baseUrl = server.url.toString()
  }

  return { host, storage, baseUrl }
}

async function request(
  host: SixbHost,
  workflowId: string,
  runId: string,
  input: Record<string, unknown>
) {
  await createTestSixb(host).workflows.requestById({ workflowId, runId, input })
}

/** Waits for the run to reach a state the workers write; bounded, never a fixed sleep. */
async function waitForRun(
  storage: PostgresStorage,
  runId: string,
  reached: (run: WorkflowRunRecord | null) => boolean,
  timeoutMs = 60_000
): Promise<WorkflowRunRecord> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const run = await storage.workflowRuns.getById({ projectId, id: runId })
    if (reached(run) && run) return run
    if (Date.now() > deadline) {
      throw new Error(`[Test] Run '${runId}' is still ${run?.status ?? "missing"}.`)
    }
    await Bun.sleep(25)
  }
}

const ended = (run: WorkflowRunRecord | null) =>
  run?.status === "succeeded" || run?.status === "failed" || run?.status === "cancelled"

async function withSql<T>(schemaName: string, run: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL({ url: connectionString, max: 1 })
  try {
    await sql.unsafe(`SET search_path TO "${schemaName}"`)
    return await run(sql)
  } finally {
    await sql.close()
  }
}

interface ChildrenRecord {
  readonly children: number
  readonly items: number
  readonly byStatus: Readonly<Record<string, number>>
  /** The most children of the parent running at one time, from their recorded times. */
  readonly mostAtOnce: number
}

/** What the database says about a parent's children. */
async function _childrenRecord(schemaName: string, parentRunId: string): Promise<ChildrenRecord> {
  return withSql(schemaName, async (sql) => {
    const [row] = await sql.unsafe<
      { children: string; items: string; by_status: Record<string, number>; most: string | null }[]
    >(
      `
      WITH children AS (
        SELECT * FROM workflow_runs WHERE parent_run_id = $1
      ), statuses AS (
        SELECT jsonb_object_agg(status, count) AS by_status
        FROM (SELECT status, count(*) AS count FROM children GROUP BY status) AS counted
      ), overlap AS (
        SELECT max((
          SELECT count(*) FROM children AS other
          WHERE other.attempt > 0
            AND other.started_at <= child.started_at
            AND (other.finished_at IS NULL OR other.finished_at > child.started_at)
        )) AS most
        FROM children AS child
        WHERE child.attempt > 0
      )
      SELECT (SELECT count(*) FROM children) AS children,
        (SELECT count(DISTINCT item_index) FROM children) AS items,
        (SELECT by_status FROM statuses) AS by_status,
        (SELECT most FROM overlap) AS most
      `,
      [parentRunId]
    )
    return {
      children: Number(row?.children),
      items: Number(row?.items),
      byStatus: row?.by_status ?? {},
      mostAtOnce: Number(row?.most ?? 0),
    }
  })
}

/** A run its worker lost: its lease lapses at once, and the runs pass brings it back. */
async function recoverLost(schemaName: string, host: SixbHost, runIds: readonly string[]) {
  await withSql(schemaName, (sql) =>
    sql.unsafe(
      `UPDATE workflow_runs SET execution_queue_lease_expires_at = now() - interval '1 hour'
       WHERE id = ANY($1::text[]) AND status = 'running'`,
      [runIds]
    )
  )
  // As the pass runs a minute later: what the killed process had admitted lost its jobs with it.
  await republishLostRuns({
    projectId,
    storage: host.storage,
    queues: host.queues,
    events: host.events,
    now: new Date(Date.now() + 60_000),
  })
}

/** Runs the stop-and-hang worker until it reaches `point`, then kills it. */
async function killAt(schemaName: string, runId: string, point: "child" | "dispatch") {
  const killed = Bun.spawn(["bun", STOPPED_PROCESS, connectionString, schemaName, runId, point], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
  })
  const killTimer = setTimeout(() => killed.kill(), PROCESS_BUDGET_MS)
  try {
    const signal = point === "child" ? "holding" : "dispatching"
    for await (const chunk of killed.stdout.pipeThrough(new TextDecoderStream())) {
      if (chunk.includes(signal)) break
    }
    killed.kill("SIGKILL")
    expect(await killed.exited).toBe(SIGKILL_EXIT_CODE)
  } finally {
    clearTimeout(killTimer)
  }
}

describe("a thread routed through its classification", () => {
  test("cancelling a parent ends its child on a worker, after the request returned", async () => {
    const schemaName = await createSchema()
    const { host, storage, baseUrl } = await startProcess({
      schemaName,
      queues: new InMemoryQueues(),
      api: true,
    })
    holdThread("t7")

    await request(host, routeThread.id, "route", thread("t7"))
    await waitForRun(storage, "route:workflow:0", (run) => run?.status === "running")

    const cancelled = await fetch(new URL("api/workflow-runs/route/cancel", baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(cancelled.status).toBe(200)

    const child = await waitForRun(storage, "route:workflow:0", ended)
    expect(child.status).toBe("cancelled")
  }, 60_000)

  test("a parent whose child's worker was killed resumes once the child is recovered", async () => {
    const schemaName = await createSchema()
    await killAt(schemaName, "route", "child")

    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })
    expect(await storage.workflowRuns.getById({ projectId, id: "route" })).toMatchObject({
      status: "waiting",
      wait: { reason: "children" },
    })

    await recoverLost(schemaName, host, ["route:workflow:0"])
    const parent = await waitForRun(storage, "route", ended)

    expect(parent.status).toBe("succeeded")
    expect(parent.output).toEqual({ line: "1 classified, 0 failed" })
  }, 120_000)

  test("a child that retries a flaky provider succeeds on its next attempt", async () => {
    flakyThreads.set("t7", 0)
    const schemaName = await createSchema()
    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })

    await request(host, routeThread.id, "route", thread("t7"))
    const parent = await waitForRun(storage, "route", ended)

    expect(parent.output).toEqual({ line: "1 classified, 0 failed" })
    const { nodes } = await storage.workflowRuns.nodes.list({
      projectId,
      workflowRunId: "route:workflow:0",
    })
    expect(nodes[0]).toMatchObject({ nodeId: "classify", attempt: 2, status: "succeeded" })
  }, 60_000)

  test("a sleeping child holds its parent until its sleep is over", async () => {
    const schemaName = await createSchema()
    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })

    await request(host, routeSettled.id, "settle", thread("t7"))
    await waitForRun(storage, "settle:workflow:0", (run) => run?.status === "waiting")
    expect(await storage.workflowRuns.getById({ projectId, id: "settle" })).toMatchObject({
      status: "waiting",
      wait: { reason: "children" },
    })

    // The hour is over: the child is due, resumes, and its end wakes the parent.
    const woken = await storage.workflowRuns.wake({
      projectId,
      id: "settle:workflow:0",
      nodeRunId: "settle:workflow:0:node:1",
    })
    if (!woken) throw new Error("[Test] Run 'settle:workflow:0' was not sleeping.")
    await enqueueWorkflowResume(host.queues.workflows, { projectId, run: woken.run })

    const parent = await waitForRun(storage, "settle", ended)
    expect(parent).toMatchObject({ status: "succeeded", output: { kind: "invoice" } })
  }, 60_000)
})
