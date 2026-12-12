import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { InMemoryStorage } from "../src"
import type { EventsAppendInput } from "../src/events/service"
import type { PipelineRunRecord, SyncRunRecord, WorkflowRunRecord } from "../src/storage"
import { ORPHANED_RUN_AFTER_MS, RUN_LEASE_MS } from "../src/storage/run-claim"
import {
  claimTestRun,
  claimTestWorkflowRun,
  createTestWorkflowExecution,
  queueTestPipelineRun,
  queueTestProjectionRun,
  takeTestProjectionRun,
} from "../src/testing"
import { queueTestSyncRun } from "../src/testing/sync-execution"
import { countLostRuns, endLostRuns } from "../src/workers/lost-runs"

const projectId = "lost-runs"
const longAgo = new Date("2026-11-01T00:00:00.000Z")
const now = new Date("2026-11-01T01:00:00.000Z")

afterEach(() => setSystemTime())

/** Claims read the process clock: pinned at `at`, a claim takes a run as it would have then. */
async function at<T>(time: Date, claim: () => Promise<T>): Promise<T> {
  setSystemTime(time)
  try {
    return await claim()
  } finally {
    setSystemTime()
  }
}

type RunStore = "syncRuns" | "pipelineRuns" | "workflowRuns"
type ClaimedRun = SyncRunRecord | PipelineRunRecord | WorkflowRunRecord

function createFixture() {
  const storage = new InMemoryStorage()
  const emitted: EventsAppendInput["events"][number][] = []
  const events = {
    async emit(input: EventsAppendInput) {
      emitted.push(...input.events)
    },
  }

  return {
    storage,
    emitted,
    pass: (limit?: number, at = now) => endLostRuns({ projectId, storage, events, now: at, limit }),
    count: () => countLostRuns({ projectId, storage, events, now }),
    queueSync: (id: string, queuedAt = longAgo) =>
      queueTestSyncRun(storage, {
        id,
        projectId,
        syncId: `sync-of-${id}`,
        datasetId: "orders",
        mode: "append",
        queuedAt,
      }),
    queuePipeline: (id: string, queuedAt = longAgo) =>
      queueTestPipelineRun(storage, { id, projectId, pipelineId: "customers", queuedAt }),
    queueWorkflow: async (id: string, queuedAt = longAgo) => {
      const executionId = await createTestWorkflowExecution(storage.executions, {
        projectId,
        workflowId: "review",
        runId: id,
      })
      return storage.workflowRuns.queue({
        id,
        projectId,
        executionId,
        workflowId: "review",
        input: {},
        queuedAt,
      })
    },
    parkWorkflow: (id: string, wakeAt: Date) => parkTestWorkflowRun(storage, id, wakeAt),
    queueProjection: (id: string, queuedAt = longAgo) =>
      queueTestProjectionRun(storage, { ...projectionRun(id, queuedAt), queuedAt }),
    /** Claim the next run of `runs`, which must be `id`, as a worker would at `time`. */
    claim: (runs: RunStore, id: string, time = now) =>
      at(time, () =>
        runs === "workflowRuns"
          ? claimTestWorkflowRun(storage.workflowRuns, { projectId, id })
          : claimTestRun<ClaimedRun>(storage[runs], { projectId, id })
      ),
    /** Move a claimed run's lease, as time passing would. */
    setLease(runs: RunStore, id: string, leaseExpiresAt: Date) {
      const row = runRows(storage, runs)
      const key = `${projectId}:${id}`
      const stored = row.get(key) as { execution: object }
      row.set(key, { ...stored, execution: { ...stored.execution, leaseExpiresAt } })
    },
  }
}

/** A replacement run of its own dataset version, created when it is queued. */
function projectionRun(id: string, createdAt: Date) {
  return {
    id,
    projectId,
    target: { objectTypeId: "Device" },
    identity: {
      projectionId: "devices",
      projectionKind: "object",
      protocol: "replacement",
      datasetVersion: { datasetId: "devices", versionId: id, createdAt: createdAt.toISOString() },
      ontologyRevision: "ontology-1",
      projectionRevision: "projection-1",
      ownershipHash: "ownership-1",
    },
  } as const
}

