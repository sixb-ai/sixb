import { describe, expect, test } from "bun:test"
import { startTestRun } from "@sixb/core/testing"
import {
  col,
  defineConnector,
  defineDataset,
  definePipeline,
  definePipelineStep,
  defineSync,
  InMemoryQueues,
  InMemoryStorage,
} from "../src"
import { createPrimitiveExecutionRecord } from "../src/execution/durable"
import { dispatchPipelineRun, PipelineRunDispatcher } from "../src/pipelines/run-dispatch"
import { createDefinitionCatalog } from "../src/runtime/definitions"
import { registerSyncConnections } from "../src/syncs/connections"
import { dispatchSyncRun, SyncRunDispatcher } from "../src/syncs/run-dispatch"

const source = defineConnector("source", {
  type: "test",
  connect: () => ({}),
})
const rawOrders = defineDataset("raw.orders", { schema: [col("id", "string")] })
const cleanOrders = defineDataset("clean.orders", { schema: [col("id", "string")] })
const sync = defineSync("sync-orders")
  .from(source)
  .read(() => [])
  .intoDataset(rawOrders)
const step = definePipelineStep("clean-orders")
  .inputs({ orders: rawOrders })
  .output(cleanOrders)
  .run(() => {})
const pipeline = definePipeline("pipeline-orders").then(step)

