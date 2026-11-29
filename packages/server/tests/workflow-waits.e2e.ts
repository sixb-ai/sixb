import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { InMemoryQueues, migrateStorage, type SixbHost, WorkflowValidationError } from "@sixb/core"
import { republishLostRuns } from "@sixb/core/internal/workers"
import type { ResumedWorkflowRun, WorkflowRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { SQL } from "bun"
import type { PostgresStorage } from "../../../storage/pg/src"
import { PgWorkflowRunStorage } from "../../../storage/pg/src/pg-workflow-run-storage"
import { WorkflowWorker } from "../../workflow-worker/src"
import { failRunThatCannotResume } from "../../workflow-worker/src/run-workflow-job"
import { createSixbApi, SixbServer } from "../src/server"
import {
  approveInvoice,
  createProjectHost,
  lastPart,
  type ProjectVersion,
  reconcileBatch,
  stepCalls,
} from "./fixtures/workflow-waits/project"
import { createTestBrowserPolicy } from "./helpers"

// A waiting workflow run always wakes or ends, on PostgreSQL with real workers: an approval whose
// resume job is lost, a deploy that changes the review while runs wait on it, two workers on one
// wake, a worker killed in the middle of its park, and recovery of nodes that started together.
//
// To see what each guard proves, remove it and run this file:
// - the due-run lane in `republishLostRuns` (lost-runs.ts): "a lost resume job" stays waiting.
// - `failRunThatCannotResume` in `runWorkflowResumeJob`: "a deploy" leaves the run waiting.
// - the definition check of the submit route (`requireUnchangedInterventionNode`): "answered after a
//   deploy inserted a step" is refused with a 400, and its run waits forever.
// - the CAS in `planWorkflowRunResume` (storage wait.ts): "two workers" record the approval twice.
// - the `orderColumn: "node_index"` of `PgWorkflowNodeRunStorage.list`: "nodes that started in the
//   same millisecond" fails the run with `node history has nodeIndex '10' at index 2`.
// - the answer's write inside `resumeWorkflowRun`'s transaction: "killed as it recorded the
//   answer" finds the run running with its review waiting, which recovery fails.

const KILLED_PROCESS = join(import.meta.dir, "fixtures/workflow-waits/park-and-hang.ts")
const KILLED_RESUME = join(import.meta.dir, "fixtures/workflow-waits/resume-and-hang.ts")
const PROCESS_BUDGET_MS = 30_000
const SIGKILL_EXIT_CODE = 137
const invoice = { objectTypeId: "Invoice", primaryId: "inv-2026-0417" }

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
})

/** One schema per test, migrated, dropped afterwards. */
async function createSchema(): Promise<string> {
  const schemaName = `workflow_waits_${randomUUID().replaceAll("-", "_")}`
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

/** A process of the deployment: its host, its worker, and its API when it serves one. */
async function startProcess(options: {
  readonly schemaName: string
  readonly queues: InMemoryQueues
  readonly version?: ProjectVersion
  readonly worker?: boolean
  readonly api?: boolean
}) {
  const { host, storage } = createProjectHost({
    connectionString,
    schemaName: options.schemaName,
    queues: options.queues,
    version: options.version,
    extraWorkflows: [reconcileBatch],
  })
  cleanups.push(() => storage.close())

  const worker = new WorkflowWorker(host)
  if (options.worker !== false) await worker.start()
  cleanups.push(() => worker.stop())

  let baseUrl = ""
  if (options.api) {
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )
    const server = Bun.serve({ port: 0, fetch: (request) => app.fetch(request) })
    cleanups.push(() => server.stop(true))
    baseUrl = server.url.toString()
  }

  return { host, storage, worker, baseUrl }
}

async function requestApproval(host: SixbHost, runId: string): Promise<void> {
  await createTestSixb(host).workflows.requestById({
    workflowId: approveInvoice().id,
    runId,
    input: { invoice },
  })
}

async function submitApproval(baseUrl: string, runId: string): Promise<Response> {
  return fetch(new URL(`api/workflow-interventions/${runId}:intervention:1/submit`, baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ response: { approved: true } }),
  })
}

