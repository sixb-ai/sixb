import { describe, expect, setSystemTime, spyOn, test } from "bun:test"
import {
  col,
  type DatasetRow,
  defineDataset,
  definePipeline,
  definePipelineStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  type PipelineDefinition,
  SixbHost,
} from "@sixb/core"
import { RUN_LEASE_MS } from "@sixb/core/internal/storage"
import {
  claimTestRun,
  createTestSixb,
  RecoveryGate,
  runRunRecoveryContractSuite,
} from "@sixb/core/testing"
import { PipelineWorker } from "../src"

const projectId = "pipeline-recovery"
const runId = "run-1"

const raw = defineDataset("raw", { schema: [col("id", "string")] })
const cleaned = defineDataset("cleaned", { schema: [col("id", "string")] })
const published = defineDataset("published", { schema: [col("id", "string")] })
const audited = defineDataset("audited", { schema: [col("id", "string")] })

/** Tells a test when an execution has nothing left to do, which `stop` would otherwise decide. */
class WatchedPipelineWorker extends PipelineWorker {
  ended: Promise<void> = Promise.resolve()

  protected override executeRun(...args: Parameters<PipelineWorker["executeRun"]>): Promise<void> {
    const execution = super.executeRun(...args)
    this.ended = execution.then(
      () => {},
      () => {}
    )
    return execution
  }
}

async function createHost(pipeline: PipelineDefinition) {
  const lakeStorage = new InMemoryLakeStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage,
    blobStorage: new InMemoryBlobStorage(),
    datasets: [raw, cleaned, published],
    pipelines: [pipeline],
  })

  await lakeStorage.createDataset(raw)
  const seed = await lakeStorage.beginWrite({ dataset: raw, mode: "snapshot" })
  await seed.writeRows([{ id: "row-1" }, { id: "row-2" }])
  await seed.commit()

  return host
}

/** The same project, after a deploy that changed its pipeline. */
function createDeployedHost(host: SixbHost, pipeline: PipelineDefinition) {
  return new SixbHost({
    id: projectId,
    ontology: [],
    broker: new InMemoryBroker(),
    storage: host.storage,
    lakeStorage: host.lakeStorage,
    blobStorage: new InMemoryBlobStorage(),
    datasets: [raw, cleaned, published, audited],
    pipelines: [pipeline],
  })
}

async function queueRun(host: SixbHost, id = runId) {
  await host.storage.executions.create({
    id: `exec:${id}`,
    projectId,
    executor: { type: "primitive", kind: "pipeline", runId: id },
    source: { type: "schedule", eventId: `event:${id}` },
    correlationId: `correlation:${id}`,
    authorizationRef: {
      type: "trustedPrimitive",
      primitive: { kind: "pipeline", id: "customers", runId: id },
    },
  })
  await host.storage.pipelineRuns!.queue({
    id,
    projectId,
    executionId: `exec:${id}`,
    pipelineId: "customers",
  })
}

async function readRows(host: SixbHost, datasetId: string): Promise<DatasetRow[]> {
  if (!(await host.lakeStorage.getLatestVersion(datasetId))) return []

  const rows: DatasetRow[] = []
  for await (const row of host.lakeStorage.readRows({ datasetId })) rows.push(row)
  return rows
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await condition())) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function runWorkerUntil(host: SixbHost, done: () => boolean | Promise<boolean>) {
  const worker = new PipelineWorker(host)
  await worker.start()
  try {
    await waitFor(done)
  } finally {
    await worker.stop()
  }
}

/** Counts the claims that found nothing ready: a worker that looked, and left every run alone. */
function countEmptyClaims(host: SixbHost): () => number {
  const pipelineRuns = host.storage.pipelineRuns!
  const claimNext = pipelineRuns.claimNext.bind(pipelineRuns)
  let empty = 0

  pipelineRuns.claimNext = async (input) => {
    const taken = await claimNext(input)
    if (!taken) empty += 1
    return taken
  }
  return () => empty
}

