import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { WorkTopic, WorkWatch } from "@sixb/core/storage"
import {
  claimTestRun,
  claimTestWorkflowRun,
  createTestWorkflowExecution,
  queueTestPipelineRun,
  runWorkWakeupsContractSuite,
} from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createPgClient, type SQL } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

runWorkWakeupsContractSuite("PostgresStorage", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
  hearsOtherProcesses: true,
})

const projectId = "wakeups"

describe("PgWorkWakeups", () => {
  let storage: PostgresStorage
  let sql: SQL
  let watches: WorkWatch[] = []

  beforeEach(async () => {
    const created = await createTestStorage()
    storage = created.storage
    sql = createPgClient({
      connectionString: created.connectionString,
      schemaName: created.schemaName,
      max: 1,
    })
  })

  afterEach(async () => {
    for (const watch of watches) watch.stop()
    watches = []
    await sql.end()
    await disposeTestStorage(storage)
  })

  /** A watch that hears, and how to wait for what wakes it next. */
  async function watch(topics: readonly WorkTopic[]) {
    let woken = Promise.withResolvers<void>()
    const started = storage.wakeups.watch({
      projectId,
      topics,
      onReady: () => {
        woken.resolve()
        woken = Promise.withResolvers<void>()
      },
    })
    watches.push(started)

    // The first wake says the listener hears.
    await woken.promise
    return { nextReadyMs: () => started.nextReadyMs(), nextWake: () => woken.promise }
  }

  const startRun = async (id: string) => {
    const executionId = await createTestWorkflowExecution(storage.executions, {
      projectId,
      workflowId: "classify",
      runId: id,
    })
    await storage.workflowRuns.queue({
      id,
      projectId,
      executionId,
      workflowId: "classify",
      input: {},
    })
    const { execution } = await claimTestWorkflowRun(storage.workflowRuns, { projectId, id })
    return execution.token
  }

  /** Puts a running run to sleep. */
  const fallAsleep = (id: string, wakeAt: string) =>
    sql.unsafe(
      `UPDATE workflow_runs
       SET status = 'waiting', execution_token = NULL, execution_lease_expires_at = NULL,
           wake_at = now() + interval '${wakeAt}'
       WHERE id = $1`,
      [id]
    )

  const sleepFor = async (id: string, wakeAt: string) => {
    await startRun(id)
    await fallAsleep(id, wakeAt)
  }

  // Reproduce: leave `execution_lease_expires_at` out of `heldRuns`; nothing says when the run of a
  // lost worker may be taken back, and its next worker finds it at a later look.
  test("says in how long the lease of a lost worker's run ends", async () => {
    const { nextReadyMs } = await watch(["pipeline"])
    expect(await nextReadyMs()).toBeNull()

    await queueTestPipelineRun(storage, { id: "lost", projectId, pipelineId: "daily" })
    await claimTestRun(storage.pipelineRuns, { projectId, id: "lost" })
    const leased = (await nextReadyMs()) ?? 0

    expect(leased).toBeGreaterThan(50_000)
    expect(leased).toBeLessThanOrEqual(60_000)

    // Its lease over, it may be ready already: no wait to promise.
    await sql`UPDATE pipeline_runs SET execution_lease_expires_at = now() - interval '1 second'`
    expect(await nextReadyMs()).toBeLessThanOrEqual(0)
  })

  // Reproduce: drop the lease from the `pipeline_runs_ready` trigger's condition.
  test("a lease that ends earlier than it said wakes the workers", async () => {
    const { nextWake } = await watch(["pipeline"])
    await queueTestPipelineRun(storage, { id: "run-1", projectId, pipelineId: "daily" })
    await claimTestRun(storage.pipelineRuns, { projectId, id: "run-1" })

    const woken = nextWake()
    await sql`UPDATE pipeline_runs SET execution_lease_expires_at = now() - interval '1 hour'`
    await woken

    expect((await storage.pipelineRuns.claimNext({ projectId }))?.run.id).toBe("run-1")
  })

  test("says in how long the first of the delays it knows passes", async () => {
    const { nextReadyMs } = await watch(["workflow", "job:lake.retention"])

    // Further than `setTimeout` counts, which a worker never hands it.
    await sleepFor("for-a-year", "1 year")
    expect(await nextReadyMs()).toBeGreaterThan(2 ** 31)

    const job = { projectId, kind: "lake.retention", payload: {} }
    await storage.jobs.put({ ...job, key: "later", delayMs: 600_000 })
    expect(await nextReadyMs()).toBeLessThanOrEqual(600_000)

    // Nobody here watches jobs of that kind.
    await storage.jobs.put({ ...job, kind: "artifact.pdf", key: "other" })
    expect(await nextReadyMs()).toBeGreaterThan(0)

    await sleepFor("due", "0 seconds")
    expect(await nextReadyMs()).toBeLessThanOrEqual(0)
  })

  // A sleep due before an idle worker's next look, 5 s at most, cannot wait for it.
  // Reproduce: drop `wake_at` from the `workflow_runs_ready` trigger's condition.
  test("a run that falls asleep for less than a worker's look wakes the workers", async () => {
    // Watched once the run is queued: only its sleep can wake the watch.
    await startRun("soon")
    const { nextReadyMs, nextWake } = await watch(["workflow"])

    const woken = nextWake()
    await fallAsleep("soon", "2 seconds")
    await woken

    expect(await nextReadyMs()).toBeLessThanOrEqual(2_000)
  })

  // Its children all ended before it parked: it is due at once, on a time it already had.
  // Reproduce: leave the change of status out of the `workflow_runs_ready` trigger's `wake_at` clause.
  test("a run woken while it ran wakes the workers when it falls asleep", async () => {
    const executionToken = await startRun("parent")
    const nodeRunId = "parent:children"
    await storage.workflowRuns.nodes.start({
      id: nodeRunId,
      projectId,
      workflowRunId: "parent",
      workflowId: "classify",
      nodeIndex: 0,
      nodeType: "forEach",
      nodeId: "each",
      nodeKey: "each",
      input: {},
      executionToken,
    })
    await storage.workflowRuns.wake({ projectId, id: "parent", nodeRunId })
    const { nextReadyMs, nextWake } = await watch(["workflow"])

    const woken = nextWake()
    await storage.workflowRuns.park({
      projectId,
      id: "parent",
      nodeRunId,
      executionToken,
      reason: "children",
      wakeAt: new Date(Date.now() + 15 * 60_000),
    })
    await woken

    expect(await nextReadyMs()).toBeLessThanOrEqual(0)
  })

  // Reproduce: leave `onHearing` out of `receive`; what was queued while nobody heard waits.
  test("a listening connection that drops is opened again, and every worker looks then", async () => {
    const { nextReadyMs, nextWake } = await watch(["pipeline"])
    const woken = nextWake()

    await sql`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE query ILIKE 'listen%' AND datname = current_database() AND pid <> pg_backend_pid()
    `
    await woken

    expect(await nextReadyMs()).toBeNull()
    const queued = nextWake()
    await queueTestPipelineRun(storage, { id: "run-1", projectId, pipelineId: "daily" })
    await queued
  })
})