async function readRun(storage: PostgresStorage, runId: string): Promise<WorkflowRunRecord | null> {
  return storage.workflowRuns.getById({ projectId: "accounts-payable", id: runId })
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

async function nodeStatuses(storage: PostgresStorage, runId: string): Promise<string[]> {
  const { nodes } = await storage.workflowRuns.nodes.list({
    projectId: "accounts-payable",
    workflowRunId: runId,
    order: "asc",
  })
  return nodes.map((node) => `${node.nodeId}:${node.status}`)
}

/** The maintenance `runs` pass, run now as it would run a minute after the run became due. */
async function runRunsPass(host: SixbHost, laterByMs = 31_000) {
  return republishLostRuns({
    projectId: host.id,
    storage: host.storage,
    queues: host.queues,
    events: host.events,
    now: new Date(Date.now() + laterByMs),
  })
}

describe("a waiting workflow run", () => {
  test("whose resume job is lost is woken by the runs pass", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const { host, storage, baseUrl } = await startProcess({ schemaName, queues, api: true })
    const runId = "approval-lost-resume"
    const calls = stepCalls.recordApproval

    await requestApproval(host, runId)
    await waitForRun(storage, runId, (run) => run?.status === "waiting")

    // The queue loses the job the submission asks for, as a flushed Redis would.
    const enqueue = queues.workflows.enqueue.bind(queues.workflows)
    queues.workflows.enqueue = async (params) => {
      const kept = params.jobs.filter((job) => job.type !== "workflow.run.resume.requested")
      return kept.length > 0 ? enqueue({ ...params, jobs: kept }) : []
    }

    expect((await submitApproval(baseUrl, runId)).status).toBe(202)

    const stranded = await readRun(storage, runId)
    expect(stranded).toMatchObject({
      status: "waiting",
      wait: { reason: "intervention", nodeRunId: `${runId}:node:1` },
    })
    expect(stranded?.wait?.wakeAt).toBeInstanceOf(Date)

    queues.workflows.enqueue = enqueue
    expect(await runRunsPass(host)).toMatchObject({ republished: 1 })

    const run = await waitForRun(storage, runId, (current) => current?.status === "succeeded")
    expect(run?.output).toEqual({ recorded: true })
    expect(stepCalls.recordApproval - calls).toBe(1)
    expect(await runRunsPass(host)).toMatchObject({ republished: 0 })
  })

  test("after a deploy changed its review ends failed, naming the node", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const before = await startProcess({ schemaName, queues, api: true })
    const runId = "approval-across-deploy"

    await requestApproval(before.host, runId)
    await waitForRun(before.storage, runId, (run) => run?.status === "waiting")

    // The approval is answered on the old version, and its resume reaches the new one.
    await before.worker.stop()
    expect((await submitApproval(before.baseUrl, runId)).status).toBe(202)
    const after = await startProcess({ schemaName, queues, version: "v2" })

    const run = await waitForRun(after.storage, runId, (current) => current?.status === "failed")

    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      message:
        "The workflow changed in a way this run can't resume on. Node 2, intervention 'approve-payment', has a response that no longer fits its schema.",
      details: { nodeId: "approve-payment", nodeIndex: 1, nodeRunId: `${runId}:node:1` },
    })
    expect(run?.wait).toBeUndefined()
    expect(await nodeStatuses(after.storage, runId)).toEqual([
      "match-invoice:succeeded",
      "approve-payment:failed",
    ])
    expect(await runRunsPass(after.host)).toMatchObject({ republished: 0 })
  })

  test("answered after a deploy inserted a step before its review ends failed, and says why", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const before = await startProcess({ schemaName, queues })
    const runId = "approval-after-inserted-step"

    await requestApproval(before.host, runId)
    await waitForRun(before.storage, runId, (run) => run?.status === "waiting")
    await before.worker.stop()

    // The reviewer answers through the new release, whose approval is one node further.
    const after = await startProcess({ schemaName, queues, version: "v3", api: true })
    const response = await submitApproval(after.baseUrl, runId)

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      code: "workflow.definition_changed",
      error: expect.stringContaining(
        "Node 2, intervention 'approve-payment', is now step 'check-supplier'."
      ),
    })

    const run = await readRun(after.storage, runId)
    expect(run).toMatchObject({
      status: "failed",
      error: {
        code: "workflow.definition_changed",
        message:
          "The workflow changed in a way this run can't resume on. Node 2, intervention 'approve-payment', is now step 'check-supplier'.",
      },
    })
    expect(run?.wait).toBeUndefined()
    expect(await nodeStatuses(after.storage, runId)).toEqual([
      "match-invoice:succeeded",
      "approve-payment:failed",
    ])
    expect(await runRunsPass(after.host)).toMatchObject({ republished: 0 })
  })

  test("woken under two workers at once is resumed by one", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const first = await startProcess({ schemaName, queues, api: true })
    // The second worker of the deployment: it takes the other delivery.
    await startProcess({ schemaName, queues })
    const runId = "approval-two-workers"
    const calls = stepCalls.recordApproval

    await requestApproval(first.host, runId)
    await waitForRun(first.storage, runId, (run) => run?.status === "waiting")

    // Both workers reach the resume together, each with a delivery of the wake.
    const outcomes: ResumedWorkflowRun["outcome"][] = []
    const arrived = Promise.withResolvers<void>()
    let arrivals = 0
    // A resume runs in its own transaction, on a store made for it: both processes' go through here.
    const resume = PgWorkflowRunStorage.prototype.resume
    cleanups.push(async () => {
      PgWorkflowRunStorage.prototype.resume = resume
    })
    PgWorkflowRunStorage.prototype.resume = async function (input) {
      arrivals += 1
      if (arrivals === 2) arrived.resolve()
      await Promise.race([arrived.promise, Bun.sleep(5_000)])

      const resumed = await resume.call(this, input)
      outcomes.push(resumed.outcome)
      return resumed
    }

    expect((await submitApproval(first.baseUrl, runId)).status).toBe(202)

    // A second delivery of the wake, as an older API's submission without a job id queued it. It
    // goes after the wake commits: a delivery before it finds nothing due, and settles.
    await queues.workflows.enqueue({
      projectId: first.host.id,
      jobs: [
        {
          type: "workflow.run.resume.requested",
          payload: { runId, nodeRunId: `${runId}:node:1` },
        },
      ],
    })

    const run = await waitForRun(first.storage, runId, (current) => current?.status === "succeeded")

    expect([...outcomes].sort()).toEqual(["held", "resumed"])
    expect(stepCalls.recordApproval - calls).toBe(1)
    expect(run?.attempt).toBe(1)
    expect(await nodeStatuses(first.storage, runId)).toEqual([
      "match-invoice:succeeded",
      "approve-payment:succeeded",
      "record-approval:succeeded",
    ])
  })

  test("whose worker was killed mid-park parks once, and wakes", async () => {
    const schemaName = await createSchema()
    const runId = "approval-killed-mid-park"

    await killWhen(KILLED_PROCESS, schemaName, runId, "parking")

    // The process is gone, its queue with it, and its park never committed.
    const queues = new InMemoryQueues()
    const { host, storage, baseUrl } = await startProcess({ schemaName, queues, api: true })
    expect(await readRun(storage, runId)).toMatchObject({ status: "running" })
    expect(await nodeStatuses(storage, runId)).toEqual([
      "match-invoice:succeeded",
      "approve-payment:running",
    ])
    expect(
      (await storage.workflowInterventions.list({ projectId: host.id, workflowRunId: runId })).total
    ).toBe(0)

    await letLeaseRunOut(schemaName, runId)
    expect(await runRunsPass(host, 0)).toMatchObject({ republished: 1 })
    await waitForRun(storage, runId, (run) => run?.status === "waiting")

    const reviews = await storage.workflowInterventions.list({
      projectId: host.id,
      workflowRunId: runId,
    })
    expect(reviews.interventions.map((review) => review.status)).toEqual(["pending"])

    expect((await submitApproval(baseUrl, runId)).status).toBe(202)
    const run = await waitForRun(storage, runId, (current) => current?.status === "succeeded")
    expect(run?.output).toEqual({ recorded: true })
  })

  test("whose worker was killed as it recorded the answer resumes with it", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const first = await startProcess({ schemaName, queues, api: true })
    const runId = "approval-killed-mid-resume"

    await requestApproval(first.host, runId)
    await waitForRun(first.storage, runId, (run) => run?.status === "waiting")
    await first.worker.stop()
    expect((await submitApproval(first.baseUrl, runId)).status).toBe(202)

    await killWhen(KILLED_RESUME, schemaName, runId, "resuming")

    // The resume and the answer never committed: the run still waits, due, on its review.
    const stranded = await readRun(first.storage, runId)
    expect(stranded).toMatchObject({ status: "waiting", wait: { nodeRunId: `${runId}:node:1` } })
    expect(stranded?.wait?.wakeAt).toBeInstanceOf(Date)
    expect(await nodeStatuses(first.storage, runId)).toEqual([
      "match-invoice:succeeded",
      "approve-payment:waiting",
    ])

    // The pass looks before the next worker starts. The answer's resume job is still in the queue,
    // so a worker started first resumes the run itself, and the pass then finds nothing due: what
    // this test checks is that the pass asks for the resume again, and that the answer holds.
    const second = await startProcess({ schemaName, queues, worker: false })
    expect(await runRunsPass(second.host)).toMatchObject({ republished: 1 })
    await second.worker.start()

    const run = await waitForRun(
      second.storage,
      runId,
      (current) => current?.status === "succeeded"
    )
    expect(run?.output).toEqual({ recorded: true })
  })
})