describe("endLostRuns", () => {
  // Reproduce: list with `now` minus 30 s as `queuedBefore` and `lapsedBy`; these end `cancelled`.
  test("leaves a queued or lapsed run of every primitive to the next claim", async () => {
    const fixture = createFixture()
    await fixture.queueSync("sync-waiting")
    await fixture.queuePipeline("pipeline-waiting")
    await fixture.queueWorkflow("workflow-queued")
    await fixture.queueProjection("projection-waiting")
    await fixture.queueWorkflow("workflow-lapsed")
    await fixture.claim("workflowRuns", "workflow-lapsed")
    fixture.setLease("workflowRuns", "workflow-lapsed", new Date(now.getTime() - 60_000))

    await expect(fixture.pass()).resolves.toEqual({ ended: 0 })

    await expect(
      fixture.storage.syncRuns.getById({ projectId, id: "sync-waiting" })
    ).resolves.toMatchObject({ status: "queued" })
    await expect(
      fixture.storage.pipelineRuns.getById({ projectId, id: "pipeline-waiting" })
    ).resolves.toMatchObject({ status: "queued" })
    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "workflow-queued" })
    ).resolves.toMatchObject({ status: "queued" })
    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "workflow-lapsed" })
    ).resolves.toMatchObject({ status: "running" })
    await expect(
      fixture.storage.projectionRuns.getById({ projectId, id: "projection-waiting" })
    ).resolves.toMatchObject({ status: "queued" })
  })

  // Reproduce: drop the lease from the in-memory `listLost`; the live run ends under its worker.
  test("ends a run whose lease lapsed a week ago, and leaves a live one", async () => {
    const fixture = createFixture()
    const longer = new Date(now.getTime() - 7 * 24 * 60 * 60_000)

    await fixture.queueWorkflow("workflow-live", longer)
    await fixture.queueWorkflow("workflow-lapsed", longer)
    await fixture.claim("workflowRuns", "workflow-lapsed", longer)
    await fixture.claim("workflowRuns", "workflow-live", longer)
    fixture.setLease("workflowRuns", "workflow-lapsed", longer)
    fixture.setLease("workflowRuns", "workflow-live", new Date(now.getTime() + 60_000))

    await expect(fixture.pass()).resolves.toEqual({ ended: 1 })

    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "workflow-lapsed" })
    ).resolves.toMatchObject({ status: "cancelled" })
    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "workflow-live" })
    ).resolves.toMatchObject({ status: "running" })
  })

  test("looks at no more than its limit per lane, oldest first", async () => {
    const fixture = createFixture()
    const longer = new Date(now.getTime() - 7 * 24 * 60 * 60_000)
    await fixture.queueWorkflow("workflow-newer", new Date(longer.getTime() - 1_000))
    await fixture.queueWorkflow("workflow-oldest", new Date(longer.getTime() - 2_000))

    await expect(fixture.pass(1)).resolves.toEqual({ ended: 1 })

    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "workflow-oldest" })
    ).resolves.toMatchObject({ status: "cancelled" })
    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "workflow-newer" })
    ).resolves.toMatchObject({ status: "queued" })
  })

  test("a lane that fails does not hold the other, and still reaches the caller", async () => {
    const fixture = createFixture()
    await fixture.queueWorkflow("workflow-stale", new Date(now.getTime() - 7 * 24 * 60 * 60_000))
    fixture.storage.syncRuns.listLost = () => Promise.reject(new Error("sync runs unavailable"))

    await expect(fixture.pass()).rejects.toThrow("sync runs unavailable")

    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "workflow-stale" })
    ).resolves.toMatchObject({ status: "cancelled" })
  })

  // What an older version leaves: `running`, with neither lease nor hand-back.
  async function leaveRunningWithoutLease(
    fixture: ReturnType<typeof createFixture>,
    startedAt: Date
  ) {
    await fixture.queueSync("sync-old")
    await fixture.queuePipeline("pipeline-old")
    await fixture.claim("syncRuns", "sync-old", startedAt)
    const pipeline = await fixture.claim("pipelineRuns", "pipeline-old", startedAt)
    await fixture.storage.pipelineRuns.startStep({
      projectId,
      id: "pipeline-old:step:1:clean",
      executionToken: pipeline.execution.token,
      pipelineRunId: "pipeline-old",
      pipelineId: "customers",
      stepId: "clean",
      datasetId: "customers",
      mode: "append",
      inputs: [],
    })

    const syncs = runRows(fixture.storage, "syncRuns")
    const pipelines = runRows(fixture.storage, "pipelineRuns")
    syncs.set(`${projectId}:sync-old`, {
      ...syncs.get(`${projectId}:sync-old`),
      execution: undefined,
    })
    pipelines.set(`${projectId}:pipeline-old`, {
      ...pipelines.get(`${projectId}:pipeline-old`),
      execution: undefined,
    })
  }

  // Treat every run with no lease as lost to watch a rolling deploy cancel a live run.
  test("leaves a run of an older version alone while its worker may still be alive", async () => {
    const fixture = createFixture()
    await leaveRunningWithoutLease(fixture, new Date(now.getTime() - ORPHANED_RUN_AFTER_MS + 1))

    await expect(fixture.pass()).resolves.toEqual({ ended: 0 })

    await expect(
      fixture.storage.syncRuns.finish({
        projectId,
        id: "sync-old",
        status: "succeeded",
        rowsRead: 0,
      })
    ).resolves.toMatchObject({ status: "succeeded" })
  })

  // Let the failure leave `endLane` at once to watch one bad row hold the lane back for good.
  test("a run that cannot be ended does not hold back the lane", async () => {
    const fixture = createFixture()
    await leaveRunningWithoutLease(fixture, new Date(now.getTime() - ORPHANED_RUN_AFTER_MS))
    // Listed after the running one: a running run comes first.
    await fixture.queuePipeline("pipeline-stale", new Date(now.getTime() - 7 * 24 * 60 * 60_000))

    const finish = fixture.storage.pipelineRuns.finish.bind(fixture.storage.pipelineRuns)
    fixture.storage.pipelineRuns.finish = (input) =>
      input.id === "pipeline-old" ? Promise.reject(new Error("row refused")) : finish(input)

    await expect(fixture.pass()).rejects.toThrow("Could not end every lost run")

    await expect(
      fixture.storage.pipelineRuns.getById({ projectId, id: "pipeline-stale" })
    ).resolves.toMatchObject({ status: "cancelled" })
  })

  // Reproduce: list with `orphanedBefore` as `queuedBefore`; the runs stay ready a week too long.
  test("ends a run lost for a week instead of bringing it back", async () => {
    const fixture = createFixture()
    const longer = new Date(now.getTime() - 7 * 24 * 60 * 60_000)
    await fixture.queueSync("sync-stale", longer)
    await fixture.queuePipeline("pipeline-stale", longer)
    await fixture.queueWorkflow("workflow-stale", longer)
    await fixture.queueProjection("projection-stale", longer)
    await fixture.queueWorkflow("workflow-outage", new Date(longer.getTime() + 60_000))

    await expect(fixture.pass()).resolves.toEqual({ ended: 4 })

    await expect(
      fixture.storage.projectionRuns.getById({ projectId, id: "projection-stale" })
    ).resolves.toMatchObject({ status: "cancelled", error: { code: "runtime.cancelled" } })

    await expect(
      fixture.storage.syncRuns.getById({ projectId, id: "sync-stale" })
    ).resolves.toMatchObject({ status: "cancelled", error: { code: "runtime.cancelled" } })
    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "workflow-stale" })
    ).resolves.toMatchObject({ status: "cancelled" })
    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "workflow-outage" })
    ).resolves.toMatchObject({ status: "queued" })
  })

  // Reproduce: return `run` unchanged for a keyed queued run in `selectLostWorkflowRuns` (and the
  // stores' `listLost`). The run held behind the parked one is then a week-old lost run, and ends.
  test("leaves a run held behind a run parked for a week, and counts from when its key had room", async () => {
    const fixture = createFixture()
    const weekAgo = new Date(now.getTime() - 8 * 24 * 60 * 60_000)
    await parkTestWorkflowRun(fixture.storage, "parked-a-week", undefined, "thread-1", weekAgo)
    await queueKeyedWorkflowRun(fixture.storage, "held", "thread-1", weekAgo)

    await expect(fixture.pass()).resolves.toEqual({ ended: 0 })
    await expect(fixture.count()).resolves.toContainEqual({ primitive: "workflow", end: 0 })

    // The parked run is cancelled a minute ago: the held run has had room since, and stays ready.
    await fixture.storage.workflowRuns.cancel({
      projectId,
      id: "parked-a-week",
      cancelledAt: new Date(now.getTime() - 60_000),
    })
    await expect(fixture.pass()).resolves.toEqual({ ended: 0 })
    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "held" })
    ).resolves.toMatchObject({ status: "queued" })
  })

  // The run behind the one it ends is then the head of the key: the next claim takes it.
  test("ends a key's next run that has had room for a week, and leaves the one behind it ready", async () => {
    const fixture = createFixture()
    const weekAgo = new Date(now.getTime() - 8 * 24 * 60 * 60_000)
    await queueKeyedWorkflowRun(fixture.storage, "lost-for-a-week", "thread-1", weekAgo)
    await queueKeyedWorkflowRun(fixture.storage, "behind", "thread-1", now)

    await expect(fixture.pass()).resolves.toEqual({ ended: 1 })
    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "lost-for-a-week" })
    ).resolves.toMatchObject({ status: "cancelled" })
    const next = await fixture.storage.workflowRuns.claimNext({
      projectId,
      definitionHashes: new Map([["resolve-invoice", "resolve-invoice-shape"]]),
      concurrencyLimits: new Map([["resolve-invoice", 1]]),
    })
    expect(next?.run.id).toBe("behind")
  })

  // Reproduce: drop `settleOrphans` from the workflow lane. The child its parent's cancel left
  // running keeps its key, and the run behind it waits for the week-old rule.
  test("ends the children of a parent that ended when the cascade that ends them was lost", async () => {
    const fixture = createFixture()
    const runs = fixture.storage.workflowRuns
    const limits = new Map([["classify-thread", 1]])

    // A parent runs a child that holds thread-1; the parent is cancelled, and its cascade lost.
    await queueKeyedWorkflowRun(fixture.storage, "pass", "nightly", longAgo)
    const parent = await at(now, () => claimTestWorkflowRun(runs, { projectId, id: "pass" }))
    await runs.nodes.start({
      id: "pass:node:0",
      projectId,
      workflowRunId: "pass",
      workflowId: "resolve-invoice",
      nodeIndex: 0,
      nodeType: "workflow",
      nodeId: "classify-thread",
      nodeKey: "classifyThread",
      input: {},
      executionToken: parent.execution.token,
    })
    await runs.children.queue({
      projectId,
      parentRunId: "pass",
      parentNodeRunId: "pass:node:0",
      executionToken: parent.execution.token,
      runs: [
        {
          id: "pass:workflow:0",
          executionId: await childExecution(fixture.storage, "pass:workflow:0"),
          workflowId: "classify-thread",
          input: {},
          concurrencyKey: "thread-1",
        },
      ],
    })
    await at(now, () => claimTestWorkflowRun(runs, { projectId, id: "pass:workflow:0" }))
    await runs.cancel({ projectId, id: "pass", nodeRunIds: ["pass:node:0"] })

    await queueKeyedWorkflowRun(fixture.storage, "next", "thread-1", now, "classify-thread")
    const claimNext = () =>
      at(now, () =>
        runs.claimNext({
          projectId,
          definitionHashes: new Map([["classify-thread", "classify-thread-shape"]]),
          concurrencyLimits: limits,
        })
      )
    expect(await claimNext()).toBeNull()

    await fixture.pass()

    await expect(runs.getById({ projectId, id: "pass:workflow:0" })).resolves.toMatchObject({
      status: "cancelled",
    })
    await expect(claimNext()).resolves.toMatchObject({ outcome: "started", run: { id: "next" } })
  })

  // Before the fix a run due weeks ago resumed on upgrade day. Reproduce: drop the workflow lane's
  // `listDue`; the run below stays due for a claim to resume.
  test("ends a waiting run due for a week instead of resuming it", async () => {
    const fixture = createFixture()
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60_000)
    await fixture.parkWorkflow("wf-stale", weekAgo)

    await expect(fixture.pass()).resolves.toEqual({ ended: 1 })

    const run = await fixture.storage.workflowRuns.getById({ projectId, id: "wf-stale" })
    const nodes = await fixture.storage.workflowRuns.nodes.list({
      projectId,
      workflowRunId: "wf-stale",
    })
    expect(run).toMatchObject({ status: "cancelled", error: { code: "runtime.cancelled" } })
    expect(run?.error?.message).toContain("due a week ago")
    expect(nodes.nodes.map((node) => node.status)).toEqual(["cancelled"])
    expect(fixture.emitted).toMatchObject([
      { type: "workflow.run.finished", payload: { runId: "wf-stale", status: "cancelled" } },
    ])
  })

  // Reproduce: let the in-memory `listQueued` and `cancelQueued` take a running run; it ends
  // without releasing what it staged.
  test("leaves a projection's running run to its claim, however long it was lost", async () => {
    const fixture = createFixture()
    const longer = new Date(now.getTime() - 7 * 24 * 60 * 60_000)
    await fixture.queueProjection("projection-lapsed", longer)
    // Claimed a lease's length before `longer`, so its lease lapsed then.
    await at(new Date(longer.getTime() - RUN_LEASE_MS), () =>
      takeTestProjectionRun(fixture.storage.projectionRuns, { projectId, id: "projection-lapsed" })
    )

    await expect(fixture.pass()).resolves.toEqual({ ended: 0 })

    await expect(
      fixture.storage.projectionRuns.getById({ projectId, id: "projection-lapsed" })
    ).resolves.toMatchObject({ status: "running" })
  })

  // Reproduce: count every listed run as ended; this pass says it ended a run a claim took.
  test("leaves a queued projection run a claim takes first", async () => {
    const fixture = createFixture()
    // Lost to a sweeper a week on, still fresh to the claim, which reads the real clock.
    const queuedAt = new Date()
    const weekOn = new Date(queuedAt.getTime() + 8 * 24 * 60 * 60_000)
    await fixture.queueProjection("projection-stale", queuedAt)
    const listQueued = fixture.storage.projectionRuns.listQueued.bind(
      fixture.storage.projectionRuns
    )
    fixture.storage.projectionRuns.listQueued = async (input) => {
      const queued = await listQueued(input)
      await fixture.storage.projectionRuns.claimNext({ projectId })
      return queued
    }

    await expect(fixture.pass(undefined, weekOn)).resolves.toEqual({ ended: 0 })

    await expect(
      fixture.storage.projectionRuns.getById({ projectId, id: "projection-stale" })
    ).resolves.toMatchObject({ status: "running" })
  })

  test("counts what the next pass would end, and moves nothing", async () => {
    const fixture = createFixture()
    const longer = new Date(now.getTime() - 7 * 24 * 60 * 60_000)
    await fixture.queueSync("sync-stale", longer)
    await fixture.queueSync("sync-lost")
    await fixture.queuePipeline("pipeline-lost")
    await fixture.queueWorkflow("workflow-lost")
    await fixture.queueProjection("projection-stale", longer)

    // A run lost for less than a week is only ready: the next claim takes it.
    await expect(fixture.count()).resolves.toEqual([
      { primitive: "sync", end: 1 },
      { primitive: "pipeline", end: 0 },
      { primitive: "workflow", end: 0 },
      { primitive: "projection", end: 1 },
    ])

    await expect(
      fixture.storage.syncRuns.getById({ projectId, id: "sync-stale" })
    ).resolves.toMatchObject({ status: "queued" })
  })

  test("ends a run of an older version once its worker cannot still be alive", async () => {
    const fixture = createFixture()
    await leaveRunningWithoutLease(fixture, new Date(now.getTime() - ORPHANED_RUN_AFTER_MS))

    await expect(fixture.pass()).resolves.toEqual({ ended: 2 })

    await expect(
      fixture.storage.syncRuns.getById({ projectId, id: "sync-old" })
    ).resolves.toMatchObject({
      status: "cancelled",
      error: { code: "runtime.cancelled", message: expect.stringContaining("worker") },
    })

    const { steps } = await fixture.storage.pipelineRuns.listSteps({
      projectId,
      pipelineRunId: "pipeline-old",
    })
    expect(steps.map((step) => step.status)).toEqual(["cancelled"])

    expect(fixture.emitted.map((event) => event.type).sort()).toEqual([
      "pipeline.run.finished",
      "sync.run.finished",
    ])
  })
})

