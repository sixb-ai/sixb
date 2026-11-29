import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { InMemoryQueues, migrateStorage } from "@sixb/core"
import { republishLostRuns } from "@sixb/core/internal/workers"
import type { WorkflowNodeRunRecord, WorkflowRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { SQL } from "bun"
import type { PostgresStorage } from "../../../storage/pg/src"
import { WorkflowWorker } from "../../workflow-worker/src"
import { createProjectHost, mailroom, routeThread } from "./fixtures/workflow-conditions/project"

// Conditions on PostgreSQL with real workers: a mailroom routes email threads by kind, a decided
// thread ends its run, and a worker killed after a skip is recovered by a deploy whose condition
// says otherwise.
//
// To see what each guard proves, remove it and run this file:
// - the `recorded` check in `WorkflowNodeRunner.runNode`: nothing changes here, a recovered node
//   that was running is the unit test's (`workflow-worker/tests/conditions.test.ts`);
// - `isSettled` in `analyzeRunningWorkflowHistory` (count succeeded nodes only): "a worker killed
//   after a skip" fails its run on the skipped node.

const KILLED_PROCESS = join(import.meta.dir, "fixtures/workflow-conditions/skip-and-hang.ts")
const PROCESS_BUDGET_MS = 30_000
const SIGKILL_EXIT_CODE = 137
const projectId = "mailroom"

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

  mailroom.recorded = []
  mailroom.archived = []
  mailroom.hangOnArchive = false
})