describe("Sync and Pipeline durable dispatch", () => {
  // Revert queued-run republication / keep-queued handling to lose or terminalize the accepted job.
  test.each([
    false,
    true,
  ])("automatic Sync/Pipeline delivery recovers uncertain enqueue (%s)", async (accepted) => {
    const storage = new InMemoryStorage()
    const queues = new InMemoryQueues()
    const dependencies = {
      branch: null,
      id: "test",
      storage,
      queues,
      definitions: {
        syncs: createDefinitionCatalog(new Map([[sync.id, sync]])),
        pipelines: createDefinitionCatalog(new Map([[pipeline.id, pipeline]])),
      },
    }
    const source = { type: "event" as const, eventId: "event" }
    const inputs = { source, correlationId: "correlation" }
    const syncDispatcher = new SyncRunDispatcher(dependencies)
    const pipelineDispatcher = new PipelineRunDispatcher(dependencies)
    function failFirst<TInput, TResult>(enqueue: (input: TInput) => Promise<TResult>) {
      let first = true
      return async (input: TInput): Promise<TResult> => {
        if (first) {
          first = false
          if (accepted) await enqueue(input)
          throw new Error("queue unavailable")
        }
        return enqueue(input)
      }
    }
    queues.syncRuns.enqueue = failFirst(queues.syncRuns.enqueue.bind(queues.syncRuns))
    queues.pipelines.enqueue = failFirst(queues.pipelines.enqueue.bind(queues.pipelines))
    const cases = [
      {
        queue: queues.syncRuns,
        dispatch: () => syncDispatcher.dispatch({ ...inputs, syncId: sync.id, runId: "sync" }),
        read: () => storage.syncRuns.getById({ projectId: "test", id: "sync" }),
      },
      {
        queue: queues.pipelines,
        dispatch: () =>
          pipelineDispatcher.dispatch({ ...inputs, pipelineId: pipeline.id, runId: "pipeline" }),
        read: () => storage.pipelineRuns.getById({ projectId: "test", id: "pipeline" }),
      },
    ]
    for (const entry of cases) {
      await expect(entry.dispatch()).rejects.toThrow("queue unavailable")
      const before = await entry.read()
      expect(before?.status).toBe("queued")
      await entry.dispatch()
      await entry.dispatch()
      expect((await entry.read())?.executionId).toBe(before?.executionId)
      expect(
        await entry.queue.claim({ projectId: "test", workerId: "test", limit: 10 })
      ).toHaveLength(1)
    }
  })
  test("requeues a Sync enqueue failure with the same run and execution identities", async () => {
    const storage = new InMemoryStorage()
    const queues = new InMemoryQueues()
    const enqueue = queues.syncRuns.enqueue.bind(queues.syncRuns)
    let failPublication = true
    queues.syncRuns.enqueue = async (input) => {
      if (failPublication) {
        failPublication = false
        throw new Error("queue unavailable")
      }
      return enqueue(input)
    }
    const dispatch = () =>
      dispatchSyncRun({
        errorReporterHost: {},
        projectId: "project-1",
        sync,
        storage,
        queue: queues.syncRuns,
        runId: "sync-run-1",
        createExecution: async (executionId, runId) =>
          createPrimitiveExecutionRecord({
            id: executionId,
            primitive: { kind: "sync", id: sync.id, runId },
            origin: {
              type: "automatic",
              projectId: "project-1",
              source: { type: "event", eventId: "event-1" },
              correlationId: "correlation-1",
            },
          }),
      })

    await expect(dispatch()).rejects.toThrow("queue unavailable")
    const failed = await storage.syncRuns.getById({
      projectId: "project-1",
      id: "sync-run-1",
    })
    expect(failed).toMatchObject({
      status: "failed",
      error: {
        code: "queue.enqueue_failed",
        retryable: true,
        details: { syncId: sync.id, runId: "sync-run-1", phase: "enqueue" },
      },
    })

    const retried = await dispatch()
    const queued = await storage.syncRuns.getById({
      projectId: "project-1",
      id: "sync-run-1",
    })
    expect(retried).toMatchObject({ runId: "sync-run-1", created: false })
    expect(queued).toMatchObject({
      executionId: failed!.executionId,
      status: "queued",
      startedAt: undefined,
      finishedAt: undefined,
      error: undefined,
    })
    const [job] = await queues.syncRuns.claim({ projectId: "project-1", workerId: "worker-1" })
    expect(job?.job).toMatchObject({
      id: `sync-run-1:queued:${queued!.queuedAt.getTime()}`,
      payload: { runId: "sync-run-1" },
    })
  })

  test("requeues a Pipeline enqueue failure with the same run and execution identities", async () => {
    const storage = new InMemoryStorage()
    const queues = new InMemoryQueues()
    const enqueue = queues.pipelines.enqueue.bind(queues.pipelines)
    let failPublication = true
    queues.pipelines.enqueue = async (input) => {
      if (failPublication) {
        failPublication = false
        throw new Error("queue unavailable")
      }
      return enqueue(input)
    }
    const dispatch = () =>
      dispatchPipelineRun({
        errorReporterHost: {},
        projectId: "project-1",
        pipeline,
        storage,
        queue: queues.pipelines,
        runId: "pipeline-run-1",
        createExecution: async (executionId, runId) =>
          createPrimitiveExecutionRecord({
            id: executionId,
            primitive: { kind: "pipeline", id: pipeline.id, runId },
            origin: {
              type: "automatic",
              projectId: "project-1",
              source: { type: "schedule", eventId: "event-1" },
              correlationId: "correlation-1",
            },
          }),
      })

    await expect(dispatch()).rejects.toThrow("queue unavailable")
    const failed = await storage.pipelineRuns.getById({
      projectId: "project-1",
      id: "pipeline-run-1",
    })
    expect(failed).toMatchObject({
      status: "failed",
      error: {
        code: "queue.enqueue_failed",
        retryable: true,
        details: { pipelineId: pipeline.id, runId: "pipeline-run-1", phase: "enqueue" },
      },
    })

    const retried = await dispatch()
    const queued = await storage.pipelineRuns.getById({
      projectId: "project-1",
      id: "pipeline-run-1",
    })
    expect(retried).toMatchObject({ runId: "pipeline-run-1", created: false })
    expect(queued).toMatchObject({
      executionId: failed!.executionId,
      status: "queued",
      startedAt: undefined,
      finishedAt: undefined,
      error: undefined,
    })
    const [job] = await queues.pipelines.claim({ projectId: "project-1", workerId: "worker-1" })
    expect(job?.job).toMatchObject({
      id: `pipeline-run-1:queued:${queued!.queuedAt.getTime()}`,
      payload: { runId: "pipeline-run-1" },
    })
  })

  test("rejects a Sync retry with different automatic provenance before republication", async () => {
    const storage = new InMemoryStorage()
    const queues = new InMemoryQueues()
    const enqueue = queues.syncRuns.enqueue.bind(queues.syncRuns)
    queues.syncRuns.enqueue = () => Promise.reject(new Error("queue unavailable"))
    const dispatcher = new SyncRunDispatcher({
      branch: null,
      id: "project-1",
      definitions: { syncs: createDefinitionCatalog(new Map([[sync.id, sync]])) },
      storage,
      queues,
    })

    await expect(
      dispatcher.dispatch({
        syncId: sync.id,
        runId: "sync-run-provenance",
        source: { type: "event", eventId: "event-1" },
        correlationId: "correlation-1",
      })
    ).rejects.toThrow("queue unavailable")

    queues.syncRuns.enqueue = enqueue
    await expect(
      dispatcher.dispatch({
        syncId: sync.id,
        runId: "sync-run-provenance",
        source: { type: "event", eventId: "event-2" },
        correlationId: "correlation-2",
      })
    ).rejects.toThrow("different automatic provenance")

    expect(
      await storage.syncRuns.getById({ projectId: "project-1", id: "sync-run-provenance" })
    ).toMatchObject({ status: "queued" })
    expect(await queues.syncRuns.claim({ projectId: "project-1", workerId: "worker-1" })).toEqual(
      []
    )
  })

  test("rejects a Pipeline retry with different automatic provenance before republication", async () => {
    const storage = new InMemoryStorage()
    const queues = new InMemoryQueues()
    const enqueue = queues.pipelines.enqueue.bind(queues.pipelines)
    queues.pipelines.enqueue = () => Promise.reject(new Error("queue unavailable"))
    const dispatcher = new PipelineRunDispatcher({
      id: "project-1",
      definitions: {
        pipelines: createDefinitionCatalog(new Map([[pipeline.id, pipeline]])),
      },
      storage,
      queues,
    })

    await expect(
      dispatcher.dispatch({
        pipelineId: pipeline.id,
        runId: "pipeline-run-provenance",
        source: { type: "schedule", eventId: "event-1" },
        correlationId: "correlation-1",
      })
    ).rejects.toThrow("queue unavailable")

    queues.pipelines.enqueue = enqueue
    await expect(
      dispatcher.dispatch({
        pipelineId: pipeline.id,
        runId: "pipeline-run-provenance",
        source: { type: "schedule", eventId: "event-2" },
        correlationId: "correlation-2",
      })
    ).rejects.toThrow("different automatic provenance")

    expect(
      await storage.pipelineRuns.getById({
        projectId: "project-1",
        id: "pipeline-run-provenance",
      })
    ).toMatchObject({ status: "queued" })
    expect(await queues.pipelines.claim({ projectId: "project-1", workerId: "worker-1" })).toEqual(
      []
    )
  })
})