describe("ending a run that cannot resume", () => {
  // Before the fix it took the run, then the review: against an answer, which takes the review,
  // then the run, PostgreSQL ended one of them with `deadlock detected`. Reproduce by moving the
  // `runs.resume` of `endRunThatCannotResume` (run-workflow-job.ts) before `endWaitOf`.
  test("locks the review before the run, as an answer does", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const { host, storage, worker } = await startProcess({ schemaName, queues })
    const runId = "approval-ended-under-an-answer"

    await requestApproval(host, runId)
    await waitForRun(storage, runId, (run) => run?.status === "waiting")
    await worker.stop()

    // An answer has the review, and is about to take the run.
    const sql = new SQL({ url: connectionString, max: 2 })
    const answer = await sql.reserve()
    try {
      await answer.unsafe("BEGIN")
      await answer.unsafe(`SET LOCAL search_path TO "${schemaName}"`)
      await answer.unsafe("SELECT id FROM workflow_interventions WHERE id = $1 FOR UPDATE", [
        `${runId}:intervention:1`,
      ])

      const ending = failRunThatCannotResume(
        {
          projectId: host.id,
          storage: host.storage,
          workflow: approveInvoice(),
          runId,
          nodeRunId: `${runId}:node:1`,
        },
        new WorkflowValidationError("[Test] What the run stored no longer fits.")
      )
      await waitForLockWait(sql)

      await answer.unsafe("SET LOCAL lock_timeout = '3s'")
      const runLock = await answer
        .unsafe("SELECT id FROM workflow_runs WHERE id = $1 FOR UPDATE", [runId])
        .then(() => "taken")
        .catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
      await answer.unsafe("COMMIT")

      await ending
      expect(runLock).toBe("taken")
      expect(await readRun(storage, runId)).toMatchObject({ status: "failed" })
    } finally {
      answer.release()
      await sql.close()
    }
  })
})

