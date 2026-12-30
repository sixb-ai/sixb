import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import {
  col,
  defineDataset,
  definePipeline,
  definePipelineStep,
  defineSchedule,
  events,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { PipelineRunDispatcher } from "@sixb/core/internal/pipelines"
import { ORPHANED_RUN_AFTER_MS } from "@sixb/core/internal/storage"
import { endLostRuns } from "@sixb/core/internal/workers"
import type { DatasetVersion } from "@sixb/core/lake-storage"
import {
  createTestSixb,
  queueTestPipelineRun,
  startTestPipelineRun,
  startTestRun,
} from "@sixb/core/testing"
import { LakeChangeFeed } from "../src/maintenance/passes/lake-change-feed"
import {
  type DatasetTrigger,
  triggersPass,
  type TriggersPassInput,
} from "../src/maintenance/passes/triggers-pass"

const INTERVAL_MS = 30_000

const orders = defineDataset("raw.orders", { schema: [col("id", "string")] })
const customers = defineDataset("raw.customers", { schema: [col("id", "string")] })
const report = defineDataset("orders.report", { schema: [col("id", "string")] })

const ordersUpdated = defineSchedule("orders.updated").on(events.dataset(orders).updated())
const daily = defineSchedule("orders.daily").cron("0 2 * * *")

const buildReport = definePipeline("build-report")
  .when(ordersUpdated)
  .then(
    definePipelineStep("report")
      .inputs({ orders })
      .output(report)
      .run(() => {})
  )

const TRIGGER: DatasetTrigger = {
  pipelineId: buildReport.id,
  scheduleId: ordersUpdated.id,
  datasetId: orders.id,
}

const signal = new AbortController().signal

/** Versions sort by time: each commit gets a second of its own. */
let clock = Date.parse("2026-11-07T12:00:00.000Z")

function tick(): void {
  clock += 1_000
  setSystemTime(new Date(clock))
}

beforeEach(tick)

afterEach(() => {
  setSystemTime()
})

function createScene() {
  const storage = new InMemoryStorage()
  const lakeStorage = new InMemoryLakeStorage()
  const host = new SixbHost({
    id: "project",
    ontology: [],
    datasets: [orders, customers, report],
    pipelines: [buildReport],
    schedules: [ordersUpdated, daily],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage,
    blobStorage: new InMemoryBlobStorage(),
  })
  const dispatcher = new PipelineRunDispatcher(host)

  /** Storage's facade takes no spies, so the reads are counted on their way through. */
  const reads = { latestRuns: 0, steps: 0 }
  const pipelineRuns: TriggersPassInput["pipelineRuns"] = {
    listLatestByPipelineIds(input) {
      reads.latestRuns += 1
      return storage.pipelineRuns.listLatestByPipelineIds(input)
    },
    listSteps(input) {
      reads.steps += 1
      return storage.pipelineRuns.listSteps(input)
    },
  }

  const createPass = (triggers: readonly DatasetTrigger[] = [TRIGGER]) => {
    let now = Date.now()

    const pass = triggersPass({
      projectId: "project",
      dispatcher,
      triggers,
      lakeStorage,
      pipelineRuns,
      feed: new LakeChangeFeed({ lakeStorage, projectId: "project", freshForMs: 0 }),
      now: () => now,
    })

    return {
      run(signal: AbortSignal, at = Date.now()) {
        now = at
        return pass.run(signal)
      },
    }
  }

  /** One that sees every commit as old enough that its event should have arrived. */
  const later = () => Date.now() + 2 * INTERVAL_MS

  async function commit(
    id: string,
    dataset: typeof orders | typeof customers = orders
  ): Promise<DatasetVersion> {
    tick()
    await lakeStorage.createDataset(dataset)
    const write = await lakeStorage.beginWrite({ dataset, mode: "snapshot" })
    await write.writeRows([{ id }])
    return write.commit()
  }

  /** A version that records new provenance over the same rows: no `updated()` for it. */
  async function commitSameRows(row: string, marker: string): Promise<DatasetVersion> {
    tick()
    const write = await lakeStorage.beginWrite({
      dataset: orders,
      mode: "snapshot",
      inputs: [{ datasetId: marker, versionId: marker }],
    })
    await write.writeRows([{ id: row }])
    return write.commit()
  }

  async function run(
    id: string,
    status: "succeeded" | "failed" | "cancelled" | "notReady" | "running",
    read: readonly DatasetVersion[] = []
  ): Promise<void> {
    tick()
    await startTestPipelineRun(storage, {
      id,
      projectId: "project",
      pipelineId: buildReport.id,
    })

    for (const [index, version] of read.entries()) {
      await storage.pipelineRuns.startStep({
        id: `${id}:step:${index}`,
        projectId: "project",
        pipelineRunId: id,
        pipelineId: buildReport.id,
        stepId: `step-${index}`,
        datasetId: report.id,
        mode: "snapshot",
        inputs: [{ datasetId: orders.id, versionId: version.versionId }],
      })
    }

    if (status === "running") return
    if (status === "failed") {
      const error = {
        code: "pipeline.step_failed" as const,
        message: "boom",
        retryable: false,
        at: new Date().toISOString(),
      }
      await storage.pipelineRuns.finish({ id, projectId: "project", status, error })
      return
    }
    if (status === "notReady") {
      const error = {
        code: "pipeline.inputs_not_ready" as const,
        message: "Dataset 'raw.customers' has no committed version yet.",
        retryable: false,
        details: { datasetIds: [customers.id] },
        at: new Date().toISOString(),
      }
      await storage.pipelineRuns.finish({ id, projectId: "project", status: "cancelled", error })
      return
    }
    await storage.pipelineRuns.finish({ id, projectId: "project", status })
  }

  /** What an older version leaves behind: a running run that holds no lease. */
  function forgetExecution(id: string): void {
    const { runs } = storage.pipelineRuns as unknown as { runs: Map<string, object> }
    const key = `project:${id}`

    runs.set(key, { ...runs.get(key), execution: undefined })
  }

  return {
    host,
    storage,
    lakeStorage,
    dispatcher,
    forgetExecution,
    reads,
    createPass,
    later,
    commit,
    commitSameRows,
    run,
  }
}

async function queuedRuns(storage: InMemoryStorage) {
  const { runs } = await storage.pipelineRuns.list({ projectId: "project", statuses: ["queued"] })
  return runs
}

describe("beside the `runs` pass", () => {
  function runsPass(scene: ReturnType<typeof createScene>) {
    return endLostRuns({
      projectId: "project",
      storage: scene.storage,
      now: new Date(Date.now() + 2 * INTERVAL_MS),
    })
  }

  // Have the `triggers` pass treat a lost run as not active to watch it start a second run.
  test("a queued run long past its grace waits for the next claim, and gets no second run", async () => {
    const scene = createScene()
    const first = await scene.commit("order-1")
    await scene.run("last", "succeeded", [first])
    await queueTestPipelineRun(scene.storage, {
      id: "lost",
      projectId: "project",
      pipelineId: buildReport.id,
    })
    await scene.commit("order-2")
    const pass = scene.createPass()

    await pass.run(signal, scene.later())
    await expect(runsPass(scene)).resolves.toEqual({ ended: 0 })
    await pass.run(signal, scene.later())

    expect((await queuedRuns(scene.storage)).map((run) => run.id)).toEqual(["lost"])
  })

  // Have the `triggers` pass count a cancelled run as having read to watch this change be lost.
  test("a run of an older version that gets ended fires its trigger once", async () => {
    const scene = createScene()
    const first = await scene.commit("order-1")
    await scene.run("last", "succeeded", [first])
    await scene.commit("order-2")
    await scene.run("old", "running")

    await scene.forgetExecution("old")
    tick()
    setSystemTime(new Date(Date.now() + ORPHANED_RUN_AFTER_MS))

    const pass = scene.createPass()
    await pass.run(signal, scene.later())
    expect(await queuedRuns(scene.storage)).toEqual([])

    await expect(runsPass(scene)).resolves.toMatchObject({ ended: 1 })

    await pass.run(signal, scene.later())
    await pass.run(signal, scene.later())

    expect(await queuedRuns(scene.storage)).toHaveLength(1)
  })
})

describe("triggersPass", () => {
  test("dispatches a commit whose event was lost, once", async () => {
    // Red check: leave out the `dispatch` call in `settleTrigger`; nothing is queued.
    const scene = createScene()
    const first = await scene.commit("order-1")
    await scene.run("last", "succeeded", [first])
    const second = await scene.commit("order-2")
    const pass = scene.createPass()

    await pass.run(signal, scene.later())
    await pass.run(signal, scene.later())

    const queued = await queuedRuns(scene.storage)
    expect(queued).toHaveLength(1)

    const execution = await scene.storage.executions.getById({
      projectId: "project",
      id: queued[0]!.executionId,
    })
    expect(execution?.source).toEqual({
      type: "datasetVersion",
      datasetId: orders.id,
      versionId: second.versionId,
    })
  })

  test("a commit that lands after the first pass reaches the feed", async () => {
    // Red check: skip marking `changes.versions` unsettled in `pass`; this commit is never seen.
    const scene = createScene()
    const first = await scene.commit("order-1")
    await scene.run("last", "succeeded", [first])
    const pass = scene.createPass()
    await pass.run(signal, scene.later())
    expect(await queuedRuns(scene.storage)).toEqual([])

    await scene.commit("order-2")
    await pass.run(signal, scene.later())

    expect(await queuedRuns(scene.storage)).toHaveLength(1)
  })

  test("a restart finds what was committed while no orchestrator ran", async () => {
    const scene = createScene()
    const first = await scene.commit("order-1")
    await scene.run("last", "succeeded", [first])
    await scene.createPass().run(signal, scene.later())
    await scene.commit("order-2")

    await scene.createPass().run(signal, scene.later())

    expect(await queuedRuns(scene.storage)).toHaveLength(1)
  })

  test("a run that read the newest version settles the trigger", async () => {
    const scene = createScene()
    await scene.commit("order-1")
    const newest = await scene.commit("order-2")
    await scene.run("last", "succeeded", [newest])

    await scene.createPass().run(signal, scene.later())

    expect(await queuedRuns(scene.storage)).toEqual([])
  })

  describe("the last run decides", () => {
    test("queued: nothing, until it ended without reading the change", async () => {
      // Red check: return true for an active run in `settleTrigger`; the trigger is forgotten
      // while the run is in flight, and the commit it did not read is lost.
      const scene = createScene()
      const first = await scene.commit("order-1")
      await queueTestPipelineRun(scene.storage, {
        id: "waiting",
        projectId: "project",
        pipelineId: buildReport.id,
      })
      await scene.commit("order-2")
      const pass = scene.createPass()

      await pass.run(signal, scene.later())
      expect((await queuedRuns(scene.storage)).map((run) => run.id)).toEqual(["waiting"])

      await startTestRun(scene.storage.pipelineRuns, { id: "waiting", projectId: "project" })
      await scene.storage.pipelineRuns.startStep({
        id: "waiting:step",
        projectId: "project",
        pipelineRunId: "waiting",
        pipelineId: buildReport.id,
        stepId: "report",
        datasetId: report.id,
        mode: "snapshot",
        inputs: [{ datasetId: orders.id, versionId: first.versionId }],
      })
      await scene.storage.pipelineRuns.finish({
        id: "waiting",
        projectId: "project",
        status: "succeeded",
      })

      await pass.run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })

    test("running: nothing while it runs", async () => {
      const scene = createScene()
      await scene.commit("order-1")
      await scene.run("in-flight", "running")
      await scene.commit("order-2")

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toEqual([])
    })

    test("failed: what it read counts as read, so it is not retried", async () => {
      // Red check: leave failed runs out of `hasRead`; every pass starts a new run.
      const scene = createScene()
      const version = await scene.commit("order-1")
      await scene.run("failed", "failed", [version])

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toEqual([])
    })

    test("failed before reading the dataset: it covers what existed when it started", async () => {
      const scene = createScene()
      await scene.commit("order-1")
      await scene.run("failed-early", "failed")

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toEqual([])
    })

    test("failed: a version newer than what it read still fires", async () => {
      const scene = createScene()
      const read = await scene.commit("order-1")
      await scene.run("failed", "failed", [read])
      await scene.commit("order-2")

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })

    test("cancelled: does not count, so the run before it decides", async () => {
      // Red check: read `counted` from `latest` alone; the cancelled run hides the older read.
      const scene = createScene()
      const read = await scene.commit("order-1")
      await scene.run("finished", "succeeded", [read])
      const unread = await scene.commit("order-2")
      await scene.run("stopped", "cancelled", [unread])

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })

    test("cancelled: a run before it that read the change settles the trigger", async () => {
      const scene = createScene()
      const version = await scene.commit("order-1")
      await scene.run("finished", "succeeded", [version])
      await scene.run("stopped", "cancelled", [version])

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toEqual([])
    })

    test("cancelled with nothing before it: the trigger was consumed, so it fires", async () => {
      const scene = createScene()
      await scene.commit("order-1")
      await scene.run("stopped", "cancelled")

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })

    // Red check: drop `wasCancelledByRequest` from `countsAsRead`; the run someone stopped comes
    // back at the next pass.
    test("cancelled by a person: it stays stopped, until the dataset changes again", async () => {
      const scene = createScene()
      const read = await scene.commit("order-1")
      await scene.run("finished", "succeeded", [read])
      const unread = await scene.commit("order-2")
      await scene.run("stopped", "running", [unread])
      tick()
      await createTestSixb(scene.host).pipelines.runs.cancel("stopped")
      const pass = scene.createPass()

      await pass.run(signal, scene.later())
      expect(await queuedRuns(scene.storage)).toEqual([])

      await scene.commit("order-3")
      await pass.run(signal, scene.later())
      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })

    test("cancelled again: the next recovery is a new run", async () => {
      // Red check: drop `latest.id` from `recoveredRunId`; the dispatch finds the cancelled run
      // under the same id and starts nothing.
      const scene = createScene()
      await scene.commit("order-1")
      await scene.run("stopped", "cancelled")
      const pass = scene.createPass()
      await pass.run(signal, scene.later())
      const [recovered] = await queuedRuns(scene.storage)

      tick()
      await startTestRun(scene.storage.pipelineRuns, { id: recovered!.id, projectId: "project" })
      await scene.storage.pipelineRuns.finish({
        id: recovered!.id,
        projectId: "project",
        status: "cancelled",
      })
      // Reproduce: return true after `dispatch` in `settleTrigger`; with no new commit, nothing
      // looks at this trigger again.
      await pass.run(signal, scene.later())

      const [next] = await queuedRuns(scene.storage)
      expect(next?.id).toBeDefined()
      expect(next?.id).not.toBe(recovered!.id)
    })

    test("inputs not ready: it saw every version there was, so it does not fire again", async () => {
      // Red check: count every cancelled run alike in `countsAsRead`; each pass starts a run that
      // ends not ready again, for as long as the other input has no version.
      const scene = createScene()
      await scene.commit("order-1")
      await scene.run("waiting-for-customers", "notReady")

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toEqual([])
    })

    test("inputs not ready: a version committed after it fires", async () => {
      const scene = createScene()
      await scene.commit("order-1")
      await scene.run("waiting-for-customers", "notReady")
      await scene.commit("order-2")

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })

    // `raw.customers` triggers nothing: no event runs the pipeline for it, so none is waited for.
    // Red check: return true instead of `settled` in `settleTrigger`; the pass forgets the pipeline
    // before they arrive. Or wait until the version is an interval old: one that comes every ten
    // seconds never is.
    test("inputs not ready: the first version of the input it missed fires, once", async () => {
      const scene = createScene()
      const read = await scene.commit("order-1")
      await scene.run("last", "succeeded", [read])
      await scene.run("waiting-for-customers", "notReady")
      const pass = scene.createPass([TRIGGER, { ...TRIGGER, datasetId: report.id }])
      await pass.run(signal, scene.later())
      expect(await queuedRuns(scene.storage)).toEqual([])

      const first = await scene.commit("customer-1", customers)
      await pass.run(signal)

      const queued = await queuedRuns(scene.storage)
      expect(queued).toHaveLength(1)
      const execution = await scene.storage.executions.getById({
        projectId: "project",
        id: queued[0]!.executionId,
      })
      expect(execution?.source).toEqual({
        type: "datasetVersion",
        datasetId: customers.id,
        versionId: first.versionId,
      })

      await scene.commit("customer-2", customers)
      await pass.run(signal, scene.later())
      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })

    test("inputs not ready: a missed input that is a trigger is left to its event first", async () => {
      // Red check: return false from `awaitsArrivalEvent`; the first pass fires beside the event.
      const scene = createScene()
      await scene.run("waiting-for-customers", "notReady")
      const pass = scene.createPass([TRIGGER, { ...TRIGGER, datasetId: customers.id }])

      const first = await scene.commit("customer-1", customers)
      await pass.run(signal, first.createdAt.getTime() + INTERVAL_MS - 1)
      expect(await queuedRuns(scene.storage)).toEqual([])

      await pass.run(signal, first.createdAt.getTime() + INTERVAL_MS)
      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })

    test("none: a first run stays the user's or the next event's", async () => {
      const scene = createScene()
      await scene.commit("order-1")

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toEqual([])
    })
  })

  describe("what counts as a change", () => {
    test("a version that changed no row is no trigger", async () => {
      // Red check: return true from `firesUpdated`; the no-op version fires.
      const scene = createScene()
      const version = await scene.commit("order-1")
      await scene.run("last", "succeeded", [version])
      await scene.commitSameRows("order-1", "provenance-only")

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toEqual([])
    })

    test("a no-op on top of a change the run never read still fires", async () => {
      // Red check: return null from `readChange` when the latest version changed nothing, which is
      // all a feed summary could say; the change underneath is lost.
      const scene = createScene()
      const read = await scene.commit("order-1")
      await scene.run("last", "succeeded", [read])
      await scene.commit("order-2")
      await scene.commitSameRows("order-2", "provenance-only")

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })

    test("a run that read a no-op on top of the change has read the change", async () => {
      const scene = createScene()
      await scene.commit("order-1")
      await scene.commit("order-2")
      const noOp = await scene.commitSameRows("order-2", "provenance-only")
      await scene.run("last", "succeeded", [noOp])

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toEqual([])
    })

    test("every step must have read the change", async () => {
      // Red check: use `some` in `hasRead`; the step on the older version goes unnoticed.
      const scene = createScene()
      const older = await scene.commit("order-1")
      const newest = await scene.commit("order-2")
      await scene.run("mixed", "succeeded", [older, newest])

      await scene.createPass().run(signal, scene.later())

      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })
  })

  test("leaves a fresh commit to its event, then fires when it stayed lost", async () => {
    // Red check: drop the `awaited` check in `settleTrigger`; the first pass fires beside the event.
    const scene = createScene()
    const first = await scene.commit("order-1")
    await scene.run("last", "succeeded", [first])
    const second = await scene.commit("order-2")
    const pass = scene.createPass()

    await pass.run(signal, second.createdAt.getTime() + INTERVAL_MS - 1)
    expect(await queuedRuns(scene.storage)).toEqual([])

    await pass.run(signal, second.createdAt.getTime() + INTERVAL_MS)
    expect(await queuedRuns(scene.storage)).toHaveLength(1)
  })

  // The newest version is under one interval old at every pass. Red check: let the newest version
  // decide in `awaitsEvent` (`.at(0)`); nothing is queued, however long the events stay lost.
  describe("a dataset that changes every ten seconds", () => {
    /** Commits to `dataset` every ten seconds, with a pass every interval, until a run is queued. */
    async function secondsUntilRecovered(
      scene: ReturnType<typeof createScene>,
      pass: ReturnType<ReturnType<typeof createScene>["createPass"]>,
      dataset: typeof orders | typeof customers
    ): Promise<number | null> {
      const startedAt = clock

      for (let elapsed = 10; elapsed <= 300; elapsed += 10) {
        clock = startedAt + elapsed * 1_000
        await scene.commit(`row-${elapsed}`, dataset)
        if (elapsed % 30 !== 0) continue

        await pass.run(signal)
        if ((await queuedRuns(scene.storage)).length > 0) return elapsed
      }

      return null
    }

    test("fires when its events stay lost", async () => {
      const scene = createScene()
      const read = await scene.commit("order-1")
      await scene.run("last", "succeeded", [read])

      expect(await secondsUntilRecovered(scene, scene.createPass(), orders)).toBe(60)
    })

    test("fires when it is the input a run missed, and a trigger", async () => {
      const scene = createScene()
      await scene.run("waiting-for-customers", "notReady")
      const pass = scene.createPass([{ ...TRIGGER, datasetId: customers.id }])

      expect(await secondsUntilRecovered(scene, pass, customers)).toBe(60)
    })
  })

  // Red check: return every version from `unreadVersions`; the first pass fires, for a change made
  // long before the run.
  for (const inputs of ["pinned", "unknown"] as const) {
    test(`a change the last run covers, its inputs ${inputs}, makes no fresh commit overdue`, async () => {
      const scene = createScene()
      await scene.commit("order-1")
      const read = await scene.commit("order-2")
      clock += 10 * INTERVAL_MS
      await scene.run("last", "succeeded", inputs === "pinned" ? [read] : [])
      await scene.commit("order-3")
      const pass = scene.createPass()

      await pass.run(signal)
      expect(await queuedRuns(scene.storage)).toEqual([])

      await pass.run(signal, scene.later())
      expect(await queuedRuns(scene.storage)).toHaveLength(1)
    })
  }

  test("a fresh change only one step read is left to its event", async () => {
    // Red check: take the newest version read in `unreadVersions` (`Math.min`); the pass fires.
    const scene = createScene()
    const older = await scene.commit("order-1")
    const newest = await scene.commit("order-2")
    await scene.run("mixed", "succeeded", [older, newest])

    await scene.createPass().run(signal)

    expect(await queuedRuns(scene.storage)).toEqual([])
  })

  test("keeps a trigger it could not dispatch, and says so", async () => {
    const scene = createScene()
    const first = await scene.commit("order-1")
    await scene.run("last", "succeeded", [first])
    await scene.commit("order-2")
    const pass = scene.createPass()

    const dispatch = spyOn(scene.dispatcher, "dispatch")
    dispatch.mockRejectedValueOnce(new Error("queue unavailable"))
    const failure = await pass.run(signal, scene.later()).catch((error) => error)

    expect(failure).toBeInstanceOf(AggregateError)
    expect(failure.errors[0].message).toContain(`pipelineId=${buildReport.id}`)

    await pass.run(signal, scene.later())
    expect(await queuedRuns(scene.storage)).toHaveLength(1)
  })

  test("starts over when the cursor stops being a position in the lake", async () => {
    const scene = createScene()
    const first = await scene.commit("order-1")
    await scene.run("last", "succeeded", [first])
    const pass = scene.createPass()
    await pass.run(signal, scene.later())
    await scene.commit("order-2")

    const feed = spyOn(scene.lakeStorage, "listLatestVersionsSince")
    feed.mockResolvedValueOnce(null)
    await pass.run(signal, scene.later())

    expect(await queuedRuns(scene.storage)).toHaveLength(1)
  })

  describe("cost", () => {
    test("an idle pass reads the feed and nothing else", async () => {
      // Red check: mark every trigger unsettled on each pass; the idle passes read the lake and
      // the runs again.
      const scene = createScene()
      const version = await scene.commit("order-1")
      await scene.run("last", "succeeded", [version])
      const pass = scene.createPass()
      await pass.run(signal, scene.later())

      expect(scene.reads).toEqual({ latestRuns: 1, steps: 1 })

      const feed = spyOn(scene.lakeStorage, "listLatestVersionsSince")
      const latest = spyOn(scene.lakeStorage, "getLatestVersion")

      await pass.run(signal, scene.later())
      await pass.run(signal, scene.later())

      expect(feed).toHaveBeenCalledTimes(2)
      expect(latest).not.toHaveBeenCalled()
      expect(scene.reads).toEqual({ latestRuns: 1, steps: 1 })
    })

    test("many pipelines on one dataset cost one read of each kind", async () => {
      // Red check: call `readPipelines` per trigger in `settle`; it counts ten.
      const scene = createScene()
      const version = await scene.commit("order-1")
      await scene.run("last", "succeeded", [version])
      const triggers = Array.from({ length: 10 }, (_, index) => ({
        ...TRIGGER,
        pipelineId: index === 0 ? buildReport.id : `other-${index}`,
      }))
      const pass = scene.createPass(triggers)

      const latest = spyOn(scene.lakeStorage, "getLatestVersion")

      await pass.run(signal, scene.later())

      expect(latest).toHaveBeenCalledTimes(1)
      expect(scene.reads).toEqual({ latestRuns: 1, steps: 1 })
    })
  })
})