type AutomaticSourceType = "event" | "schedule"

interface DispatchResult {
  readonly runId: string
  readonly created: boolean
}

interface ClaimedRunJob {
  readonly id: string
  readonly runId: string
  complete(): Promise<void>
}

interface AutomaticTarget {
  readonly queue: InMemoryQueues["pipelines"] | InMemoryQueues["syncRuns"]
  /** One automatic trigger, with the per-event run id the orchestrator derives. */
  dispatch(eventId: string, sourceType?: AutomaticSourceType): Promise<DispatchResult>
  /** The shared dispatch path a manual request takes. */
  request(runId: string, options?: { readonly commitMessage?: string }): Promise<DispatchResult>
  runIds(status: "queued" | "running" | "cancelled"): Promise<readonly string[]>
  start(runId: string): Promise<void>
  /** End a running run. */
  finish(runId: string): Promise<void>
  claimJobs(): Promise<readonly ClaimedRunJob[]>
}

function automaticRunId(kind: "pipeline" | "sync", eventId: string): string {
  return `${kind}:schedule:on-change:event:${eventId}`
}

function jobsOf(jobs: readonly ClaimedRunJob[]) {
  return jobs.map(({ id, runId }) => ({ id, runId }))
}

function createAutomaticTarget(kind: "pipeline" | "sync"): AutomaticTarget {
  const projectId = "test"
  const storage = new InMemoryStorage()
  const queues = new InMemoryQueues()
  const dependencies = {
    branch: null,
    id: projectId,
    storage,
    queues,
    definitions: {
      syncs: createDefinitionCatalog(new Map([[sync.id, sync]])),
      pipelines: createDefinitionCatalog(new Map([[pipeline.id, pipeline]])),
    },
  }
  const requestExecution =
    (primitive: { readonly kind: "pipeline" | "sync"; readonly id: string }) =>
    async (executionId: string, runId: string) =>
      createPrimitiveExecutionRecord({
        id: executionId,
        primitive: { ...primitive, runId },
        origin: {
          type: "automatic",
          projectId,
          source: { type: "event", eventId: `request:${runId}` },
          correlationId: `request:${runId}`,
        },
      })

  if (kind === "pipeline") {
    const dispatcher = new PipelineRunDispatcher(dependencies)

    return {
      queue: queues.pipelines,
      dispatch: (eventId, sourceType = "event") =>
        dispatcher.dispatch({
          pipelineId: pipeline.id,
          runId: automaticRunId(kind, eventId),
          source: { type: sourceType, eventId },
          correlationId: eventId,
        }),
      request: (runId) =>
        dispatchPipelineRun({
          errorReporterHost: {},
          projectId,
          pipeline,
          storage,
          queue: queues.pipelines,
          runId,
          createExecution: requestExecution({ kind, id: pipeline.id }),
        }),
      runIds: async (status) => {
        const { runs } = await storage.pipelineRuns.list({ projectId, statuses: [status] })
        return runs.map((run) => run.id)
      },
      start: async (runId) => {
        await startTestRun(storage.pipelineRuns, { projectId, id: runId })
      },
      finish: async (runId) => {
        await storage.pipelineRuns.finish({ projectId, id: runId, status: "cancelled" })
      },
      claimJobs: async () => {
        const claimed = await queues.pipelines.claim({ projectId, workerId: "test", limit: 50 })
        return claimed.map(({ job, leaseId }) => ({
          id: job.id,
          runId: job.payload.runId,
          complete: () => queues.pipelines.complete({ projectId, jobId: job.id, leaseId }),
        }))
      },
    }
  }

  const dispatcher = new SyncRunDispatcher(dependencies)

  return {
    queue: queues.syncRuns,
    dispatch: async (eventId, sourceType = "event") => {
      const [result] = await dispatcher.dispatch({
        syncId: sync.id,
        runId: automaticRunId(kind, eventId),
        source: { type: sourceType, eventId },
        correlationId: eventId,
      })
      if (!result) throw new Error("[Test] A static Sync queues one run.")
      return result
    },
    request: (runId, options = {}) =>
      dispatchSyncRun({
        errorReporterHost: {},
        projectId,
        sync,
        storage,
        queue: queues.syncRuns,
        runId,
        commitMessage: options.commitMessage,
        createExecution: requestExecution({ kind, id: sync.id }),
      }),
    runIds: async (status) => {
      const { runs } = await storage.syncRuns.list({ projectId, statuses: [status] })
      return runs.map((run) => run.id)
    },
    start: async (runId) => {
      await startTestRun(storage.syncRuns, { projectId, id: runId })
    },
    finish: async (runId) => {
      await storage.syncRuns.finish({ projectId, id: runId, status: "cancelled" })
    },
    claimJobs: async () => {
      const claimed = await queues.syncRuns.claim({ projectId, workerId: "test", limit: 50 })
      return claimed.map(({ job, leaseId }) => ({
        id: job.id,
        runId: job.payload.runId,
        complete: () => queues.syncRuns.complete({ projectId, jobId: job.id, leaseId }),
      }))
    },
  }
}