describe("a running workflow run", () => {
  test("whose nodes started in the same millisecond recovers in node order", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const first = await startProcess({ schemaName, queues })
    const runId = "batch-same-millisecond"

    await createTestSixb(first.host).workflows.requestById({
      workflowId: reconcileBatch.id,
      runId,
      input: { batch: "2026-11-28" },
    })
    await waitForNodeCount(first.storage, runId, 12)

    // The worker stops in the last part, after every node started in one millisecond.
    const stopping = first.worker.stop()
    lastPart.resolve()
    await stopping
    await sameStartTime(schemaName, runId)

    // The pass looks before the next worker starts. The stopped worker handed its job back, so a
    // worker started first takes the run up itself, and the pass then finds nothing lapsed: what
    // this test checks is that the pass brings the run back, and that the resume keeps node order.
    const second = await startProcess({ schemaName, queues, worker: false })
    expect(await runRunsPass(second.host)).toMatchObject({ republished: 1 })
    await second.worker.start()

    const run = await waitForRun(
      second.storage,
      runId,
      (current) => current?.status === "succeeded"
    )
    // A stopped worker hands its attempt back: the recovery is this run's first counted try.
    expect(run?.attempt).toBe(1)
    expect(run?.output).toEqual({ batch: "2026-11-28" })
  })
})

/** Runs a worker process until it prints `line`, then kills it there with SIGKILL. */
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

/** Until another session of this database waits on a row lock. */
async function waitForLockWait(sql: SQL): Promise<void> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const [row] = await sql.unsafe<{ waiting: number }[]>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`
    )
    if ((row?.waiting ?? 0) > 0) return
    if (Date.now() > deadline) throw new Error("[Test] Nothing ever waited on a lock.")
    await Bun.sleep(5)
  }
}

async function waitForNodeCount(storage: PostgresStorage, runId: string, count: number) {
  const deadline = Date.now() + 15_000
  while ((await nodeStatuses(storage, runId)).length < count) {
    if (Date.now() > deadline)
      throw new Error(`[Test] Run '${runId}' never reached ${count} nodes.`)
    await Bun.sleep(20)
  }
}

async function withSql(schemaName: string, run: (sql: SQL) => Promise<unknown>): Promise<void> {
  const sql = new SQL({ url: connectionString, max: 1 })
  try {
    await sql.unsafe(`SET search_path TO "${schemaName}"`)
    await run(sql)
  } finally {
    await sql.close()
  }
}

/** A lease only lapses with time. What the time would be is not what this test is about. */
async function letLeaseRunOut(schemaName: string, runId: string): Promise<void> {
  await withSql(schemaName, (sql) =>
    sql.unsafe(
      "UPDATE workflow_runs SET execution_queue_lease_expires_at = now() - interval '1 hour' WHERE id = $1",
      [runId]
    )
  )
}

/** One clock tick for every node: by start time and id, `node:10` sorts before `node:2`. */
async function sameStartTime(schemaName: string, runId: string): Promise<void> {
  await withSql(schemaName, (sql) =>
    sql.unsafe(
      "UPDATE workflow_node_runs SET started_at = '2026-11-28T09:00:00.000Z' WHERE workflow_run_id = $1",
      [runId]
    )
  )
}