/**
 * An execution that takes the run and dies: its claim spends an attempt, `whileHeld` writes what it
 * got done, and the run is let go for the next claim.
 */
async function crash(host: SixbHost, whileHeld?: (token: string) => Promise<void>) {
  const pipelineRuns = host.storage.pipelineRuns!
  const { execution } = await claimTestRun(pipelineRuns, { projectId, id: runId })
  await whileHeld?.(execution.token)
  await pipelineRuns.handBack({
    projectId,
    id: runId,
    executionToken: execution.token,
    spentAttempt: true,
  })
}

async function runStatus(host: SixbHost): Promise<string | undefined> {
  return (await host.storage.pipelineRuns!.getById({ projectId, id: runId }))?.status
}

async function runEnded(host: SixbHost): Promise<boolean> {
  const status = await runStatus(host)
  return status !== "queued" && status !== "running"
}

function readSteps(host: SixbHost) {
  return host.storage.pipelineRuns!.listSteps({ projectId, pipelineRunId: runId, order: "asc" })
}

/** Two appending steps that count their starts. A gate holds the second, before its commit. */
function createPipeline(blocked?: RecoveryGate) {
  const starts = { clean: 0, publish: 0 }

  const clean = definePipelineStep("clean")
    .inputs({ raw })
    .output(cleaned, { mode: "append" })
    .run(async ({ inputs, output }) => {
      starts.clean += 1
      await output.writeRows(inputs.raw.readRows())
    })

  const publish = definePipelineStep("publish")
    .inputs({ cleaned })
    .output(published, { mode: "append" })
    .run(async ({ inputs, output, signal }) => {
      starts.publish += 1
      await output.writeRows(inputs.cleaned.readRows())
      await blocked?.wait(signal)
    })

  return { pipeline: definePipeline("customers").then(clean).then(publish), starts }
}

runRunRecoveryContractSuite("Pipeline", async () => {
  const gate = new RecoveryGate()
  const { pipeline, starts } = createPipeline(gate)

  const host = await createHost(pipeline)
  const first = new WatchedPipelineWorker(host)

  const emptyClaims = countEmptyClaims(host)

  return {
    afterCrash: "resumes",
    afterShutdown: "resumes",
    leaseMs: RUN_LEASE_MS,

    async begin() {
      await queueRun(host)
      await first.start()
      await gate.reached
    },
    unblock: () => gate.open(),
    firstExecutionEnded: () => first.ended,
    stop: () => first.stop(),

    redeliver: () => runWorkerUntil(host, async () => (await runStatus(host)) !== "running"),

    // A second worker looks for work while the first holds the run.
    async deliverDuplicate() {
      const before = emptyClaims()
      await runWorkerUntil(host, () => emptyClaims() > before)
    },

    status: async () => String(await runStatus(host)),
    workStarts: () => starts.publish,
    outputCopies: async () => (await readRows(host, published.id)).length / 2,
    dispose: () => first.stop(),
  }
})