// Drop `joinQueuedRun: true` from a dispatcher to watch these fail: every trigger queues its run.
describe.each(["pipeline", "sync"] as const)("automatic %s dispatch", (kind) => {
  const firstRunId = automaticRunId(kind, "event-1")
  const secondRunId = automaticRunId(kind, "event-2")
  const joinJobId = `${firstRunId}:join`

  test.each([
    "event",
    "schedule",
  ] as const)("joins the run that has not started for a burst of %s triggers", async (sourceType) => {
    const target = createAutomaticTarget(kind)

    const results: DispatchResult[] = []
    for (const eventId of ["event-1", "event-2", "event-3"]) {
      results.push(await target.dispatch(eventId, sourceType))
    }

    // Joining does not compare provenance: the run keeps the first trigger's execution.
    expect(results).toMatchObject([
      { runId: firstRunId, created: true },
      { runId: firstRunId, created: false },
      { runId: firstRunId, created: false },
    ])
    expect(await target.runIds("queued")).toEqual([firstRunId])

    // However many triggers join, the run gets one more job: a busy trigger costs nothing per event.
    expect(jobsOf(await target.claimJobs())).toEqual([
      { id: firstRunId, runId: firstRunId },
      { id: joinJobId, runId: firstRunId },
    ])
  })

  test("queues one more run for triggers that arrive while a run is running", async () => {
    const target = createAutomaticTarget(kind)

    await target.dispatch("event-1")
    await target.start(firstRunId)

    expect(await target.dispatch("event-2")).toMatchObject({ runId: secondRunId, created: true })
    expect(await target.dispatch("event-3")).toMatchObject({ runId: secondRunId, created: false })
    expect(await target.runIds("running")).toEqual([firstRunId])
    expect(await target.runIds("queued")).toEqual([secondRunId])
  })

  // Unchanged by joining: the lookup of the trigger's own run comes first.
  test("returns its own run to a redelivered trigger while another run waits", async () => {
    const target = createAutomaticTarget(kind)

    await target.dispatch("event-1")
    await target.start(firstRunId)
    await target.dispatch("event-2")

    expect(await target.dispatch("event-1")).toMatchObject({ runId: firstRunId, created: false })
    expect(await target.runIds("running")).toEqual([firstRunId])
    expect(await target.runIds("queued")).toEqual([secondRunId])
  })

  // Publish the joining trigger's job under the run id again (drop `jobId` from the join) to watch
  // this fail: the queue keeps the settled job and ignores the new one, so the run never starts.
  test.each([
    "was never published",
    "settled without starting it",
  ] as const)("gives the run it joins a job when the run's own job %s", async (loss) => {
    const target = createAutomaticTarget(kind)

    if (loss === "was never published") {
      const enqueue = target.queue.enqueue.bind(target.queue)
      target.queue.enqueue = () => Promise.reject(new Error("queue unavailable"))

      const failed = await target.dispatch("event-1").catch((error: unknown) => error)
      expect(failed).toMatchObject({ message: "queue unavailable" })
      target.queue.enqueue = enqueue
    } else {
      await target.dispatch("event-1")
      for (const job of await target.claimJobs()) await job.complete()
    }
    expect(await target.runIds("queued")).toEqual([firstRunId])

    expect(await target.dispatch("event-2")).toMatchObject({ runId: firstRunId, created: false })
    expect(jobsOf(await target.claimJobs())).toEqual([{ id: joinJobId, runId: firstRunId }])
  })

  test("publishes one job for a redelivered trigger that joined a run", async () => {
    const target = createAutomaticTarget(kind)

    await target.dispatch("event-1")
    await target.dispatch("event-2")
    await target.dispatch("event-2")

    expect(jobsOf(await target.claimJobs())).toEqual([
      { id: firstRunId, runId: firstRunId },
      { id: joinJobId, runId: firstRunId },
    ])
  })

  // The orchestrator replays retained events on every start. Make `findRequestedRun` ignore a join
  // to watch this fail: the second trigger finds no run under its id and queues one.
  test("answers triggers replayed after the run they joined ended, and queues nothing", async () => {
    const target = createAutomaticTarget(kind)

    await target.dispatch("event-1")
    await target.dispatch("event-2")
    await target.start(firstRunId)
    await target.finish(firstRunId)
    for (const job of await target.claimJobs()) await job.complete()

    expect(await target.dispatch("event-1")).toMatchObject({ runId: firstRunId, created: false })
    expect(await target.dispatch("event-2")).toMatchObject({ runId: firstRunId, created: false })
    expect(await target.runIds("queued")).toEqual([])
    expect(await target.runIds("cancelled")).toEqual([firstRunId])
    expect(await target.claimJobs()).toEqual([])
  })

  test("republishes the join of a replayed trigger while the run it joined waits", async () => {
    const target = createAutomaticTarget(kind)

    await target.dispatch("event-1")
    await target.dispatch("event-2")
    for (const job of await target.claimJobs()) await job.complete()

    expect(await target.dispatch("event-2")).toMatchObject({
      runId: firstRunId,
      created: false,
      jobId: joinJobId,
    })
    expect(jobsOf(await target.claimJobs())).toEqual([])
  })

  // Drop `validateExistingJoin` from the dispatcher to watch this answer another trigger.
  test("refuses a trigger whose run id names a join with other provenance", async () => {
    const target = createAutomaticTarget(kind)

    await target.dispatch("event-1")
    await target.dispatch("event-2")

    const refused = await target.dispatch("event-2", "schedule").catch((error: Error) => error)
    expect(refused).toMatchObject({
      message: expect.stringContaining("already exists with different automatic provenance"),
    })
  })

  // Default `joinQueuedRun` to true in `dispatch*Run` to watch this fail.
  test("never joins from a manual request", async () => {
    const target = createAutomaticTarget(kind)

    await target.dispatch("event-1")

    expect(await target.request("manual-run")).toMatchObject({
      runId: "manual-run",
      created: true,
    })
    expect(await target.runIds("queued")).toHaveLength(2)
  })
})

