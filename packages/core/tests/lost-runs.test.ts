import { describe, expect, test } from "bun:test"
import { InMemoryQueues, InMemoryStorage } from "../src"
import type { EventsAppendInput } from "../src/events/service"
import { ORPHANED_RUN_AFTER_MS } from "../src/storage/run-claim"
import { claimTestRun, createTestWorkflowExecution, queueTestPipelineRun } from "../src/testing"
import { queueTestSyncRun } from "../src/testing/sync-execution"
import { countLostRuns, republishLostRuns } from "../src/workers/lost-runs"

const projectId = "lost-runs"
const JOB_ON_ITS_WAY_MS = 30_000
const longAgo = new Date("2026-11-01T00:00:00.000Z")
const now = new Date("2026-11-01T01:00:00.000Z")

/** The job the pass brings a run queued at `queuedAt`: one of its own, never the run's id. */
const queuedJob = (runId: string, queuedAt = longAgo) => `${runId}:queued:${queuedAt.getTime()}`

function createFixture() {
  const storage = new InMemoryStorage()
  const queues = new InMemoryQueues()
  const emitted: EventsAppendInput["events"][number][] = []
  const events = {
    async emit(input: EventsAppendInput) {
      emitted.push(...input.events)
    },
  }

  return {
    storage,
    queues,
    emitted,
    pass: (limit?: number) => republishLostRuns({ projectId, storage, queues, events, now, limit }),
    count: () => countLostRuns({ projectId, storage, queues, events, now }),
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
    claimWorkflowJobs: () => queues.workflows.claim({ projectId, workerId: "test", limit: 10 }),
    parkWorkflow: (id: string, wakeAt: Date) => parkTestWorkflowRun(storage, id, wakeAt),
  }
}

