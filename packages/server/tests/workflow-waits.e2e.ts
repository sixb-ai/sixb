import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { migrateStorage, type SixbHost, WorkflowValidationError } from "@sixb/core"
import { republishLostRuns } from "@sixb/core/internal/workers"
import type { ResumedWorkflowRun, WorkflowRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { SQL } from "bun"
import type { PostgresStorage } from "../../../storage/pg/src"
import { PgWorkflowRunStorage } from "../../../storage/pg/src/pg-workflow-run-storage"
import { WorkflowWorker } from "../../workflow-worker/src"
import { failRunThatCannotResume } from "../../workflow-worker/src/run-workflow-job"
import {
  checkInvoice,
  createProjectHost,
  lastPart,
  type ProjectVersion,
  reconcileBatch,
  stepCalls,
} from "./fixtures/workflow-waits/project"

// A waiting workflow run always wakes or ends, on PostgreSQL with real workers: an agent's check
// that ends while no worker runs, a deploy that changes the check while runs wait on it, two
// workers on one wake, a worker killed in the middle of its park, and recovery of nodes that
// started together.
//
// To see what each guard proves, remove it and run this file:
// - the waiting branch of `PgWorkflowRunStorage.claimNext`: "is resumed by the next claim" stays
//   waiting.
// - `failRunThatCannotResume` in `runWorkflowResumeJob`: "a deploy" leaves the run waiting.
// - the `assertStartedNodesUnchanged` of `createForAgentNodeResume` (workflow-run-session.ts): "a
//   deploy inserted a step" fails as `workflow.node_failed`, with no word of the node that moved.
// - the `FOR UPDATE SKIP LOCKED` of each candidate in `PgWorkflowRunStorage.claimNext`: "two
//   workers" both take the woken run.
// - the `orderColumn: "node_index"` of `PgWorkflowNodeRunStorage.list`: "nodes that started in the
//   same millisecond" fails the run with `node history has nodeIndex '10' at index 2`.

const KILLED_PROCESS = join(import.meta.dir, "fixtures/workflow-waits/park-and-hang.ts")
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

/** A process of the deployment: its host and its worker. */
async function startProcess(options: {
  readonly schemaName: string
  readonly version?: ProjectVersion
  readonly worker?: boolean
}) {
  const { host, storage } = createProjectHost({
    connectionString,
    schemaName: options.schemaName,
    version: options.version,
    extraWorkflows: [reconcileBatch],
  })
  cleanups.push(() => storage.close())

  const worker = new WorkflowWorker(host)
  if (options.worker !== false) await worker.start()
  cleanups.push(() => worker.stop())

  return { host, storage, worker }
}

async function requestCheck(host: SixbHost, runId: string): Promise<void> {
  await createTestSixb(host).workflows.requestById({
    workflowId: checkInvoice().id,
    runId,
    input: { invoice },
  })
}

/**
 * The agent worker's part, once its step ended: the step's output and the run's wake commit
 * together, and the next workflow claim resumes the run.
 */
async function finishCheck(
  { host, storage }: { readonly host: SixbHost; readonly storage: PostgresStorage },
  runId: string
): Promise<void> {
  const projectId = host.id
  const nodeRunId = `${runId}:node:1`
  // The agent worker's claim, which gives the node its token.
  const token = (await storage.workflowRuns.agentNodes.claimNext({ projectId }))?.run.execution
    ?.token
  if (!token) throw new Error("[Test] Expected the agent node to be claimed.")

  const woken = await storage.transaction(async (tx) => {
    const runs = tx.workflowRuns
    if (!runs) throw new Error("[Test] The transaction has no workflow run storage.")

    await runs.agentNodes.finish({
      projectId,
      nodeRunId,
      executionToken: token,
      status: "succeeded",
    })
    await runs.nodes.finish({
      projectId,
      id: nodeRunId,
      status: "succeeded",
      output: { approved: true },
    })

    return runs.wake({ projectId, id: runId, nodeRunId })
  })
  if (!woken) throw new Error(`[Test] Run '${runId}' was not waiting on its check.`)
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
    events: host.events,
    now: new Date(Date.now() + laterByMs),
  })
}