describe("automatic Sync dispatch", () => {
  // Drop the request match in `findQueuedSyncRun` to watch this join the manual run.
  test("does not join a waiting run queued with another request payload", async () => {
    const target = createAutomaticTarget("sync")

    await target.request("manual-run", { commitMessage: "manual import" })

    expect(await target.dispatch("event-1")).toMatchObject({
      runId: automaticRunId("sync", "event-1"),
      created: true,
    })
  })

  // Drop `!input.automatic` from `assertReusable` in `src/workers/queued-run-dispatch.ts`, or skip
  // the check for every caller, to watch one of these fail.
  describe("after a deploy changes the Sync's mode", () => {
    const projectId = "test"
    const runId = automaticRunId("sync", "event-1")
    const keyedOrders = defineDataset(rawOrders.id, {
      primaryKey: "id",
      schema: [col("id", "string")],
    })
    const mergingSync = defineSync(sync.id, { mode: "merge" })
      .from(source)
      .read(() => [])
      .intoDataset(keyedOrders)

    function dispatcherFor(storage: InMemoryStorage, definition: typeof sync | typeof mergingSync) {
      return new SyncRunDispatcher({
        branch: null,
        id: projectId,
        storage,
        queues: new InMemoryQueues(),
        definitions: {
          syncs: createDefinitionCatalog(new Map([[definition.id, definition]])),
        },
      })
    }

    const replay = (dispatcher: SyncRunDispatcher) =>
      dispatcher
        .dispatch({
          syncId: sync.id,
          runId,
          source: { type: "event", eventId: "event-1" },
          correlationId: "event-1",
        })
        .then(([result]) => result)

    test("returns the run that answered a replayed trigger", async () => {
      const storage = new InMemoryStorage()
      await replay(dispatcherFor(storage, sync))
      await startTestRun(storage.syncRuns, { projectId, id: runId })
      await storage.syncRuns.finish({
        projectId,
        id: runId,
        status: "succeeded",
        finishedAt: new Date("2026-11-08T02:49:46.770Z"),
        rowsRead: 31,
        output: { datasetId: rawOrders.id, versionId: "version-1" },
      })

      expect(await replay(dispatcherFor(storage, mergingSync))).toMatchObject({
        runId,
        created: false,
      })
      expect(await storage.syncRuns.getById({ projectId, id: runId })).toMatchObject({
        mode: "snapshot",
        status: "succeeded",
      })
    })

    test("republishes the run a replayed trigger left queued, for the worker to judge", async () => {
      const storage = new InMemoryStorage()
      await replay(dispatcherFor(storage, sync))

      expect(await replay(dispatcherFor(storage, mergingSync))).toMatchObject({
        runId,
        created: false,
        jobId: runId,
      })
      expect(await storage.syncRuns.getById({ projectId, id: runId })).toMatchObject({
        mode: "snapshot",
        status: "queued",
      })
    })

    test("still rejects a manual request for that run", async () => {
      const storage = new InMemoryStorage()
      await replay(dispatcherFor(storage, sync))

      const request = dispatchSyncRun({
        errorReporterHost: {},
        projectId,
        sync: mergingSync,
        storage,
        queue: new InMemoryQueues().syncRuns,
        runId,
        createExecution: async (executionId) =>
          createPrimitiveExecutionRecord({
            id: executionId,
            primitive: { kind: "sync", id: sync.id, runId },
            origin: {
              type: "automatic",
              projectId,
              source: { type: "event", eventId: "manual" },
              correlationId: "manual",
            },
          }),
      })

      expect(await request.catch((error) => error)).toMatchObject({
        message: expect.stringContaining("already exists with a different request payload"),
      })
    })
  })
})

