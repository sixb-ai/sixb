import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { InMemoryQueues, migrateStorage, type SixbHost } from "@sixb/core"
import { republishLostRuns } from "@sixb/core/internal/workers"
import type { WorkflowRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { SQL } from "bun"
import type { PostgresStorage } from "../../../storage/pg/src"
import { WorkflowWorker } from "../../workflow-worker/src"
import { createSixbApi, SixbServer } from "../src/server"
import {
  classifyHistory,
  classifyHistoryLenient,
  classifyHistoryWide,
  createProjectHost,
  failingThreads,
  flakyThreads,
  heldThreads,
  holdThread,
  onHeld,
} from "./fixtures/workflow-children/project"
import { createTestBrowserPolicy } from "./helpers"

// A workflow runs another once per item, on PostgreSQL with real workers: a mailbox's history
// classified thread by thread at concurrency 10 over 1,000 threads, with four workers; one thread
// that cannot be read, with and without allowFailures; a parent cancelled with 500 children in
// flight; a worker killed while it queues children.
//
// "Never more than 10 at once" is read from the children's recorded start and end times, never
// from when the test saw something. To see what the guards prove, remove one and run this file:
// - `isChildHeldBack` in `planWorkflowRunClaim`, with every child admitted at once: more than 10
//   children overlap.
// - the wake in `settleEndedChildren` (pg-workflow-run-storage.ts): parents wait for their
//   15-minute recheck, and every scenario times out.
// - `admitChildren` in pg-workflow-run-storage.ts: no child past the first window ever starts.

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
async function childrenRecord(schemaName: string, parentRunId: string): Promise<ChildrenRecord> {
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

describe("a mailbox's history, one classification per thread", () => {
  test("1,000 threads at concurrency 10 over four workers: never more than 10 at once", async () => {
    const schemaName = await createSchema()
    const { host, storage } = await startProcess({
      schemaName,
      queues: new InMemoryQueues(),
      workers: 4,
      concurrency: 8,
    })

    await request(host, classifyHistory.id, "history", { count: 1_000 })
    const parent = await waitForRun(storage, "history", ended, 120_000)

    expect(parent.status).toBe("succeeded")
    expect(parent.output).toEqual({ line: "1000 classified, 0 failed" })

    const record = await childrenRecord(schemaName, "history")
    expect(record).toMatchObject({ children: 1_000, items: 1_000, byStatus: { succeeded: 1_000 } })
    expect(record.mostAtOnce).toBeLessThanOrEqual(10)
    expect(record.mostAtOnce).toBeGreaterThan(1)
  }, 180_000)

  test("one thread that cannot be read fails the node once all have ended", async () => {
    failingThreads.add("t13")
    const schemaName = await createSchema()
    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })

    await request(host, classifyHistory.id, "strict", { count: 40 })
    await request(host, classifyHistoryLenient.id, "lenient", { count: 40 })

    const strict = await waitForRun(storage, "strict", ended)
    expect(strict.status).toBe("failed")
    expect(strict.error).toMatchObject({
      code: "workflow.child_failed",
      details: { childRunId: "strict:workflow:1:13" },
    })
    expect((await childrenRecord(schemaName, "strict")).byStatus).toEqual({
      succeeded: 39,
      failed: 1,
    })

    const lenient = await waitForRun(storage, "lenient", ended)
    expect(lenient.output).toEqual({ line: "39 classified, 1 failed" })
  }, 120_000)

  test("cancelling a parent with 500 children in flight ends all of them", async () => {
    const schemaName = await createSchema()
    const { storage, host, baseUrl } = await startProcess({
      schemaName,
      queues: new InMemoryQueues(),
      // Room beside the 50 held children for the job that ends them: a cascade runs on workers.
      workers: 2,
      concurrency: 30,
      api: true,
    })
    for (let index = 0; index < 500; index++) holdThread(`t${index}`)

    await request(host, classifyHistoryWide.id, "wide", { count: 500 })
    await waitForRun(storage, "wide", (run) => run?.status === "waiting")
    for (let running = 0; running < 50; ) {
      running = (await childrenRecord(schemaName, "wide")).byStatus.running ?? 0
      await Bun.sleep(25)
    }

    const cancelled = await fetch(new URL("api/workflow-runs/wide/cancel", baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(cancelled.status).toBe(200)

    // The request fences the parent and returns; a worker ends its children in batches, and none
    // of the queued ones starts meanwhile.
    const deadline = Date.now() + 60_000
    while ((await childrenRecord(schemaName, "wide")).byStatus.cancelled !== 500) {
      if (Date.now() > deadline) throw new Error("[Test] The children are still not cancelled.")
      await Bun.sleep(50)
    }
    for (const held of heldThreads.values()) held.resolve()
    expect((await childrenRecord(schemaName, "wide")).byStatus).toEqual({ cancelled: 500 })
    expect(await storage.workflowRuns.getById({ projectId, id: "wide" })).toMatchObject({
      status: "cancelled",
    })
  }, 120_000)

  test("a worker killed while it queues children: none twice, none missing", async () => {
    const schemaName = await createSchema()
    await killAt(schemaName, "history", "dispatch")

    expect(await childrenRecord(schemaName, "history")).toMatchObject({ children: 400 })

    const { host, storage } = await startProcess({
      schemaName,
      queues: new InMemoryQueues(),
      workers: 2,
      concurrency: 8,
    })
    await recoverLost(schemaName, host, ["history"])
    const parent = await waitForRun(storage, "history", ended, 120_000)

    expect(parent.status).toBe("succeeded")
    expect(await childrenRecord(schemaName, "history")).toMatchObject({
      children: 1_000,
      items: 1_000,
      byStatus: { succeeded: 1_000 },
    })
  }, 180_000)
})