describe("a waiting workflow run", () => {
  test("whose check ended while no worker ran is resumed by the next claim", async () => {
    const schemaName = await createSchema()
    const first = await startProcess({ schemaName })
    const runId = "check-ended-while-stopped"
    const calls = stepCalls.recordCheck

    await requestCheck(first.host, runId)
    await waitForRun(first.storage, runId, (run) => run?.status === "waiting")

    // Nothing is asked for when the check ends: the row is all a worker needs.
    await first.worker.stop()
    await finishCheck(first, runId)

    const due = await readRun(first.storage, runId)
    expect(due).toMatchObject({
      status: "waiting",
      wait: { reason: "agent", nodeRunId: `${runId}:node:1` },
    })
    expect(due?.wait?.wakeAt).toBeInstanceOf(Date)

    const second = await startProcess({ schemaName })
    const run = await waitForRun(
      second.storage,
      runId,
      (current) => current?.status === "succeeded"
    )
    expect(run?.output).toEqual({ recorded: true })
    expect(run?.attempt).toBe(1)
    expect(stepCalls.recordCheck - calls).toBe(1)
    expect(await runRunsPass(second.host)).toMatchObject({ settled: 0 })
  })

  test("after a deploy changed its agent step ends failed, naming the node", async () => {
    const schemaName = await createSchema()
    const before = await startProcess({ schemaName })
    const runId = "check-across-deploy"

    await requestCheck(before.host, runId)
    await waitForRun(before.storage, runId, (run) => run?.status === "waiting")

    // The check ends on the old version, and its resume reaches the new one.
    await before.worker.stop()
    await finishCheck(before, runId)
    const after = await startProcess({ schemaName, version: "v2" })

    const run = await waitForRun(after.storage, runId, (current) => current?.status === "failed")

    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      message:
        "The workflow changed in a way this run can't resume on. Node 2, agent 'check-payment', returned an output that no longer fits its schema.",
      details: { nodeId: "check-payment", nodeIndex: 1, nodeRunId: `${runId}:node:1` },
    })
    expect(run?.wait).toBeUndefined()
    expect(await runRunsPass(after.host)).toMatchObject({ settled: 0 })
  })

  test("after a deploy inserted a step before its agent step ends failed, and says why", async () => {
    const schemaName = await createSchema()
    const before = await startProcess({ schemaName })
    const runId = "check-after-inserted-step"

    await requestCheck(before.host, runId)
    await waitForRun(before.storage, runId, (run) => run?.status === "waiting")

    // The check ends on the old version, and its resume reaches the new one, whose check is one
    // node further.
    await before.worker.stop()
    await finishCheck(before, runId)
    const after = await startProcess({ schemaName, version: "v3" })

    const run = await waitForRun(after.storage, runId, (current) => current?.status === "failed")

    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      message:
        "The workflow changed in a way this run can't resume on. Node 2, agent 'check-payment', is now step 'check-supplier'.",
      details: { nodeId: "check-payment", nodeIndex: 1, nodeRunId: `${runId}:node:1` },
    })
    expect(run?.wait).toBeUndefined()
    expect(await runRunsPass(after.host)).toMatchObject({ settled: 0 })
  })

  test("woken under two workers at once is resumed by one", async () => {
    const schemaName = await createSchema()
    const first = await startProcess({ schemaName })
    // The second worker of the deployment, claiming from the same table.
    await startProcess({ schemaName })
    const runId = "check-two-workers"
    const calls = stepCalls.recordCheck

    await requestCheck(first.host, runId)
    await waitForRun(first.storage, runId, (run) => run?.status === "waiting")

    // A resume runs on a store made for it: both processes' go through here.
    const outcomes: ResumedWorkflowRun["outcome"][] = []
    const resume = PgWorkflowRunStorage.prototype.resume
    cleanups.push(async () => {
      PgWorkflowRunStorage.prototype.resume = resume
    })
    PgWorkflowRunStorage.prototype.resume = async function (input) {
      const resumed = await resume.call(this, input)
      outcomes.push(resumed.outcome)
      return resumed
    }

    await finishCheck(first, runId)

    const run = await waitForRun(first.storage, runId, (current) => current?.status === "succeeded")

    expect(outcomes).toEqual(["resumed"])
    expect(stepCalls.recordCheck - calls).toBe(1)
    expect(run?.attempt).toBe(1)
    expect(await nodeStatuses(first.storage, runId)).toEqual([
      "match-invoice:succeeded",
      "check-payment:succeeded",
      "record-check:succeeded",
    ])
  })

  test("whose worker was killed mid-park parks once, and wakes", async () => {
    const schemaName = await createSchema()
    const runId = "check-killed-mid-park"
    const agentStep = (storage: PostgresStorage) =>
      storage.workflowRuns.agentNodes.getByNodeRunId({
        projectId: "accounts-payable",
        nodeRunId: `${runId}:node:1`,
      })

    await killWhen(KILLED_PROCESS, schemaName, runId, "parking")

    // The process is gone, and its park never committed. The restarted worker starts once the
    // run's lease has lapsed.
    const restarted = await startProcess({ schemaName, worker: false })
    const { storage } = restarted
    expect(await readRun(storage, runId)).toMatchObject({ status: "running" })
    expect(await nodeStatuses(storage, runId)).toEqual([
      "match-invoice:succeeded",
      "check-payment:running",
    ])
    expect(await agentStep(storage)).toBeNull()

    await letLeaseRunOut(schemaName, runId)
    await restarted.worker.start()
    await waitForRun(storage, runId, (run) => run?.status === "waiting")

    expect(await agentStep(storage)).toMatchObject({ status: "queued" })

    await finishCheck(restarted, runId)
    const run = await waitForRun(storage, runId, (current) => current?.status === "succeeded")
    expect(run?.output).toEqual({ recorded: true })
  })
})