/** One schema per test, migrated, dropped afterwards. */
async function createSchema(): Promise<string> {
  const schemaName = `workflow_conditions_${randomUUID().replaceAll("-", "_")}`
  const { storage } = createProjectHost({ connectionString, schemaName })
  await migrateStorage(storage)
  await storage.close()

  cleanups.push(() =>
    withSql(schemaName, (sql) => sql.unsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`))
  )
  return schemaName
}

/** A process of the deployment: its host and its worker. */
async function startProcess(options: {
  readonly schemaName: string
  readonly version?: "v1" | "v2"
  readonly concurrency?: number
}) {
  const { host, storage } = createProjectHost({
    connectionString,
    schemaName: options.schemaName,
    queues: new InMemoryQueues(),
    version: options.version,
  })
  cleanups.push(() => storage.close())

  const worker = new WorkflowWorker(host, { concurrency: options.concurrency })
  await worker.start()
  cleanups.push(() => worker.stop())

  return { host, storage, worker }
}

async function request(
  host: ReturnType<typeof createProjectHost>["host"],
  runId: string
): Promise<void> {
  await createTestSixb(host).workflows.requestById({
    workflowId: routeThread().id,
    runId,
    input: { thread: { objectTypeId: "EmailThread", primaryId: runId } },
  })
}

async function readNodes(storage: PostgresStorage, runId: string): Promise<string[]> {
  const { nodes } = await storage.workflowRuns.nodes.list({
    projectId,
    workflowRunId: runId,
    order: "asc",
  })
  return nodes.map((node: WorkflowNodeRunRecord) => `${node.nodeId}:${node.status}`)
}

/** Waits for the run to reach a state the workers write; bounded, never a fixed sleep. */
async function waitForRun(
  storage: PostgresStorage,
  runId: string,
  reached: (run: WorkflowRunRecord | null) => boolean,
  timeoutMs = 15_000
): Promise<WorkflowRunRecord | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const run = await storage.workflowRuns.getById({ projectId, id: runId })
    if (reached(run)) return run
    if (Date.now() > deadline) {
      throw new Error(`[Test] Run '${runId}' is still ${run?.status ?? "missing"}.`)
    }
    await Bun.sleep(20)
  }
}

const succeeded = (run: WorkflowRunRecord | null) => run?.status === "succeeded"

describe("conditions on PostgreSQL", () => {
  test("route each thread by kind, and record what each decided", async () => {
    const schemaName = await createSchema()
    const { host, storage } = await startProcess({ schemaName, concurrency: 3 })

    await request(host, "invoice-417")
    await request(host, "quote-418")
    await request(host, "decided-419")
    const [invoice, quote, decided] = await Promise.all(
      ["invoice-417", "quote-418", "decided-419"].map((runId) =>
        waitForRun(storage, runId, succeeded)
      )
    )

    expect(await readNodes(storage, "invoice-417")).toEqual([
      "load-thread:succeeded",
      "end:skipped",
      "classify:succeeded",
      "record-invoice:succeeded",
      "archive:succeeded",
    ])
    expect(await readNodes(storage, "quote-418")).toEqual([
      "load-thread:succeeded",
      "end:skipped",
      "classify:succeeded",
      "record-invoice:skipped",
      "archive:succeeded",
    ])
    expect(await readNodes(storage, "decided-419")).toEqual([
      "load-thread:succeeded",
      "end:succeeded",
    ])

    // The declared output: the archive's `outcome` alone, or what the end's mapper returned.
    expect(invoice?.output).toEqual({ outcome: "archived" })
    expect(quote?.output).toEqual({ outcome: "archived" })
    expect(decided?.output).toEqual({ outcome: "decided" })
    expect(mailroom.recorded).toEqual(["invoice-417"])
    expect(mailroom.archived.sort()).toEqual(["invoice-417", "quote-418"])

    const skips = await host.events.read({ types: ["workflow.run.node.skipped"] })
    const skipped = skips.flatMap((event) =>
      event.type === "workflow.run.node.skipped"
        ? [`${event.payload.runId}:${event.payload.nodeId}`]
        : []
    )
    expect(skipped.sort()).toEqual(["invoice-417:end", "quote-418:end", "quote-418:record-invoice"])
  })

  test("a worker killed after a skip leaves it skipped, whatever a deploy's condition says", async () => {
    const schemaName = await createSchema()
    const runId = "quote-killed"

    const killed = Bun.spawn(["bun", KILLED_PROCESS, connectionString, schemaName, runId], {
      cwd: import.meta.dir,
      stdout: "pipe",
      stderr: "pipe",
    })
    const killTimer = setTimeout(() => killed.kill(), PROCESS_BUDGET_MS)
    try {
      for await (const chunk of killed.stdout.pipeThrough(new TextDecoderStream())) {
        if (chunk.includes("archiving")) break
      }
      killed.kill("SIGKILL")
      expect(await killed.exited).toBe(SIGKILL_EXIT_CODE)
    } finally {
      clearTimeout(killTimer)
    }

    // v2 records quotes: its condition would now hold for this thread.
    const { host, storage } = await startProcess({ schemaName, version: "v2" })
    expect(await readNodes(storage, runId)).toEqual([
      "load-thread:succeeded",
      "end:skipped",
      "classify:succeeded",
      "record-invoice:skipped",
      "archive:running",
    ])

    await letLeaseRunOut(schemaName, runId)
    await republishLostRuns({
      projectId,
      storage: host.storage,
      queues: host.queues,
      events: host.events,
      now: new Date(Date.now() + 31_000),
    })
    const run = await waitForRun(storage, runId, succeeded)

    expect(run?.output).toEqual({ outcome: "archived" })
    expect(await readNodes(storage, runId)).toEqual([
      "load-thread:succeeded",
      "end:skipped",
      "classify:succeeded",
      "record-invoice:skipped",
      "archive:succeeded",
    ])
    expect(mailroom.recorded).toEqual([])
  })
})

/** The killed worker's lease, as if it had run out: the runs pass may take the run. */
async function letLeaseRunOut(schemaName: string, runId: string): Promise<void> {
  await withSql(schemaName, (sql) =>
    sql.unsafe(
      "UPDATE workflow_runs SET execution_queue_lease_expires_at = now() - interval '1 hour' WHERE id = $1",
      [runId]
    )
  )
}

async function withSql<T>(schemaName: string, run: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL({ url: connectionString, max: 1 })
  try {
    await sql.unsafe(`SET search_path TO "${schemaName}"`)
    return await run(sql)
  } finally {
    await sql.close()
  }
}