// A request that joined a run, and whose join's publication was lost after the queue took it,
// fails that run. Its jobs are delivered and settle on the failed run; the request, retried, queues
// the run again. Publish that under the join's id again (`reuseRun`) to watch this fail: the queue
// ignores the settled id, the run stays queued with no job, and every later trigger joins it.
test("a run queued again by a retried join gets a job its earlier ones did not spend", async () => {
  const projectId = "test"
  const storage = new InMemoryStorage()
  const queues = new InMemoryQueues()
  const enqueue = queues.syncRuns.enqueue.bind(queues.syncRuns)
  const request = (runId: string) =>
    dispatchSyncRun({
      errorReporterHost: {},
      projectId,
      sync,
      storage,
      queue: queues.syncRuns,
      runId,
      joinQueuedRun: true,
      createExecution: async (executionId, queuedRunId) =>
        createPrimitiveExecutionRecord({
          id: executionId,
          primitive: { kind: "sync", id: sync.id, runId: queuedRunId },
          origin: {
            type: "automatic",
            projectId,
            source: { type: "event", eventId: runId },
            correlationId: runId,
          },
        }),
    })
  const settleJobs = async () => {
    const claimed = await queues.syncRuns.claim({ projectId, workerId: "test", limit: 10 })
    for (const { job, leaseId } of claimed) {
      await queues.syncRuns.complete({ projectId, jobId: job.id, leaseId })
    }
    return claimed.map(({ job }) => job.id)
  }

  await request("first")
  queues.syncRuns.enqueue = async (input) => {
    await enqueue(input)
    throw new Error("reply lost")
  }
  expect(await request("joined").catch((error: Error) => error.message)).toBe("reply lost")
  queues.syncRuns.enqueue = enqueue

  expect(await storage.syncRuns.getById({ projectId, id: "first" })).toMatchObject({
    status: "failed",
    error: { code: "queue.enqueue_failed", retryable: true },
  })
  expect(await settleJobs()).toEqual(["first", "first:join"])

  expect(await request("joined")).toMatchObject({ runId: "first", created: false })
  const requeued = await storage.syncRuns.getById({ projectId, id: "first" })
  expect(requeued?.status).toBe("queued")
  expect(await settleJobs()).toEqual([`first:queued:${requeued!.queuedAt.getTime()}`])
})