describe("ending a run that cannot resume", () => {
  // Before the fix it took the run, then the agent step: against the step's own end, which takes
  // its row, then the run, PostgreSQL ended one of them with `deadlock detected`. Reproduce by
  // moving the `runs.resume` of `failRunThatCannotResume` (run-workflow-job.ts) before `endWaitOf`.
  test("locks the agent step before the run, as the step's end does", async () => {
    const schemaName = await createSchema()
    const { host, storage, worker } = await startProcess({ schemaName })
    const runId = "check-ended-under-its-step"

    await requestCheck(host, runId)
    const waiting = await waitForRun(storage, runId, (run) => run?.status === "waiting")
    await worker.stop()

    // The run comes due, and a claim takes it as it waits: what ends it below is that claim's.
    await storage.workflowRuns.wake({ projectId: host.id, id: runId, nodeRunId: `${runId}:node:1` })
    const claim = await storage.workflowRuns.claimNext({
      projectId: host.id,
      definitionHashes: new Map([[checkInvoice().id, waiting?.definitionHash ?? ""]]),
    })
    const execution = claim?.run.execution
    if (!execution) throw new Error(`[Test] Run '${runId}' was not claimed.`)

    // The step's end has its row, and is about to take the run.
    const sql = new SQL({ url: connectionString, max: 2 })
    const stepEnd = await sql.reserve()
    try {
      await stepEnd.unsafe("BEGIN")
      await stepEnd.unsafe(`SET LOCAL search_path TO "${schemaName}"`)
      await stepEnd.unsafe(
        "SELECT node_run_id FROM workflow_agent_node_runs WHERE node_run_id = $1 FOR UPDATE",
        [`${runId}:node:1`]
      )

      const ending = failRunThatCannotResume(
        {
          projectId: host.id,
          storage: host.storage,
          workflow: checkInvoice(),
          runId,
          nodeRunId: `${runId}:node:1`,
          execution,
        },
        new WorkflowValidationError("[Test] What the run stored no longer fits.")
      )
      await waitForLockWait(sql)

      await stepEnd.unsafe("SET LOCAL lock_timeout = '3s'")
      const runLock = await stepEnd
        .unsafe("SELECT id FROM workflow_runs WHERE id = $1 FOR UPDATE", [runId])
        .then(() => "taken")
        .catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
      await stepEnd.unsafe("COMMIT")

      await ending
      expect(runLock).toBe("taken")
      expect(await readRun(storage, runId)).toMatchObject({ status: "failed" })
    } finally {
      stepEnd.release()
      await sql.close()
    }
  })
})

describe("a running workflow run", () => {
  test("whose nodes started in the same millisecond recovers in node order", async () => {
    const schemaName = await createSchema()
    const first = await startProcess({ schemaName })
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

    // The stopped worker handed the run back, so the next worker's claim takes it up: what this
    // test checks is that the resume keeps node order.
    const second = await startProcess({ schemaName })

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
