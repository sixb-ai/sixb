import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { InMemoryQueues, migrateStorage } from "@sixb/core"
import { republishLostRuns } from "@sixb/core/internal/workers"
import { enqueueWorkflowResume } from "@sixb/core/internal/workflows"
import type { WorkflowNodeRunRecord, WorkflowRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { SQL } from "bun"
import type { PostgresStorage } from "../../../storage/pg/src"
import { WorkflowWorker } from "../../workflow-worker/src"
import {
  classifyThread,
  createProjectHost,
  filing,
  followUp,
  provider,
  reminders,
  slowModel,
  summarizeThread,
  syncLedger,
} from "./fixtures/workflow-step-attempts/project"

// Steps try again, time out and sleep on PostgreSQL with real workers: a classifier that fails
// twice, a filing the action refuses, a worker killed in the middle of an attempt, a deploy between
// two attempts, a step that ignores its deadline, a worker killed as it wakes a sleep, and a
// thousand runs asleep at once.
//
// To see what each guard proves, remove it and run this file:
// - the `nodes.retry` write before an in-process wait (keep the attempt in memory only): "a worker
//   killed" comes back on attempt 1, under the first attempt's key.
// - the ActionRunFailedError line of `isRetryableStepError`: "a filing" runs the step three times.
// - `bindToAttempt` in `runWithinDeadline`: "a step that ignores its deadline" starts the late run.
// - the sleep's end inside `resumeWorkflowRun`'s transaction (end it once that has committed):
//   "killed as it woke from a sleep" finds the run running with its sleep still waiting.

const KILLED_PROCESS = join(import.meta.dir, "fixtures/workflow-step-attempts/classify-and-hang.ts")
const KILLED_WAKE = join(import.meta.dir, "fixtures/workflow-step-attempts/wake-and-hang.ts")
const PROCESS_BUDGET_MS = 30_000
const SIGKILL_EXIT_CODE = 137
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

  provider.failuresLeft = 0
  provider.hangOnAttempt = 0
  provider.attemptKeys = []
  filing.calls = 0
  reminders.calls = 0
  slowModel.answer = Promise.withResolvers<void>()
  slowModel.wrote = Promise.withResolvers<unknown>()
})

/** One schema per test, migrated, dropped afterwards. */
async function createSchema(): Promise<string> {
  const schemaName = `workflow_attempts_${randomUUID().replaceAll("-", "_")}`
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
  readonly queues: InMemoryQueues
  readonly version?: "v1" | "v2"
  readonly concurrency?: number
}) {
  const { host, storage } = createProjectHost({
    connectionString,
    schemaName: options.schemaName,
    queues: options.queues,
    version: options.version,
    max: options.concurrency ? options.concurrency + 4 : undefined,
  })
  cleanups.push(() => storage.close())

  const worker = new WorkflowWorker(host, { concurrency: options.concurrency })
  await worker.start()
  cleanups.push(() => worker.stop())

  return { host, storage, worker }
}

async function request(
  host: ReturnType<typeof createProjectHost>["host"],
  workflowId: string,
  runId: string,
  input: Readonly<Record<string, unknown>> = { thread }
): Promise<void> {
  await createTestSixb(host).workflows.requestById({ workflowId, runId, input })
}

async function readRun(storage: PostgresStorage, runId: string): Promise<WorkflowRunRecord | null> {
  return storage.workflowRuns.getById({ projectId, id: runId })
}

async function readNodes(
  storage: PostgresStorage,
  runId: string
): Promise<WorkflowNodeRunRecord[]> {
  const { nodes } = await storage.workflowRuns.nodes.list({
    projectId,
    workflowRunId: runId,
    order: "asc",
  })
  return [...nodes]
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
    const run = await readRun(storage, runId)
    if (reached(run)) return run
    if (Date.now() > deadline) {
      throw new Error(`[Test] Run '${runId}' is still ${run?.status ?? "missing"}.`)
    }
    await Bun.sleep(20)
  }
}