describe("PipelineWorker recovery", () => {
  /** Dies right after a lake commit, before anything records it. */
  function dieAfterCommitTo(host: SixbHost, datasetId: string): RecoveryGate {
    const died = new RecoveryGate()
    const beginWrite = host.lakeStorage.beginWrite.bind(host.lakeStorage)

    host.lakeStorage.beginWrite = async (input) => {
      const session = await beginWrite(input)
      if (input.dataset.id !== datasetId) return session

      const commit = session.commit.bind(session)
      session.commit = async (commitInput) => {
        const committed = await commit(commitInput)
        await died.wait()
        return committed
      }
      return session
    }

    return died
  }

  // Drop `beforeCommit` from `executeRunStep` to watch the rows of a cancelled run land.
  test("a run cancelled inside a step keeps what the earlier ones wrote, and writes no more", async () => {
    const gate = new RecoveryGate()
    const { pipeline } = createPipeline(gate)
    const host = await createHost(pipeline)
    await queueRun(host)
    const said = [spyOn(console, "warn"), spyOn(console, "error")]

    const worker = new WatchedPipelineWorker(host)
    await worker.start()
    await gate.reached
    const result = await createTestSixb(host).pipelines.runs.cancel(runId)
    gate.open()
    await worker.ended
    await worker.stop()
    const lines = said.flatMap((spy) => spy.mock.calls)
    for (const spy of said) spy.mockRestore()

    expect(result).toMatchObject({ outcome: "cancelled" })
    expect(await runStatus(host)).toBe("cancelled")
    const { steps } = await readSteps(host)
    expect(steps.map((step) => [step.stepId, step.status])).toEqual([
      ["clean", "succeeded"],
      ["publish", "cancelled"],
    ])
    expect(await readRows(host, cleaned.id)).toHaveLength(2)
    expect(await readRows(host, published.id)).toEqual([])
    expect(lines).toEqual([])
  })

  test("a run cancelled while a step commits finishes that step, and can then be cancelled", async () => {
    const { pipeline } = createPipeline()
    const host = await createHost(pipeline)
    await queueRun(host)
    const committed = dieAfterCommitTo(host, published.id)
    const worker = new WatchedPipelineWorker(host)
    await worker.start()
    await committed.reached

    expect(await createTestSixb(host).pipelines.runs.cancel(runId)).toMatchObject({
      outcome: "saving",
      run: { status: "running" },
    })

    committed.open()
    await worker.ended
    expect(await runStatus(host)).toBe("succeeded")
    expect(await readRows(host, published.id)).toHaveLength(2)
    await worker.stop()
  })

  // Drop the lookup in `runStep` to watch the append land twice.
  test("records a step whose commit landed before the crash, without running it again", async () => {
    const { pipeline, starts } = createPipeline()
    const host = await createHost(pipeline)
    await queueRun(host)

    const died = dieAfterCommitTo(host, cleaned.id)
    const dead = new PipelineWorker(host)
    await dead.start()
    await died.reached

    expect((await readSteps(host)).steps).toMatchObject([{ stepId: "clean", status: "running" }])
    expect(await readRows(host, cleaned.id)).toHaveLength(2)

    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    await runWorkerUntil(host, async () => (await runStatus(host)) === "succeeded")
    setSystemTime()

    expect(starts).toEqual({ clean: 1, publish: 1 })
    expect(await readRows(host, cleaned.id)).toHaveLength(2)
    expect(await readRows(host, published.id)).toHaveLength(2)

    const { steps } = await readSteps(host)
    expect(steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"])

    const committed = await host.events.read({ types: ["dataset.version.committed"] })
    expect(committed).toHaveLength(2)

    died.open()
    await dead.stop()
  })

  // Skip the lookup after a failed commit in `runStep` to watch the next run append these rows again.
  test("a commit that landed and answered with an error is a commit", async () => {
    const { pipeline, starts } = createPipeline()
    const host = await createHost(pipeline)
    await queueRun(host)

    let lost = false
    const beginWrite = host.lakeStorage.beginWrite.bind(host.lakeStorage)
    host.lakeStorage.beginWrite = async (input) => {
      const session = await beginWrite(input)
      if (input.dataset.id !== cleaned.id) return session

      const commit = session.commit.bind(session)
      session.commit = async (commitInput) => {
        const committed = await commit(commitInput)
        if (lost) return committed

        lost = true
        throw new Error("connection lost during COMMIT")
      }
      return session
    }

    await runWorkerUntil(host, () => runEnded(host))

    expect(await runStatus(host)).toBe("succeeded")
    expect(starts).toEqual({ clean: 1, publish: 1 })
    expect(await readRows(host, cleaned.id)).toHaveLength(2)
  })

  // Check `givenUp` before the lookup in `runStep` to watch this commit end up `failed`.
  test("a run out of attempts still records the step that landed, and starts no other", async () => {
    const { pipeline, starts } = createPipeline()
    const host = await createHost(pipeline)
    await queueRun(host)

    const died = dieAfterCommitTo(host, cleaned.id)
    const dead = new PipelineWorker(host)
    await dead.start()
    await died.reached

    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    for (let crashes = 1; crashes <= 4; crashes += 1) await crash(host)

    await runWorkerUntil(host, async () => (await runStatus(host)) !== "running")
    setSystemTime()

    expect(await runStatus(host)).toBe("failed")
    expect(starts).toEqual({ clean: 1, publish: 0 })
    expect(await readRows(host, cleaned.id)).toHaveLength(2)

    const { steps } = await readSteps(host)
    expect(steps).toMatchObject([{ stepId: "clean", status: "succeeded" }])

    died.open()
    await dead.stop()
  })

  /** Stops a run inside its `publish` step, which is where the next deploy finds it. */
  async function stopInPublish(host: SixbHost, gate: RecoveryGate) {
    await queueRun(host)

    const stopped = new PipelineWorker(host)
    await stopped.start()
    await gate.reached
    await stopped.stop()

    gate.open()
  }

  // Key recorded steps by step run id, as it was, to watch `clean` append its rows a second time.
  test("a deploy that inserts a step does not run a committed step again", async () => {
    const gate = new RecoveryGate()
    const before = createPipeline(gate)
    const host = await createHost(before.pipeline)
    await stopInPublish(host, gate)

    const audit = definePipelineStep("audit")
      .inputs({ raw })
      .output(audited, { mode: "snapshot" })
      .run(async ({ inputs, output }) => {
        await output.writeRows(inputs.raw.readRows())
      })
    const [clean, publish] = before.pipeline.graph.nodes.map((node) => node.step)
    const deployed = createDeployedHost(
      host,
      definePipeline("customers").then(audit).then(clean!).then(publish!)
    )

    await runWorkerUntil(deployed, async () => (await runStatus(deployed)) !== "running")

    expect(await runStatus(deployed)).toBe("succeeded")
    expect(before.starts.clean).toBe(1)
    expect(await readRows(deployed, cleaned.id)).toHaveLength(2)

    const { steps } = await readSteps(deployed)
    expect(steps.map(({ stepId, status }) => `${stepId} ${status}`).sort()).toEqual([
      "audit succeeded",
      "clean succeeded",
      "publish succeeded",
    ])
  })

  // Drop `cancelStepsNoLongerDefined` to watch a succeeded run keep a step running for good.
  test("a deploy that removes a step leaves it cancelled, not running", async () => {
    const gate = new RecoveryGate()
    const before = createPipeline(gate)
    const host = await createHost(before.pipeline)
    await stopInPublish(host, gate)

    const [clean] = before.pipeline.graph.nodes.map((node) => node.step)
    const deployed = createDeployedHost(host, definePipeline("customers").then(clean!))

    await runWorkerUntil(deployed, async () => (await runStatus(deployed)) !== "running")

    expect(await runStatus(deployed)).toBe("succeeded")

    const { steps } = await readSteps(deployed)
    expect(steps).toMatchObject([
      { stepId: "clean", status: "succeeded" },
      { stepId: "publish", status: "cancelled" },
    ])

    // It stood second in the pipeline that started it, and no longer has a place in this one.
    const ended = await deployed.events.read({ types: ["pipeline.run.step.finished"] })
    expect(ended.at(-1)?.payload).toMatchObject({
      stepId: "publish",
      stepIndex: 1,
      totalSteps: 2,
      status: "cancelled",
    })
  })

  // Run every step of a resumed run to watch the first one append its rows twice.
  test("resumes at the first step that did not commit", async () => {
    const gate = new RecoveryGate()
    const { pipeline, starts } = createPipeline(gate)
    const host = await createHost(pipeline)
    await queueRun(host)

    const dead = new PipelineWorker(host)
    await dead.start()
    await gate.reached

    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    await runWorkerUntil(host, async () => (await runStatus(host)) === "succeeded")
    setSystemTime()

    expect(starts).toEqual({ clean: 1, publish: 2 })
    expect(await readRows(host, cleaned.id)).toHaveLength(2)
    expect(await readRows(host, published.id)).toHaveLength(2)

    const run = await host.storage.pipelineRuns!.getById({ projectId, id: runId })
    expect(run?.output?.datasetId).toBe(published.id)
    expect(run?.attempt).toBe(2)

    await dead.stop()
  })

  test("a step that loses the output guard to the commit it was redoing records that commit", async () => {
    const zombie = new RecoveryGate()
    const redo = new RecoveryGate()
    let attempts = 0
    const clean = definePipelineStep("clean")
      .inputs({ raw })
      .output(cleaned, { mode: "append" })
      .run(async ({ inputs, output }) => {
        attempts += 1
        await output.writeRows(inputs.raw.readRows())
        if (attempts > 1) await redo.wait()
      })
    const host = await createHost(definePipeline("customers").then(clean))
    await queueRun(host)

    // The first execution passed its fence, and sleeps right before its commit.
    const beginWrite = host.lakeStorage.beginWrite.bind(host.lakeStorage)
    host.lakeStorage.beginWrite = async (input) => {
      const session = await beginWrite(input)
      const commit = session.commit.bind(session)
      session.commit = async (commitInput) => {
        await zombie.wait()
        return commit(commitInput)
      }
      return session
    }

    const dead = new WatchedPipelineWorker(host)
    await dead.start()
    await zombie.reached

    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    const second = new PipelineWorker(host)
    await second.start()
    await redo.reached

    // It wakes up and commits before the redo does.
    zombie.open()
    await dead.ended
    expect(await readRows(host, cleaned.id)).toHaveLength(2)

    redo.open()
    await waitFor(async () => (await runStatus(host)) === "succeeded")
    setSystemTime()

    expect(await readRows(host, cleaned.id)).toHaveLength(2)

    await second.stop()
    await dead.stop()
  })

  test("ends a run whose step failed before the crash, without running that step again", async () => {
    const { pipeline, starts } = createPipeline()
    const host = await createHost(pipeline)
    await queueRun(host)

    const pipelineRuns = host.storage.pipelineRuns!
    await crash(host, async (executionToken) => {
      await pipelineRuns.startStep({
        projectId,
        id: `${runId}:step:1:clean`,
        executionToken,
        pipelineRunId: runId,
        pipelineId: "customers",
        stepId: "clean",
        datasetId: cleaned.id,
        mode: "append",
        inputs: [],
      })
      await pipelineRuns.finishStep({
        projectId,
        id: `${runId}:step:1:clean`,
        executionToken,
        status: "failed",
        error: {
          code: "pipeline.step_failed",
          message: "The source was refused.",
          retryable: false,
          at: "2026-11-07T00:00:00.000Z",
        },
      })
    })

    await runWorkerUntil(host, async () => (await runStatus(host)) !== "running")

    expect(await runStatus(host)).toBe("failed")
    expect(starts).toEqual({ clean: 0, publish: 0 })
  })

  // Reproduce: end the steps with `finishStep` in `failRunningSteps`; nothing tells that this one did.
  test("a run given up on is failed, with the step it left running", async () => {
    const { pipeline } = createPipeline()
    const host = await createHost(pipeline)
    await queueRun(host)

    const pipelineRuns = host.storage.pipelineRuns!
    for (let crashes = 1; crashes <= 4; crashes += 1) await crash(host)
    // The fifth dies with its step running.
    await crash(host, async (executionToken) => {
      await pipelineRuns.startStep({
        projectId,
        id: `${runId}:step:1:clean`,
        executionToken,
        pipelineRunId: runId,
        pipelineId: "customers",
        stepId: "clean",
        datasetId: cleaned.id,
        mode: "append",
        inputs: [],
      })
    })

    await runWorkerUntil(host, async () => (await runStatus(host)) === "failed")

    const ended = await host.events.read({
      types: ["pipeline.run.step.finished", "pipeline.run.finished"],
    })
    expect(ended).toMatchObject([
      { payload: { runId, stepId: "clean", stepIndex: 0, totalSteps: 2, status: "failed" } },
      { payload: { runId, status: "failed" } },
    ])
    expect((await readSteps(host)).steps).toMatchObject([{ stepId: "clean", status: "failed" }])
  })
})