describe("automatic dispatch of a Sync on an OAuth connector", () => {
  const projectId = "test"
  const social = defineConnector("social", {
    type: "social-oauth",
    authentication: {
      type: "oauth2",
      authorizationUrl: () => "https://provider.test/oauth",
      exchangeCode: () => ({ accessToken: "access" }),
      refresh: () => ({ accessToken: "refreshed" }),
    },
    discoverAccounts: () => [],
    connect: () => ({}),
  })
  const inbox = defineSync("inbox", { mode: "append" })
    .from(social)
    .read(() => [])
    .intoDataset(rawOrders)
  const connection = (id: string) => ({
    id,
    connectorId: social.id,
    owner: { type: "user", id: `usr_${id}` } as const,
    slot: "default",
    account: { id: `account_${id}`, label: `${id}@example.com` },
  })

  function createDispatcher(connectionIds: readonly string[]) {
    const storage = new InMemoryStorage()
    const dependencies = {
      branch: null,
      id: projectId,
      storage,
      queues: new InMemoryQueues(),
      definitions: { syncs: createDefinitionCatalog(new Map([[inbox.id, inbox]])) },
    }
    const list = async () => connectionIds.map(connection)
    registerSyncConnections(dependencies, { list, listAll: list })
    const dispatcher = new SyncRunDispatcher(dependencies)
    const dispatch = (
      eventId: string,
      event?: { readonly id: string; readonly connectorId: string }
    ) =>
      dispatcher.dispatch({
        syncId: inbox.id,
        runId: `sync:${eventId}`,
        source: { type: "event", eventId },
        correlationId: eventId,
        ...(event === undefined ? {} : { connection: event }),
      })
    const runs = async () =>
      (await storage.syncRuns.list({ projectId, order: "asc" })).runs.map(
        ({ id, connectionId }) => ({
          id,
          connectionId,
        })
      )
    return { dispatch, runs }
  }

  // Drop the connection from the run id in `SyncRunDispatcher.dispatch` to watch this fail: Grace's
  // run answers to Ada's id.
  test("queues one run per connection, and a redelivered trigger queues none", async () => {
    const { dispatch, runs } = createDispatcher(["ada", "grace"])

    expect(await dispatch("event-1")).toMatchObject([
      { runId: "sync:event-1:ada", created: true },
      { runId: "sync:event-1:grace", created: true },
    ])
    expect(await dispatch("event-1")).toMatchObject([
      { runId: "sync:event-1:ada", created: false },
      { runId: "sync:event-1:grace", created: false },
    ])
    expect(await runs()).toEqual([
      { id: "sync:event-1:ada", connectionId: "ada" },
      { id: "sync:event-1:grace", connectionId: "grace" },
    ])
  })

  test("a trigger joins the queued run of the same connection only", async () => {
    const { dispatch, runs } = createDispatcher(["ada", "grace"])

    await dispatch("event-1", { id: "ada", connectorId: social.id })
    expect(await dispatch("event-2")).toMatchObject([
      { runId: "sync:event-1:ada", created: false },
      { runId: "sync:event-2:grace", created: true },
    ])
    expect(await runs()).toHaveLength(2)
  })

  test("a connection event runs only that connection, unless it is another connector's", async () => {
    const { dispatch, runs } = createDispatcher(["ada", "grace"])

    expect(await dispatch("connected-1", { id: "grace", connectorId: social.id })).toMatchObject([
      { runId: "sync:connected-1:grace", connectionId: "grace" },
    ])
    expect(await runs()).toEqual([{ id: "sync:connected-1:grace", connectionId: "grace" }])

    expect(await dispatch("connected-2", { id: "other", connectorId: "gmail" })).toHaveLength(2)
  })

  // The run reads nothing and creates the dataset, which pipelines reading it need. To watch this
  // fail, drop the no-connection branch from `SyncRunDispatcher.dispatch`.
  test("queues one run that reads no connection while no one is connected", async () => {
    const { dispatch, runs } = createDispatcher([])

    expect(await dispatch("event-1")).toMatchObject([{ runId: "sync:event-1", created: true }])
    expect(await dispatch("event-2")).toMatchObject([{ runId: "sync:event-1", created: false }])
    expect(await runs()).toEqual([{ id: "sync:event-1", connectionId: undefined }])
  })
})