describe("a step on PostgreSQL", () => {
  test("whose classifier fails twice succeeds on its third attempt, on one node run", async () => {
    const schemaName = await createSchema()
    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })
    provider.failuresLeft = 2

    await request(host, classifyThread.id, "thread-417")
    const run = await waitForRun(
      storage,
      "thread-417",
      (current) => current?.status === "succeeded"
    )

    expect(run?.wait).toBeUndefined()
    expect(provider.attemptKeys).toEqual([
      "thread-417:classify:attempt:1",
      "thread-417:classify:attempt:2",
      "thread-417:classify:attempt:3",
    ])

    const [classified, filed] = await readNodes(storage, "thread-417")
    expect(classified).toMatchObject({ status: "succeeded", attempt: 3 })
    expect(classified?.error).toBeUndefined()
    expect(classified?.earlierErrors?.map((error) => error.httpStatus)).toEqual([503, 503])
    expect(filed).toMatchObject({ status: "succeeded", attempt: 1 })
    expect(filed?.output).toEqual({ actionRunId: "thread-417:file:attempt:1:file" })
  })

  test("a filing the action refuses fails the run at once", async () => {
    const schemaName = await createSchema()
    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })

    await request(host, classifyThread.id, "refund-88", {
      thread: { objectTypeId: "EmailThread", primaryId: "refund-88" },
    })
    const run = await waitForRun(storage, "refund-88", (current) => current?.status === "failed")

    expect(filing.calls).toBe(1)
    expect(run?.error).toMatchObject({ code: "workflow.node_failed", details: { nodeId: "file" } })
    expect((await readNodes(storage, "refund-88"))[1]).toMatchObject({
      status: "failed",
      attempt: 1,
    })
  })

  test("whose worker was killed in the middle of an attempt runs that attempt again", async () => {
    const schemaName = await createSchema()
    const runId = "thread-killed"

    await killWhen(KILLED_PROCESS, schemaName, runId, "attempt 2")

    // The process is gone, its queue with it: the run is left running on its second attempt.
    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })
    expect((await readNodes(storage, runId))[0]).toMatchObject({ status: "running", attempt: 2 })

    await letLeaseRunOut(schemaName, runId)
    await republishLostRuns({
      projectId,
      storage: host.storage,
      queues: host.queues,
      events: host.events,
      now: new Date(Date.now() + 31_000),
    })
    await waitForRun(storage, runId, (run) => run?.status === "succeeded")

    expect(provider.attemptKeys).toEqual([`${runId}:classify:attempt:2`])
    expect((await readNodes(storage, runId))[0]).toMatchObject({ status: "succeeded", attempt: 2 })
  })

  test("whose worker was killed as it woke from a sleep wakes again, and runs the next step once", async () => {
    const schemaName = await createSchema()
    const runId = "follow-up-killed-waking"

    await killWhen(KILLED_WAKE, schemaName, runId, "waking")

    // The wake never committed: the run still waits, due, on its sleep, and nothing ran after it.
    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })
    const stranded = await readRun(storage, runId)
    expect(stranded).toMatchObject({ status: "waiting", wait: { nodeRunId: `${runId}:node:0` } })
    expect((await readNodes(storage, runId)).map((node) => node.status)).toEqual(["waiting"])

    await republishLostRuns({
      projectId,
      storage: host.storage,
      queues: host.queues,
      events: host.events,
      now: new Date(Date.now() + 31_000),
    })
    const run = await waitForRun(storage, runId, (current) => current?.status === "succeeded")

    expect(run?.output).toEqual({ reminded: runId })
    expect(reminders.calls).toBe(1)
    const nodes = await readNodes(storage, runId)
    expect(nodes.map((node) => `${node.nodeType}:${node.status}:${node.attempt}`)).toEqual([
      "sleep:succeeded:1",
      "step:succeeded:1",
    ])
  })

  test("parked between two attempts runs its next one on the code a deploy brought", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const before = await startProcess({ schemaName, queues })
    const runId = "ledger-thread-417"

    await request(before.host, syncLedger().id, runId)
    const parked = await waitForRun(before.storage, runId, (run) => run?.status === "waiting")
    expect(parked?.wait).toMatchObject({ reason: "retry", nodeRunId: `${runId}:node:0` })
    expect(parked?.wait?.wakeAt?.getTime()).toBeGreaterThan(Date.now() + 20_000)
    expect((await readNodes(before.storage, runId))[0]).toMatchObject({
      status: "waiting",
      attempt: 2,
      error: { code: "workflow.node_failed" },
    })

    // The deploy replaces the worker while the run waits; its next attempt comes due.
    await before.worker.stop()
    const after = await startProcess({ schemaName, queues, version: "v2" })
    const due = await after.storage.workflowRuns.wake({
      projectId,
      id: runId,
      nodeRunId: `${runId}:node:0`,
      wakeAt: new Date(),
    })
    if (due?.earlier) await enqueueWorkflowResume(queues.workflows, { projectId, run: due.run })

    const run = await waitForRun(after.storage, runId, (current) => current?.status === "succeeded")

    expect(run?.output).toEqual({ pushedBy: "v2" })
    const nodes = await readNodes(after.storage, runId)
    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({ status: "succeeded", attempt: 2 })
    expect(nodes[0]?.earlierErrors).toHaveLength(1)
  })

  test("that ignores its deadline cannot write once it has passed", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const schemaName = await createSchema()
    const { host, storage } = await startProcess({ schemaName, queues: new InMemoryQueues() })

    await request(host, summarizeThread.id, "summary-417")
    const run = await waitForRun(storage, "summary-417", (current) => current?.status === "failed")

    expect(run?.error).toMatchObject({ code: "workflow.step_timeout", retryable: true })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("passed its 300 ms limit"))

    // The model answers after all, and the abandoned attempt tries to start another workflow.
    const lateRunId = `late:${thread.primaryId}`
    slowModel.answer.resolve()

    expect(await slowModel.wrote.promise).toMatchObject({ code: "workflow.step_timeout" })
    expect(await readRun(storage, lateRunId)).toBeNull()
  })
})