describe("republishLostRuns", () => {
  // Treat every lost run of a lane with no jobs as beyond recovery to watch the waiting runs end.
  test("publishes a job for a queued workflow run past the grace, and none for a sync or pipeline run", async () => {
    const fixture = createFixture()
    await fixture.queueWorkflow("workflow-lost")
    await fixture.queueWorkflow("workflow-just-queued", new Date(now.getTime() - 1_000))
    await fixture.queueSync("sync-waiting")
    await fixture.queuePipeline("pipeline-waiting")

    await expect(fixture.pass()).resolves.toEqual({ republished: 1, settled: 0 })

    const [workflowJob] = await fixture.claimWorkflowJobs()
    expect(workflowJob?.job).toMatchObject({
      id: queuedJob("workflow-lost"),
      type: "workflow.run.requested",
      payload: { runId: "workflow-lost" },
    })
    await expect(
      fixture.storage.syncRuns.getById({ projectId, id: "sync-waiting" })
    ).resolves.toMatchObject({ status: "queued" })
    await expect(
      fixture.storage.pipelineRuns.getById({ projectId, id: "pipeline-waiting" })
    ).resolves.toMatchObject({ status: "queued" })
  })

  // A run queued again after its publication failed keeps its id, whose job may be settled. Bring
  // it back under the run's own id again (`recoveryJob`) to watch this fail: the queue ignores the
  // job, and the run waits until it is a week old.
  test("brings a job to a queued run whose own job is settled", async () => {
    const fixture = createFixture()
    await fixture.queueWorkflow("workflow-requeued")
    await fixture.queues.workflows.enqueue({
      projectId,
      jobs: [
        {
          id: "workflow-requeued",
          type: "workflow.run.requested",
          payload: { runId: "workflow-requeued" },
        },
      ],
    })
    for (const { job, leaseId } of await fixture.claimWorkflowJobs()) {
      await fixture.queues.workflows.complete({ projectId, jobId: job.id, leaseId })
    }

    await expect(fixture.pass()).resolves.toEqual({ republished: 1, settled: 0 })

    const jobs = await fixture.claimWorkflowJobs()
    expect(jobs.map(({ job }) => job.id)).toEqual([queuedJob("workflow-requeued")])
  })

  // A job still in the queue must absorb this one: republishing is what makes it safe to repeat.
  test("publishes one job however many passes see the run", async () => {
    const fixture = createFixture()
    await fixture.queueWorkflow("workflow-lost")

    await fixture.pass()
    await fixture.pass()

    await expect(fixture.claimWorkflowJobs()).resolves.toHaveLength(1)
  })

  // Reuse the run's own job id here to watch this fail: the provider keeps the settled id.
  test("brings a new job to a running run whose lease lapsed, and none to a live one", async () => {
    const fixture = createFixture()
    await fixture.queueWorkflow("workflow-lapsed")
    await fixture.queueWorkflow("workflow-live")

    const lease = (at: Date) => ({ token: `token:${at.getTime()}`, queueLeaseExpiresAt: at })
    await fixture.storage.workflowRuns.startOrReclaim({
      projectId,
      id: "workflow-lapsed",
      execution: lease(new Date(now.getTime() - JOB_ON_ITS_WAY_MS)),
      claimedAt: longAgo,
    })
    await fixture.storage.workflowRuns.startOrReclaim({
      projectId,
      id: "workflow-live",
      execution: lease(new Date(now.getTime() + 60_000)),
      claimedAt: longAgo,
    })

    await expect(fixture.pass()).resolves.toEqual({ republished: 1, settled: 0 })

    const [job] = await fixture.claimWorkflowJobs()
    expect(job?.job).toMatchObject({
      id: "workflow-lapsed:recover:1",
      payload: { runId: "workflow-lapsed" },
    })
  })

  // Pass the lease's end as `lapsedBy` to watch every clean shutdown publish a job beside its own.
  test("leaves a run just handed back to the job that came back with it", async () => {
    const fixture = createFixture()
    await fixture.queueWorkflow("workflow-handed-back")

    const claim = await claimTestRun(fixture.storage.workflowRuns, {
      projectId,
      id: "workflow-handed-back",
    })
    await fixture.storage.workflowRuns.releaseExecution({
      projectId,
      id: "workflow-handed-back",
      executionToken: claim.execution.token,
      spentAttempt: false,
      releasedAt: new Date(now.getTime() - 1),
    })

    await expect(fixture.pass()).resolves.toEqual({ republished: 0, settled: 0 })
  })

  // List running runs oldest first and filter here to watch the live ones use up the limit.
  test("finds a lapsed run behind more live runs than it looks at", async () => {
    const fixture = createFixture()

    await fixture.queueWorkflow("workflow-live")
    await fixture.storage.workflowRuns.startOrReclaim({
      projectId,
      id: "workflow-live",
      execution: { token: "live", queueLeaseExpiresAt: new Date(now.getTime() + 60_000) },
      claimedAt: new Date(longAgo.getTime() - 1_000),
    })
    await fixture.queueWorkflow("workflow-lapsed")
    await fixture.storage.workflowRuns.startOrReclaim({
      projectId,
      id: "workflow-lapsed",
      execution: { token: "lapsed", queueLeaseExpiresAt: longAgo },
      claimedAt: longAgo,
    })

    await expect(fixture.pass(1)).resolves.toEqual({ republished: 1, settled: 0 })

    const [job] = await fixture.claimWorkflowJobs()
    expect(job?.job.id).toBe("workflow-lapsed:recover:1")
  })

  test("reads no run, and publishes nothing, when nothing is lost", async () => {
    const fixture = createFixture()
    await fixture.queueWorkflow("workflow-just-queued", new Date(now.getTime() - 1_000))

    await expect(fixture.pass()).resolves.toEqual({ republished: 0, settled: 0 })
    await expect(fixture.claimWorkflowJobs()).resolves.toEqual([])
  })

  test("looks at no more than its limit per lane, oldest first", async () => {
    const fixture = createFixture()
    await fixture.queueWorkflow("workflow-newer", new Date(longAgo.getTime() + 1_000))
    await fixture.queueWorkflow("workflow-oldest")

    await expect(fixture.pass(1)).resolves.toEqual({ republished: 1, settled: 0 })

    const [job] = await fixture.claimWorkflowJobs()
    expect(job?.job.id).toBe(queuedJob("workflow-oldest"))
  })

  test("a lane that fails does not hold the other, and still reaches the caller", async () => {
    const fixture = createFixture()
    await fixture.queueWorkflow("workflow-lost")
    fixture.storage.syncRuns.listLost = () => Promise.reject(new Error("sync runs unavailable"))

    await expect(fixture.pass()).rejects.toThrow("sync runs unavailable")

    await expect(fixture.claimWorkflowJobs()).resolves.toHaveLength(1)
  })

  // Lets a run be lost for good: its job never came back, and nothing else would notice.
  test("brings a job to a run that was handed back", async () => {
    const fixture = createFixture()
    await fixture.queueWorkflow("workflow-handed-back")

    const claim = await claimTestRun(fixture.storage.workflowRuns, {
      projectId,
      id: "workflow-handed-back",
    })
    await fixture.storage.workflowRuns.releaseExecution({
      projectId,
      id: "workflow-handed-back",
      executionToken: claim.execution.token,
      spentAttempt: true,
      releasedAt: longAgo,
    })

    await expect(fixture.pass()).resolves.toEqual({ republished: 1, settled: 0 })
  })

  // What an older version leaves: `running`, with neither lease nor hand-back.
  async function leaveRunningWithoutLease(
    fixture: ReturnType<typeof createFixture>,
    startedAt: Date
  ) {
    await fixture.queueSync("sync-old")
    await fixture.queuePipeline("pipeline-old")
    await fixture.storage.syncRuns.startOrReclaim({
      projectId,
      id: "sync-old",
      execution: { token: "old", queueLeaseExpiresAt: new Date(0) },
      claimedAt: startedAt,
    })
    await fixture.storage.pipelineRuns.startOrReclaim({
      projectId,
      id: "pipeline-old",
      execution: { token: "old", queueLeaseExpiresAt: new Date(0) },
      claimedAt: startedAt,
    })
    await fixture.storage.pipelineRuns.startStep({
      projectId,
      id: "pipeline-old:step:1:clean",
      executionToken: "old",
      pipelineRunId: "pipeline-old",
      pipelineId: "customers",
      stepId: "clean",
      datasetId: "customers",
      mode: "append",
      inputs: [],
    })

    const syncs = fixture.storage.syncRuns as unknown as ForgetsExecution
    const pipelines = fixture.storage.pipelineRuns as unknown as ForgetsExecution
    syncs.rows.set(`${projectId}:sync-old`, {
      ...syncs.rows.get(`${projectId}:sync-old`),
      execution: undefined,
    })
    pipelines.runs.set(`${projectId}:pipeline-old`, {
      ...pipelines.runs.get(`${projectId}:pipeline-old`),
      execution: undefined,
    })
  }

  // Treat every run with no lease as lost to watch a rolling deploy cancel a live run.
  test("leaves a run of an older version alone while its worker may still be alive", async () => {
    const fixture = createFixture()
    await leaveRunningWithoutLease(fixture, new Date(now.getTime() - ORPHANED_RUN_AFTER_MS + 1))

    await expect(fixture.pass()).resolves.toEqual({ republished: 0, settled: 0 })

    await expect(
      fixture.storage.syncRuns.startOrReclaim({
        projectId,
        id: "sync-old",
        execution: { token: "new", queueLeaseExpiresAt: new Date(now.getTime() + 60_000) },
        claimedAt: now,
      })
    ).resolves.toMatchObject({ outcome: "held" })

    await expect(
      fixture.storage.syncRuns.finish({
        projectId,
        id: "sync-old",
        status: "succeeded",
        rowsRead: 0,
      })
    ).resolves.toMatchObject({ status: "succeeded" })
  })

  // Let the failure leave `recoverLane` at once to watch one bad row hold the lane back for good.
  test("a run that cannot be ended does not hold back the lane", async () => {
    const fixture = createFixture()
    await leaveRunningWithoutLease(fixture, new Date(now.getTime() - ORPHANED_RUN_AFTER_MS))
    // Listed after the running one: a running run comes first.
    await fixture.queuePipeline("pipeline-stale", new Date(now.getTime() - 7 * 24 * 60 * 60_000))

    const finish = fixture.storage.pipelineRuns.finish.bind(fixture.storage.pipelineRuns)
    fixture.storage.pipelineRuns.finish = (input) =>
      input.id === "pipeline-old" ? Promise.reject(new Error("row refused")) : finish(input)

    await expect(fixture.pass()).rejects.toThrow("Could not end every run beyond recovery")

    await expect(
      fixture.storage.pipelineRuns.getById({ projectId, id: "pipeline-stale" })
    ).resolves.toMatchObject({ status: "cancelled" })
  })

  // Drop the settling from `recoverLane` to watch the trigger pass wait on this run for good.
  // Reproduce: drop `isStaleRun` from `isBeyondRecovery`; the run gets a job and starts, a week late.
  test("ends a run lost for a week instead of bringing it back", async () => {
    const fixture = createFixture()
    const longer = new Date(now.getTime() - 7 * 24 * 60 * 60_000)
    await fixture.queueSync("sync-stale", longer)
    await fixture.queuePipeline("pipeline-stale", longer)
    await fixture.queueWorkflow("workflow-stale", longer)
    const outage = new Date(longer.getTime() + 60_000)
    await fixture.queueWorkflow("workflow-outage", outage)

    await expect(fixture.pass()).resolves.toEqual({ republished: 1, settled: 3 })

    await expect(
      fixture.storage.syncRuns.getById({ projectId, id: "sync-stale" })
    ).resolves.toMatchObject({ status: "cancelled", error: { code: "runtime.cancelled" } })
    expect((await fixture.claimWorkflowJobs()).map(({ job }) => job.id)).toEqual([
      queuedJob("workflow-outage", outage),
    ])
  })

  // Reproduce: return `run` unchanged for a keyed queued run in `selectLostWorkflowRuns` (and the
  // stores' `listLost`). The run held behind the parked one is then a week-old lost run, and ends.
  test("leaves a run held behind a run parked for a week, and counts from when its key had room", async () => {
    const fixture = createFixture()
    const weekAgo = new Date(now.getTime() - 8 * 24 * 60 * 60_000)
    await parkTestWorkflowRun(fixture.storage, "parked-a-week", undefined, "thread-1", weekAgo)
    await queueKeyedWorkflowRun(fixture.storage, "held", "thread-1", weekAgo)

    await expect(fixture.pass()).resolves.toEqual({ republished: 0, settled: 0 })
    await expect(fixture.count()).resolves.toContainEqual({
      primitive: "workflow",
      goOn: 0,
      end: 0,
    })

    // The parked run is cancelled a minute ago: the held run has had room since, and is brought back.
    await fixture.storage.workflowRuns.cancel({
      projectId,
      id: "parked-a-week",
      cancelledAt: new Date(now.getTime() - 60_000),
    })
    await expect(fixture.pass()).resolves.toEqual({ republished: 1, settled: 0 })
    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "held" })
    ).resolves.toMatchObject({ status: "queued" })
    expect((await fixture.claimWorkflowJobs()).map(({ job }) => job.id)).toEqual([
      queuedJob("held", weekAgo),
    ])
  })

  // Reproduce: drop `wakeNextWorkflowRun` from the workflow lane's `cancel`. The run behind the one
  // it ends then gets no job, and waits for its own next look.
  test("ends a key's next run that has had room for a week, and wakes the one behind it", async () => {
    const fixture = createFixture()
    const weekAgo = new Date(now.getTime() - 8 * 24 * 60 * 60_000)
    await queueKeyedWorkflowRun(fixture.storage, "lost-for-a-week", "thread-1", weekAgo)
    await queueKeyedWorkflowRun(fixture.storage, "behind", "thread-1", now)

    await expect(fixture.pass()).resolves.toEqual({ republished: 0, settled: 1 })
    await expect(
      fixture.storage.workflowRuns.getById({ projectId, id: "lost-for-a-week" })
    ).resolves.toMatchObject({ status: "cancelled" })
    expect((await fixture.claimWorkflowJobs()).map(({ job }) => job.id)).toEqual(["behind"])
  })

  // Reproduce: drop `settleOrphans` from the workflow lane. The child its parent's cancel left
  // running keeps its key, and the run behind it waits for the week-old rule.
  test("ends the children of a parent that ended when the cascade that ends them was lost", async () => {
    const fixture = createFixture()
    const runs = fixture.storage.workflowRuns
    const limits = new Map([["classify-thread", 1]])

    // A parent runs a child that holds thread-1; the parent is cancelled, and its cascade job lost.
    await queueKeyedWorkflowRun(fixture.storage, "pass", "nightly", longAgo)
    const parent = await claimTestRun(runs, { projectId, id: "pass" })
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
    await claimTestRun(runs, { projectId, id: "pass:workflow:0" })
    await runs.cancel({ projectId, id: "pass", nodeRunIds: ["pass:node:0"] })

    await queueKeyedWorkflowRun(fixture.storage, "next", "thread-1", now, "classify-thread")
    const held = await runs.startOrReclaim({
      projectId,
      id: "next",
      execution: { token: "next", queueLeaseExpiresAt: new Date(Date.now() + 60_000) },
      concurrencyLimits: limits,
    })
    expect(held.outcome).not.toBe("started")

    await fixture.pass()

    await expect(runs.getById({ projectId, id: "pass:workflow:0" })).resolves.toMatchObject({
      status: "cancelled",
    })
    await expect(
      runs.startOrReclaim({
        projectId,
        id: "next",
        execution: { token: "next", queueLeaseExpiresAt: new Date(Date.now() + 60_000) },
        concurrencyLimits: limits,
      })
    ).resolves.toMatchObject({ outcome: "started" })
  })

  // Before the fix the pass replaced the job: reproduce by passing `replace: true` from the
  // workflow lane's `wake`, and the job waiting out its backoff is due at once, its tries reset.
  test("asks again for a due run's resume, and leaves a job still waiting its turn", async () => {
    const fixture = createFixture()
    const later = new Date(Date.now() + 60 * 60_000).toISOString()
    await fixture.parkWorkflow("wf-backing-off", new Date(now.getTime() - 60_000))
    await fixture.parkWorkflow("wf-lost-job", new Date(now.getTime() - 60_000))

    // One resume is waiting out a backoff after a failed try; the other's job was lost.
    await fixture.queues.workflows.enqueue({
      projectId,
      jobs: [
        {
          id: "wf-backing-off:resume",
          type: "workflow.run.resume.requested",
          payload: { runId: "wf-backing-off", nodeRunId: "wf-backing-off:node:0" },
          availableAt: later,
        },
      ],
    })

    await expect(fixture.pass()).resolves.toEqual({ republished: 2, settled: 0 })

    const claimed = await fixture.claimWorkflowJobs()
    expect(claimed.map(({ job }) => job.id)).toEqual(["wf-lost-job:resume"])
  })

  // Before the fix a run due weeks ago resumed on upgrade day: reproduce by making the workflow
  // lane's `dueSince` return `now`, and the run below gets a resume job instead.
  test("ends a waiting run due for a week instead of resuming it", async () => {
    const fixture = createFixture()
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60_000)
    await fixture.parkWorkflow("wf-stale", weekAgo)

    await expect(fixture.pass()).resolves.toEqual({ republished: 0, settled: 1 })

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
    expect(await fixture.claimWorkflowJobs()).toEqual([])
  })

  test("counts what the next pass would do, and moves nothing", async () => {
    const fixture = createFixture()
    const longer = new Date(now.getTime() - 7 * 24 * 60 * 60_000)
    await fixture.queueSync("sync-stale", longer)
    await fixture.queueSync("sync-lost")
    await fixture.queuePipeline("pipeline-lost")
    await fixture.queueWorkflow("workflow-lost")

    // A sync or pipeline run that is not beyond recovery is only ready: the next claim takes it.
    await expect(fixture.count()).resolves.toEqual([
      { primitive: "sync", goOn: 0, end: 1 },
      { primitive: "pipeline", goOn: 0, end: 0 },
      { primitive: "workflow", goOn: 1, end: 0 },
    ])

    expect(await fixture.claimWorkflowJobs()).toEqual([])
    await expect(
      fixture.storage.syncRuns.getById({ projectId, id: "sync-stale" })
    ).resolves.toMatchObject({ status: "queued" })
  })

  test("ends a run of an older version once its worker cannot still be alive", async () => {
    const fixture = createFixture()
    await leaveRunningWithoutLease(fixture, new Date(now.getTime() - ORPHANED_RUN_AFTER_MS))

    await expect(fixture.pass()).resolves.toEqual({ republished: 0, settled: 2 })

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

/** The in-memory stores' rows, reached to leave what only an older version could write. */
interface ForgetsExecution {
  readonly rows: Map<string, object>
  readonly runs: Map<string, object>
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
  const { execution } = await claimTestRun(runs, { projectId, id })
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