/** The in-memory stores' rows, reached to leave what only time or an older version could write. */
function runRows(storage: InMemoryStorage, runs: RunStore): Map<string, object> {
  const store = storage[runs] as unknown as {
    readonly rows?: Map<string, object>
    readonly runs?: Map<string, object>
  }
  return (store.rows ?? store.runs) as Map<string, object>
}

/** A workflow run parked on its first node, made due at `wakeAt`. */
async function queueKeyedWorkflowRun(
  storage: InMemoryStorage,
  id: string,
  concurrencyKey: string,
  queuedAt: Date,
  workflowId = "resolve-invoice"
): Promise<void> {
  const executionId = await createTestWorkflowExecution(storage.executions, {
    projectId,
    workflowId,
    runId: id,
  })
  await storage.workflowRuns.queue({
    id,
    projectId,
    executionId,
    workflowId,
    input: {},
    queuedAt,
    concurrencyKey,
  })
}

/** The execution of a run a workflow node starts, caused by its parent's. */
async function childExecution(storage: InMemoryStorage, runId: string): Promise<string> {
  return createTestWorkflowExecution(storage.executions, {
    projectId,
    workflowId: "classify-thread",
    runId,
  })
}

async function parkTestWorkflowRun(
  storage: InMemoryStorage,
  id: string,
  wakeAt?: Date,
  concurrencyKey?: string,
  queuedAt?: Date
): Promise<void> {
  const runs = storage.workflowRuns
  const executionId = await createTestWorkflowExecution(storage.executions, {
    projectId,
    workflowId: "resolve-invoice",
    runId: id,
  })
  await runs.queue({
    id,
    projectId,
    executionId,
    workflowId: "resolve-invoice",
    input: {},
    ...(queuedAt === undefined ? {} : { queuedAt }),
    ...(concurrencyKey === undefined ? {} : { concurrencyKey }),
  })
  const { execution } = await at(queuedAt ?? now, () =>
    claimTestWorkflowRun(runs, { projectId, id })
  )
  await runs.nodes.start({
    id: `${id}:node:0`,
    projectId,
    workflowRunId: id,
    workflowId: "resolve-invoice",
    nodeIndex: 0,
    nodeType: "agent",
    nodeId: "resolve-invoice",
    nodeKey: "resolveInvoice",
    input: {},
    executionToken: execution.token,
  })
  await runs.park({
    projectId,
    id,
    nodeRunId: `${id}:node:0`,
    reason: "agent",
    executionToken: execution.token,
  })
  if (wakeAt) await runs.wake({ projectId, id, nodeRunId: `${id}:node:0`, wakeAt })
}