describe("a thousand runs on PostgreSQL", () => {
  test("sleep without holding a worker, and each wakes once at its time", async () => {
    const schemaName = await createSchema()
    const { host } = await startProcess({
      schemaName,
      queues: new InMemoryQueues(),
      concurrency: 8,
    })
    // Far enough off for every run to be requested and asleep first, on a slow runner too.
    const wakeAt = Date.now() + 20_000
    const followUpAt = new Date(wakeAt).toISOString()
    const runIds = Array.from({ length: 1_000 }, (_, index) => `follow-up-${index}`)

    for (const runId of runIds) {
      await request(host, followUp.id, runId, {
        thread: { objectTypeId: "EmailThread", primaryId: runId },
        followUpAt,
      })
    }

    // All asleep at once, none of them holding a worker, before their time comes.
    await waitForCount(schemaName, "waiting", runIds.length, wakeAt - Date.now())

    await waitForCount(schemaName, "succeeded", runIds.length, 60_000)
    const finished = await withSql(schemaName, (sql) =>
      sql.unsafe(`
        SELECT count(*)::int AS early FROM workflow_node_runs
        WHERE node_type = 'step' AND started_at < '${followUpAt}'::timestamptz
      `)
    )
    expect(finished[0]).toEqual({ early: 0 })
    expect(await countNodeRuns(schemaName)).toBe(runIds.length * 2)
  }, 120_000)
})

async function countRuns(schemaName: string, status: string): Promise<number> {
  const [row] = await withSql(schemaName, (sql) =>
    sql.unsafe("SELECT count(*)::int AS count FROM workflow_runs WHERE status = $1", [status])
  )
  return (row as { count: number }).count
}

async function countNodeRuns(schemaName: string): Promise<number> {
  const [row] = await withSql(schemaName, (sql) =>
    sql.unsafe("SELECT count(*)::int AS count FROM workflow_node_runs")
  )
  return (row as { count: number }).count
}

async function waitForCount(
  schemaName: string,
  status: string,
  count: number,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while ((await countRuns(schemaName, status)) < count) {
    if (Date.now() > deadline) throw new Error(`[Test] Fewer than ${count} runs are ${status}.`)
    await Bun.sleep(100)
  }
}

/** Runs a worker process of `fixture` and kills it once it prints `line`. */
async function killWhen(
  fixture: string,
  schemaName: string,
  runId: string,
  line: string
): Promise<void> {
  const killed = Bun.spawn(["bun", fixture, connectionString, schemaName, runId], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
  })
  const killTimer = setTimeout(() => killed.kill(), PROCESS_BUDGET_MS)
  try {
    for await (const chunk of killed.stdout.pipeThrough(new TextDecoderStream())) {
      if (chunk.includes(line)) break
    }
    killed.kill("SIGKILL")
    expect(await killed.exited).toBe(SIGKILL_EXIT_CODE)
  } finally {
    clearTimeout(killTimer)
  }
}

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
