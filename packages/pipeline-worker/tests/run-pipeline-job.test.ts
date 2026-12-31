import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import type {
  DatasetDefinition,
  DatasetRow,
  LakeStorage,
  LakeStorageWithSql,
  PipelineDefinition,
} from "@sixb/core"
import {
  col,
  defineDataset,
  defineMarking,
  definePipeline,
  definePipelineStep,
  InMemoryLakeStorage,
  InMemoryStorage,
} from "@sixb/core"
import type {
  DatasetWriteMode,
  ExecuteSqlTransformInput,
  LakeSqlTransformCapabilities,
} from "@sixb/core/lake-storage"
import { claimTestRun, dieLogging, readLoggedEvents, replaceRunWrites } from "@sixb/core/testing"
import { runPipelineJob as runPipelineJobWithDurableRun } from "../src/run-pipeline-job"
import type { PipelineWorkerContext, RunPipelineJobInput } from "../src/types"

const rawCustomersDataset = defineDataset("raw.customers", {
  schema: [col("id", "string"), col("name", "string"), col("email", "string", { nullable: true })],
})

const customersDataset = defineDataset("customers", {
  schema: [col("id", "string"), col("name", "string")],
})

const customerStatsDataset = defineDataset("customer_stats", {
  schema: [col("metric", "string"), col("value", "int64")],
})

/** The worker's context over a whole in-memory storage, which the tests queue runs in. */
type TestRuntime = PipelineWorkerContext & { readonly storage: InMemoryStorage }

function createRuntime(options: {
  readonly pipelines?: readonly PipelineDefinition[]
  readonly datasets?: readonly DatasetDefinition[]
  readonly lakeStorage?: LakeStorage
  readonly storage?: InMemoryStorage
}): TestRuntime {
  const storage = options.storage ?? new InMemoryStorage()
  const pipelinesById = new Map(
    (options.pipelines ?? []).map((pipeline) => [pipeline.id, pipeline])
  )
  const datasetsById = new Map((options.datasets ?? []).map((dataset) => [dataset.id, dataset]))

  return {
    id: "project-1",
    storage,
    pipelineRunsStorage: storage.pipelineRuns,
    lakeStorage: options.lakeStorage ?? new InMemoryLakeStorage(),
    pipelines: {
      getById(pipelineId) {
        return pipelinesById.get(pipelineId) ?? null
      },
    },
    datasets: {
      getById(datasetId) {
        return datasetsById.get(datasetId) ?? null
      },
    },
  }
}

interface TestPipelineJob {
  readonly id: string
  readonly pipelineId: string
}

type TestRunPipelineJobInput = Omit<RunPipelineJobInput, "claim" | "correlationId" | "runtime"> & {
  readonly runtime: TestRuntime
  readonly job: TestPipelineJob
}

async function queueTestPipelineRun(runtime: TestRuntime, job: TestPipelineJob) {
  const existing = await runtime.pipelineRunsStorage.getById({
    projectId: runtime.id,
    id: job.id,
  })
  if (existing) return existing

  const executionId = `exec:${job.id}`
  await runtime.storage.executions.create({
    id: executionId,
    projectId: runtime.id,
    executor: { type: "primitive", kind: "pipeline", runId: job.id },
    source: { type: "schedule", eventId: `event:${job.id}` },
    correlationId: `correlation:${job.id}`,
    authorizationRef: {
      type: "trustedPrimitive",
      primitive: { kind: "pipeline", id: job.pipelineId, runId: job.id },
    },
  })
  return runtime.pipelineRunsStorage.queue({
    id: job.id,
    projectId: runtime.id,
    executionId,
    pipelineId: job.pipelineId,
  })
}

async function runPipelineJob(input: TestRunPipelineJobInput) {
  const { job, ...options } = input
  const run = await queueTestPipelineRun(input.runtime, job)
  const claim = await claimTestRun(input.runtime.pipelineRunsStorage, run)
  return runPipelineJobWithDurableRun({ ...options, claim, correlationId: `correlation:${run.id}` })
}

async function seedDatasetVersion(
  lakeStorage: InMemoryLakeStorage,
  dataset: DatasetDefinition,
  rows: readonly DatasetRow[],
  mode: DatasetWriteMode = "snapshot"
) {
  await lakeStorage.createDataset(dataset)
  const write = await lakeStorage.beginWrite({ dataset, mode })
  await write.writeRows(rows)
  return write.commit({ commitMessage: `seed ${dataset.id}` })
}

async function collectRows(rows: AsyncIterable<DatasetRow>): Promise<DatasetRow[]> {
  const result: DatasetRow[] = []
  for await (const row of rows) {
    result.push(row)
  }
  return result
}

const ALL_SQL_CAPABILITIES: LakeSqlTransformCapabilities = {
  preview: true,
  supportsAppend: true,
  supportsSnapshot: true,
}

class SqlTransformLakeStorage extends InMemoryLakeStorage implements LakeStorageWithSql<"duckdb"> {
  readonly executeCalls: ExecuteSqlTransformInput<"duckdb">[] = []
  readonly sql: LakeStorageWithSql<"duckdb">["sql"]

  constructor(capabilities: LakeSqlTransformCapabilities = ALL_SQL_CAPABILITIES) {
    super()
    this.sql = { ...this.sqlBase, capabilities }
  }

  private readonly sqlBase = {
    dialect: "duckdb" as const,
    capabilities: ALL_SQL_CAPABILITIES,
    preview: async function* (): AsyncIterable<DatasetRow> {},
    execute: async (input: ExecuteSqlTransformInput<"duckdb">) => {
      this.executeCalls.push(input)

      const write = await this.beginWrite({
        dataset: input.target,
        mode: input.mode,
        producer: input.producer,
        inputs: Object.values(input.sources)
          .filter((source): source is typeof source & { versionId: string } =>
            Boolean(source.versionId)
          )
          .map((source) => ({
            datasetId: source.dataset.id,
            versionId: source.versionId,
          })),
      })
      await write.writeRows([{ metric: "sql_rows", value: 1 }])
      return write.commit({
        commitMessage: input.commitMessage,
        expectedLatestVersionId: input.expectedLatestVersionId,
      })
    },
  }
}

afterEach(() => {
  setSystemTime()
})

/** What the log says of how the project's runs ended. */
async function finishedEvents(storage: InMemoryStorage) {
  const events = await readLoggedEvents(storage, "project-1")
  return events.filter((event) => event.type === "pipeline.run.finished")
}

/** What the log says of a run that ended, its process having died once logging `diesLogging`. */
async function history(diesLogging?: string): Promise<readonly string[]> {
  const storage = new InMemoryStorage()
  const lakeStorage = new InMemoryLakeStorage()
  await seedDatasetVersion(lakeStorage, rawCustomersDataset, [{ id: "cust_1", name: "Ada" }])
  const pipeline = definePipeline("customers").then(
    definePipelineStep("clean-customers")
      .inputs({ rawCustomers: rawCustomersDataset })
      .output(customersDataset)
      .run(async ({ output }) => {
        await output.writeRows([{ id: "cust_1", name: "Ada" }])
      })
  )
  const runtime = createRuntime({
    pipelines: [pipeline],
    datasets: [rawCustomersDataset, customersDataset],
    lakeStorage,
    storage,
  })
  const first = diesLogging === undefined ? null : dieLogging(storage, diesLogging)

  await runPipelineJob({ runtime, job: { id: "run_1", pipelineId: pipeline.id } }).catch(() => {})
  if (first) {
    expect(first.died).toBe(true)
    first.revive()

    // Past the lease of the process that died.
    setSystemTime(Date.now() + 120_000)
    await runPipelineJob({ runtime, job: { id: "run_1", pipelineId: pipeline.id } })
  }

  return (await readLoggedEvents(storage, "project-1")).map((event) => event.type)
}

describe("runPipelineJob", () => {
  // Removal proof: log the events in `writeRun` once its transaction committed, or say
  // `pipeline.run.started` only for a claim that starts the run.
  test.each([
    "pipeline.run.started",
    "pipeline.run.step.started",
    "pipeline.run.step.finished",
    "dataset.version.committed",
    "pipeline.run.finished",
  ])("says all that happened once, whoever dies logging %s", async (type) => {
    const undisturbed = await history()
    expect(undisturbed).toContain(type)

    expect(await history(type)).toEqual(undisturbed)
  })

  // Removal proof: append `pipeline.run.started` inside the `try` of `runPipelineJob`; the run
  // ends `failed`.
  test("leaves the run to the next claim when storage fails to log its start", async () => {
    const storage = new InMemoryStorage()
    const lakeStorage = new InMemoryLakeStorage()
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [{ id: "cust_1", name: "Ada" }])
    const pipeline = definePipeline("customers").then(
      definePipelineStep("clean-customers")
        .inputs({ rawCustomers: rawCustomersDataset })
        .output(customersDataset)
        .run(async ({ output }) => {
          await output.writeRows([{ id: "cust_1", name: "Ada" }])
        })
    )
    const runtime = createRuntime({
      pipelines: [pipeline],
      datasets: [rawCustomersDataset, customersDataset],
      lakeStorage,
      storage,
    })

    // A transaction logs through here too, on its own storage.
    const hiccup = new Error("storage unavailable")
    const { events } = storage
    const append: typeof events.append = Object.getPrototypeOf(events).append
    events.append = async function (this: typeof events, input) {
      if (input.events.some((event) => event.type === "pipeline.run.started")) throw hiccup
      return append.call(this, input)
    }

    const job = { id: "run_start_not_logged", pipelineId: pipeline.id }
    const error = await runPipelineJob({ runtime, job }).catch((caught: unknown) => caught)

    expect(error).toBe(hiccup)
    const run = await storage.pipelineRuns.getById({ projectId: runtime.id, id: job.id })
    expect(run).toMatchObject({ status: "running" })
    expect(run?.error).toBeUndefined()
  })

  test("fails clearly when the pipeline is missing", async () => {
    const runtime = createRuntime({})

    await expect(
      runPipelineJob({
        runtime,
        job: {
          id: "run_1",
          pipelineId: "missing",
        },
      })
    ).rejects.toMatchObject({
      code: "internal.unexpected",
      retryable: false,
      message: "[SixbPipelineWorker] Unknown pipeline 'missing'.",
      details: { pipelineId: "missing", runId: "run_1" },
    })
  })

  test("keeps step finalization failures out of the step-failed vocabulary", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [{ id: "cust_1", name: "Ada" }])
    const step = definePipelineStep("clean-customers")
      .inputs({ rawCustomers: rawCustomersDataset })
      .output(customersDataset)
      .run(async ({ inputs, output }) => {
        await output.writeRows(inputs.rawCustomers.readRows({ columns: ["id", "name"] }))
      })
    const pipeline = definePipeline("customers").then(step)
    const storage = new InMemoryStorage()
    const pipelineRunsStorage = storage.pipelineRuns
    const finishCause = new Error("step finish unavailable")
    replaceRunWrites(storage, "pipelineRuns", (runs) => ({
      finishStep: async (input) => {
        if (input.status === "succeeded") throw finishCause
        return runs.finishStep(input)
      },
    }))
    const runtime = createRuntime({
      pipelines: [pipeline],
      datasets: [rawCustomersDataset, customersDataset],
      lakeStorage,
      storage,
    })

    const error = await runPipelineJob({
      runtime,
      job: { id: "run_step_finish_failed", pipelineId: pipeline.id },
    }).catch((caught: unknown) => caught)

    // The dataset version is already durable: the run stays open for the next claim to find it.
    expect(error).toMatchObject({
      name: "CommitNotRecordedError",
      cause: finishCause,
      message: expect.stringContaining(
        String((await lakeStorage.getLatestVersion(customersDataset.id))?.versionId)
      ),
    })

    const run = await pipelineRunsStorage.getById({
      projectId: runtime.id,
      id: "run_step_finish_failed",
    })
    expect(run).toMatchObject({ status: "running" })
    expect(run?.error).toBeUndefined()
  })

  // Drop the `findUnreadyInputs` check from `runPipelineJob` to watch this run fail for good, as
  // a pipeline triggered before its other input's first sync did.
  test("ends a run whose input has no version yet before its first step, without failing", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    const cleanStep = definePipelineStep("clean-customers")
      .inputs({ rawCustomers: rawCustomersDataset })
      .output(customersDataset)
      .run(async ({ inputs, output }) => {
        await output.writeRows(inputs.rawCustomers.readRows({ columns: ["id", "name"] }))
      })
    // Its input is the first step's output: ready once that step ran, whatever the lake holds now.
    const countStep = definePipelineStep("count-customers")
      .inputs({ customers: customersDataset })
      .output(customerStatsDataset)
      .run(async ({ inputs, output }) => {
        let count = 0
        for await (const _row of inputs.customers.readRows()) count += 1
        await output.writeRows([{ metric: "customers", value: count }])
      })
    const pipeline = definePipeline("customers").then(cleanStep).then(countStep)
    const storage = new InMemoryStorage()
    const pipelineRunsStorage = storage.pipelineRuns
    const runtime = createRuntime({
      pipelines: [pipeline],
      datasets: [rawCustomersDataset, customersDataset, customerStatsDataset],
      lakeStorage,
      storage,
    })
    const failed: unknown[] = []

    const notReady = await runPipelineJob({
      runtime,
      job: { id: "run_before_input", pipelineId: "customers" },
      onRunFailed: (error) => failed.push(error),
    })

    expect(notReady.run).toMatchObject({
      status: "cancelled",
      error: {
        code: "pipeline.inputs_not_ready",
        message:
          "The pipeline did not run: an input has no committed version yet. Dataset 'raw.customers' (input 'rawCustomers' of step 'clean-customers') has no committed version yet.",
        retryable: false,
        details: {
          pipelineId: "customers",
          runId: "run_before_input",
          datasetIds: ["raw.customers"],
        },
      },
    })
    expect(failed).toEqual([])
    expect(await finishedEvents(storage)).toMatchObject([{ payload: { status: "cancelled" } }])
    const { steps } = await pipelineRunsStorage.listSteps({
      projectId: runtime.id,
      pipelineRunId: "run_before_input",
    })
    expect(steps).toEqual([])
    expect(await lakeStorage.getLatestVersion(customersDataset.id)).toBeNull()

    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [{ id: "cust_1", name: "Ada" }])
    const ready = await runPipelineJob({
      runtime,
      job: { id: "run_after_input", pipelineId: "customers" },
    })

    expect(ready.run.status).toBe("succeeded")
    expect(await collectRows(lakeStorage.readRows({ datasetId: customerStatsDataset.id }))).toEqual(
      [{ metric: "customers", value: 1 }]
    )
  })

  test("names the committed version and notifies nothing when the run cannot be finished", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [{ id: "cust_1", name: "Ada" }])
    const cleanStep = definePipelineStep("clean-customers")
      .inputs({ rawCustomers: rawCustomersDataset })
      .output(customersDataset)
      .run(async ({ inputs, output }) => {
        await output.writeRows(inputs.rawCustomers.readRows({ columns: ["id", "name"] }))
      })
    const storage = new InMemoryStorage()
    const pipelineRunsStorage = storage.pipelineRuns
    replaceRunWrites(storage, "pipelineRuns", () => ({
      finish: async () => {
        throw new Error("pipeline run storage unavailable")
      },
    }))
    const runtime = createRuntime({
      pipelines: [definePipeline("customers").then(cleanStep)],
      datasets: [rawCustomersDataset, customersDataset],
      lakeStorage,
      storage,
    })

    const error = await runPipelineJob({
      runtime,
      job: { id: "run_finish_rejected", pipelineId: "customers" },
    }).catch((caught: unknown) => caught)

    expect(error).toMatchObject({
      name: "CommitNotRecordedError",
      cause: new Error("pipeline run storage unavailable"),
      message: expect.stringContaining(
        String((await lakeStorage.getLatestVersion(customersDataset.id))?.versionId)
      ),
    })
    expect(await finishedEvents(storage)).toEqual([])
    expect(
      await pipelineRunsStorage.getById({ projectId: runtime.id, id: "run_finish_rejected" })
    ).toMatchObject({ status: "running" })
  })

  test("runs a JS step with pinned input readers and commits one output version", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    const seededVersion = await seedDatasetVersion(lakeStorage, rawCustomersDataset, [
      { id: "cust_1", name: "Ada", email: "ada@example.com" },
      { id: "cust_2", name: "Grace", email: "grace@example.com" },
    ])

    let seenInputVersionId: string | undefined
    const cleanStep = definePipelineStep("clean-customers")
      .inputs({ rawCustomers: rawCustomersDataset })
      .output(customersDataset)
      .run(async ({ inputs, output }) => {
        seenInputVersionId = inputs.rawCustomers.version.versionId

        await seedDatasetVersion(lakeStorage, rawCustomersDataset, [
          { id: "cust_3", name: "Katherine", email: "katherine@example.com" },
        ])

        const rows: DatasetRow[] = []
        for await (const row of inputs.rawCustomers.readRows({ columns: ["id", "name"] })) {
          rows.push(row)
        }

        await output.writeRows(rows)
      })
    const pipeline = definePipeline("customers").then(cleanStep)
    const storage = new InMemoryStorage()
    const pipelineRunsStorage = storage.pipelineRuns
    const runtime = createRuntime({
      pipelines: [pipeline],
      datasets: [rawCustomersDataset, customersDataset],
      lakeStorage,
      storage,
    })

    const result = await runPipelineJob({
      runtime,
      job: {
        id: "run_clean",
        pipelineId: "customers",
      },
    })

    expect(seenInputVersionId).toBe(seededVersion.versionId)
    expect(result.version?.datasetId).toBe("customers")
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0]?.run.rowsWritten).toBe(2)
    expect(result.steps[0]?.run.inputs).toEqual([
      {
        datasetId: "raw.customers",
        versionId: seededVersion.versionId,
      },
    ])
    expect(result.version?.inputs).toEqual([
      {
        datasetId: "raw.customers",
        versionId: seededVersion.versionId,
      },
    ])
    expect(result.version?.producer).toEqual({
      kind: "pipeline",
      id: "customers",
      runId: "run_clean",
      stepId: "clean-customers",
    })
    // Every column of the output depends on every column the step reads.
    expect(result.version?.lineage).toEqual({
      rows: [
        { datasetId: "raw.customers", column: "email" },
        { datasetId: "raw.customers", column: "id" },
        { datasetId: "raw.customers", column: "name" },
      ],
      columns: { id: [], name: [] },
    })

    const rows = await collectRows(lakeStorage.readRows({ datasetId: "customers" }))
    expect(rows).toEqual([
      { id: "cust_1", name: "Ada" },
      { id: "cust_2", name: "Grace" },
    ])

    const run = await pipelineRunsStorage.getById({
      projectId: runtime.id,
      id: "run_clean",
    })
    expect(run).toMatchObject({
      status: "succeeded",
      output: {
        datasetId: "customers",
        versionId: result.version?.versionId,
      },
    })
    expect(await finishedEvents(storage)).toMatchObject([
      { payload: { runId: run?.id, status: run?.status } },
    ])

    const stepRuns = await pipelineRunsStorage.listSteps({
      projectId: runtime.id,
      pipelineRunId: "run_clean",
    })
    expect(stepRuns.steps[0]).toMatchObject({
      stepId: "clean-customers",
      datasetId: "customers",
      status: "succeeded",
      rowsWritten: 2,
      output: {
        datasetId: "customers",
        versionId: result.version?.versionId,
      },
    })
  })

  test("reads only the picked columns of an input and records only those", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [
      { id: "cust_1", name: "Ada", email: "ada@example.com" },
    ])

    const picked = rawCustomersDataset.pick("name", "id")
    let seenDataset: DatasetDefinition | undefined
    const seenRows: DatasetRow[][] = []
    const cleanStep = definePipelineStep("clean-customers")
      .inputs({ rawCustomers: picked })
      .output(customersDataset)
      .run(async ({ inputs, output }) => {
        const { rawCustomers } = inputs
        seenDataset = rawCustomers.dataset

        seenRows.push(await collectRows(rawCustomers.readRows()))
        seenRows.push(await collectRows(rawCustomers.readRows({ columns: [] })))
        seenRows.push(await collectRows(rawCustomers.readRows({ columns: ["id"] })))

        await output.writeRows(rawCustomers.readRows())
      })
    const runtime = createRuntime({
      pipelines: [definePipeline("customers").then(cleanStep)],
      datasets: [rawCustomersDataset, customersDataset],
      lakeStorage,
    })

    const result = await runPipelineJob({
      runtime,
      job: { id: "run_pick", pipelineId: "customers" },
    })

    expect(seenDataset).toEqual(picked)
    expect(seenRows).toEqual([
      [{ name: "Ada", id: "cust_1" }],
      [{ name: "Ada", id: "cust_1" }],
      [{ id: "cust_1" }],
    ])
    expect(result.version?.lineage).toEqual({
      rows: [
        { datasetId: "raw.customers", column: "id" },
        { datasetId: "raw.customers", column: "name" },
      ],
      columns: { id: [], name: [] },
    })
  })

  // Reproduce: let `readPickedColumns` return what is requested; the step then commits `email`.
  test("fails a step that reads a column its pick leaves out", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [
      { id: "cust_1", name: "Ada", email: "ada@example.com" },
    ])
    const cleanStep = definePipelineStep("clean-customers")
      .inputs({ rawCustomers: rawCustomersDataset.pick("id", "name") })
      .output(customersDataset)
      .run(async ({ inputs, output }) => {
        await output.writeRows(inputs.rawCustomers.readRows({ columns: ["id", "email"] }))
      })
    const runtime = createRuntime({
      pipelines: [definePipeline("customers").then(cleanStep)],
      datasets: [rawCustomersDataset, customersDataset],
      lakeStorage,
    })

    await expect(
      runPipelineJob({ runtime, job: { id: "run_unpicked", pipelineId: "customers" } })
    ).rejects.toThrow(
      "[SixbPipelineWorker] Pipeline 'customers' step 'clean-customers' input 'rawCustomers' reads column 'email', which its pick leaves out. Add 'email' to the pick to read it."
    )
    expect(await lakeStorage.getLatestVersion(customersDataset.id)).toBeNull()
  })

  test("writes a marked output without storing its markings", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [{ id: "cust_1", name: "Ada" }])
    const scoredDataset = defineDataset("customer_scores", {
      schema: [
        col("id", "string"),
        col("risk", "float64", { markings: [defineMarking("financial")] }),
      ],
    })
    const scoreStep = definePipelineStep("score-customers")
      .inputs({ rawCustomers: rawCustomersDataset })
      .output(scoredDataset)
      .run(async ({ output }) => {
        await output.writeRows([{ id: "cust_1", risk: 0.4 }])
      })
    const runtime = createRuntime({
      pipelines: [definePipeline("scores").then(scoreStep)],
      datasets: [rawCustomersDataset, scoredDataset],
      lakeStorage,
    })

    const result = await runPipelineJob({ runtime, job: { id: "run_score", pipelineId: "scores" } })

    // Markings are enforced from the registered definition, never from the lake.
    const stored = await lakeStorage.getDataset(scoredDataset.id)
    expect(stored?.schema.columns).toEqual([
      { name: "id", type: "string" },
      { name: "risk", type: "float64" },
    ])
    expect(result.version?.schema.columns).toEqual(stored?.schema.columns)
  })

  test("runs multiple JS steps in order and lets downstream steps read upstream outputs", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [
      { id: "cust_1", name: "Ada" },
      { id: "cust_2", name: "Grace" },
      { id: "cust_3", name: "Katherine" },
    ])

    const cleanStep = definePipelineStep("clean-customers")
      .inputs({ rawCustomers: rawCustomersDataset })
      .output(customersDataset)
      .run(async ({ inputs, output }) => {
        const rows: DatasetRow[] = []
        for await (const row of inputs.rawCustomers.readRows({ columns: ["id", "name"] })) {
          rows.push(row)
        }
        await output.writeRows(rows)
      })
    const statsStep = definePipelineStep("customer-stats")
      .inputs({ customers: customersDataset })
      .output(customerStatsDataset)
      .run(async ({ inputs, output }) => {
        let count = 0
        for await (const _row of inputs.customers.readRows()) {
          count += 1
        }
        await output.writeRows([{ metric: "customer_count", value: count }])
      })
    const pipeline = definePipeline("customers").then(cleanStep).then(statsStep)
    const runtime = createRuntime({
      pipelines: [pipeline],
      datasets: [rawCustomersDataset, customersDataset, customerStatsDataset],
      lakeStorage,
    })

    const result = await runPipelineJob({
      runtime,
      job: {
        id: "run_multistep",
        pipelineId: "customers",
      },
    })

    expect(result.steps.map((step) => step.run.stepId)).toEqual([
      "clean-customers",
      "customer-stats",
    ])
    expect(result.version?.datasetId).toBe("customer_stats")

    const statsRows = await collectRows(lakeStorage.readRows({ datasetId: "customer_stats" }))
    expect(statsRows).toEqual([{ metric: "customer_count", value: 3 }])
  })

  test("marks the active step and pipeline failed when a later step throws", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [{ id: "cust_1", name: "Ada" }])

    const cleanStep = definePipelineStep("clean-customers")
      .inputs({ rawCustomers: rawCustomersDataset })
      .output(customersDataset)
      .run(async ({ inputs, output }) => {
        await output.writeRows(inputs.rawCustomers.readRows({ columns: ["id", "name"] }))
      })
    const failingStep = definePipelineStep("customer-stats")
      .inputs({ customers: customersDataset })
      .output(customerStatsDataset)
      .run(() => {
        throw new Error("stats exploded")
      })
    const pipeline = definePipeline("customers").then(cleanStep).then(failingStep)
    const storage = new InMemoryStorage()
    const pipelineRunsStorage = storage.pipelineRuns
    const runtime = createRuntime({
      pipelines: [pipeline],
      datasets: [rawCustomersDataset, customersDataset, customerStatsDataset],
      lakeStorage,
      storage,
    })

    await expect(
      runPipelineJob({
        runtime,
        job: {
          id: "run_failure",
          pipelineId: "customers",
        },
      })
    ).rejects.toThrow("stats exploded")

    const run = await pipelineRunsStorage.getById({
      projectId: runtime.id,
      id: "run_failure",
    })
    expect(run?.status).toBe("failed")
    expect(run?.output).toBeUndefined()
    expect(await finishedEvents(storage)).toMatchObject([
      { payload: { runId: run?.id, status: run?.status } },
    ])

    const stepRuns = await pipelineRunsStorage.listSteps({
      projectId: runtime.id,
      pipelineRunId: "run_failure",
      order: "asc",
    })
    expect(stepRuns.steps.map((step) => step.status)).toEqual(["succeeded", "failed"])
    expect(run?.error).toMatchObject({
      code: "pipeline.step_failed",
      retryable: false,
      details: {
        pipelineId: "customers",
        pipelineRunId: "run_failure",
        stepId: "customer-stats",
        stepRunId: "run_failure:step:2:customer-stats",
      },
    })
    expect(stepRuns.steps[1]?.error).toMatchObject({
      code: "pipeline.step_failed",
      retryable: false,
      details: {
        pipelineId: "customers",
        pipelineRunId: "run_failure",
        stepId: "customer-stats",
        stepRunId: "run_failure:step:2:customer-stats",
      },
    })
    expect(stepRuns.steps[1]?.error?.message).toBe("Pipeline step execution failed.")

    const committedRows = await collectRows(lakeStorage.readRows({ datasetId: "customers" }))
    expect(committedRows).toEqual([{ id: "cust_1", name: "Ada" }])
  })

  test("refuses a write mode the SQL executor declares it cannot do", async () => {
    // `LakeSqlExecutor.capabilities` is a required field on the contract that nothing read.
    // A provider declaring `supportsAppend: false` was asked to be honest and then ignored,
    // so the step reached `execute()` and failed in whatever words that provider used.
    const lakeStorage = new SqlTransformLakeStorage({
      preview: true,
      supportsAppend: false,
      supportsSnapshot: true,
    })
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [{ id: "cust_1", name: "Ada" }])
    await lakeStorage.createDataset(customerStatsDataset)

    const statsStep = definePipelineStep("customer-stats")
      .inputs({ rawCustomers: rawCustomersDataset })
      .output(customerStatsDataset, { mode: "append" })
      .sql(({ rawCustomers }) => `select count(*) as value from ${rawCustomers}`)
    const runtime = createRuntime({
      pipelines: [definePipeline("customers").then(statsStep)],
      datasets: [rawCustomersDataset, customerStatsDataset],
      lakeStorage,
    })

    await expect(
      runPipelineJob({ runtime, job: { id: "run_sql", pipelineId: "customers" } })
    ).rejects.toMatchObject({
      code: "internal.unexpected",
      retryable: false,
      message:
        "[SixbPipelineWorker] Pipeline 'customers' step 'customer-stats' writes in 'append' mode, which the duckdb SQL executor does not support.",
      details: {
        pipelineId: "customers",
        pipelineRunId: "run_sql",
        stepId: "customer-stats",
        datasetId: "customer_stats",
      },
    })
    // Refused before the provider was asked to do it, so nothing was written or committed.
    expect(lakeStorage.executeCalls).toHaveLength(0)
  })

  test("ends a SQL step's query once the job is aborted", async () => {
    // Red check: in executeSqlStep, leave `signal` out of `sql.execute`; the query gets none.
    const lakeStorage = new SqlTransformLakeStorage()
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [
      { id: "cust_1", name: "Ada", email: "ada@example.com" },
    ])
    const controller = new AbortController()
    lakeStorage.sql.execute = async ({ signal }) => {
      controller.abort(new Error("run cancelled"))
      signal?.throwIfAborted()
      throw new Error("the query ran on")
    }
    const pipeline = definePipeline("customers").then(
      definePipelineStep("customer-stats")
        .inputs({ rawCustomers: rawCustomersDataset })
        .output(customerStatsDataset)
        .sql(({ rawCustomers }) => `select count(*) as value from ${rawCustomers}`)
    )
    const runtime = createRuntime({
      pipelines: [pipeline],
      datasets: [rawCustomersDataset, customerStatsDataset],
      lakeStorage,
    })

    const ended = await runPipelineJob({
      runtime,
      job: { id: "run_sql", pipelineId: "customers" },
      signal: controller.signal,
    }).catch((error: unknown) => error)

    expect(String(ended)).toContain("run cancelled")
  })

  test("executes SQL steps through lakeStorage.sql.execute with pinned sources", async () => {
    const lakeStorage = new SqlTransformLakeStorage()
    const seededVersion = await seedDatasetVersion(lakeStorage, rawCustomersDataset, [
      { id: "cust_1", name: "Ada", email: "ada@example.com" },
    ])
    const namesVersion = await seedDatasetVersion(lakeStorage, customersDataset, [
      { id: "cust_1", name: "Ada" },
    ])
    await lakeStorage.createDataset(customerStatsDataset)

    // A whole input passes no columns, exactly as before picks existed; a pick passes its own.
    const statsStep = definePipelineStep("customer-stats")
      .inputs({ rawCustomers: rawCustomersDataset, names: customersDataset.pick("name", "id") })
      .output(customerStatsDataset, { mode: "append" })
      .sql(({ rawCustomers, names }) => `select count(*) as value from ${rawCustomers}, ${names}`)
    const pipeline = definePipeline("customers").then(statsStep)
    const runtime = createRuntime({
      pipelines: [pipeline],
      datasets: [rawCustomersDataset, customersDataset, customerStatsDataset],
      lakeStorage,
    })

    const result = await runPipelineJob({
      runtime,
      job: {
        id: "run_sql",
        pipelineId: "customers",
      },
    })

    const pinnedInputs = [
      { datasetId: "raw.customers", versionId: seededVersion.versionId },
      { datasetId: "customers", versionId: namesVersion.versionId },
    ]
    expect(lakeStorage.executeCalls).toHaveLength(1)
    expect(lakeStorage.executeCalls[0]).toMatchObject({
      expectedLatestVersionId: null,
      target: customerStatsDataset,
      mode: "append",
      producer: {
        kind: "pipeline",
        id: "customers",
        runId: "run_sql",
        stepId: "customer-stats",
      },
      commitMessage: "pipeline customers step customer-stats run run_sql",
    })
    expect(lakeStorage.executeCalls[0]?.sources).toEqual({
      rawCustomers: { dataset: rawCustomersDataset, versionId: seededVersion.versionId },
      names: {
        dataset: customersDataset,
        versionId: namesVersion.versionId,
        columns: ["name", "id"],
      },
    })

    expect(result.version?.producer).toEqual({
      kind: "pipeline",
      id: "customers",
      runId: "run_sql",
      stepId: "customer-stats",
    })
    expect(result.version?.inputs).toEqual(pinnedInputs)
    expect(result.steps[0]?.run).toMatchObject({
      stepId: "customer-stats",
      datasetId: "customer_stats",
      status: "succeeded",
      rowsWritten: 1,
      inputs: pinnedInputs,
      output: {
        datasetId: "customer_stats",
        versionId: result.version?.versionId,
      },
    })
    // Removing the worker's output guard must fail these assertions.
    await runPipelineJob({ runtime, job: { id: "run_sql_second", pipelineId: "customers" } })
    expect(lakeStorage.executeCalls[1]?.expectedLatestVersionId).toBe(result.version?.versionId)
  })

  test("fails SQL steps clearly when lake storage has no SQL transform support", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    await seedDatasetVersion(lakeStorage, rawCustomersDataset, [{ id: "cust_1", name: "Ada" }])
    const storage = new InMemoryStorage()
    const pipelineRunsStorage = storage.pipelineRuns

    const statsStep = definePipelineStep("customer-stats")
      .inputs({ rawCustomers: rawCustomersDataset })
      .output(customerStatsDataset)
      .sql(({ rawCustomers }) => `select count(*) as value from ${rawCustomers}`)
    const pipeline = definePipeline("customers").then(statsStep)
    const runtime = createRuntime({
      pipelines: [pipeline],
      datasets: [rawCustomersDataset, customerStatsDataset],
      lakeStorage,
      storage,
    })

    await expect(
      runPipelineJob({
        runtime,
        job: {
          id: "run_sql_no_support",
          pipelineId: "customers",
        },
      })
    ).rejects.toMatchObject({
      code: "internal.unexpected",
      retryable: false,
      message:
        "[SixbPipelineWorker] Pipeline 'customers' step 'customer-stats' requires SQL transform support, but lake storage does not provide lakeStorage.sql.execute(...).",
      details: {
        pipelineId: "customers",
        pipelineRunId: "run_sql_no_support",
        stepId: "customer-stats",
        datasetId: "customer_stats",
      },
    })

    const run = await pipelineRunsStorage.getById({
      projectId: runtime.id,
      id: "run_sql_no_support",
    })
    expect(run?.status).toBe("failed")
    expect(run?.error).toMatchObject({
      code: "pipeline.step_failed",
      retryable: false,
      details: {
        pipelineId: "customers",
        pipelineRunId: "run_sql_no_support",
        stepId: "customer-stats",
        stepRunId: "run_sql_no_support:step:1:customer-stats",
      },
    })

    const stepRuns = await pipelineRunsStorage.listSteps({
      projectId: runtime.id,
      pipelineRunId: "run_sql_no_support",
    })
    expect(stepRuns.steps[0]).toMatchObject({
      stepId: "customer-stats",
      status: "failed",
      error: {
        code: "pipeline.step_failed",
        retryable: false,
        details: {
          pipelineId: "customers",
          pipelineRunId: "run_sql_no_support",
          stepId: "customer-stats",
          stepRunId: "run_sql_no_support:step:1:customer-stats",
        },
      },
    })
    expect(stepRuns.steps[0]?.error?.message).toBe("Pipeline step execution failed.")
  })
})

for (const baseline of ["missing", "existing", "same-as-newer"] as const) {
  test(`fences a stale pipeline with ${baseline} output`, async () => {
    // Regression proof: omit the output guard in executeRunStep, or capture it after reading
    // inputs; the slow run publishes stale data. Ignoring changed input lineage also breaks
    // same-as-newer: the fast run must fence old work even when its rows equal the prior output.
    const lakeStorage = new InMemoryLakeStorage()
    const source = rawCustomersDataset
    const target = customersDataset
    await seedDatasetVersion(lakeStorage, source, [{ id: "42", name: "Sam" }])
    if (baseline !== "missing") {
      await seedDatasetVersion(lakeStorage, target, [
        { id: "42", name: baseline === "same-as-newer" ? "Samuel" : "Before" },
      ])
    }
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    // The step creates its output, then reads it and its input: the hold is on the input read the
    // step makes, not on the one that tells the run its input has a version.
    const createDataset = lakeStorage.createDataset.bind(lakeStorage)
    let stepStarted = false
    lakeStorage.createDataset = (definition) => {
      if (definition.id === target.id) stepStarted = true
      return createDataset(definition)
    }
    const readLatest = lakeStorage.getLatestVersion.bind(lakeStorage)
    let holdSourceRead = true
    lakeStorage.getLatestVersion = async (datasetId) => {
      const version = await readLatest(datasetId)
      if (datasetId === source.id && stepStarted && holdSourceRead) {
        holdSourceRead = false
        started()
        await gate
      }
      return version
    }
    const step = definePipelineStep("copy")
      .inputs({ source })
      .output(target)
      .run(async ({ inputs, output }) => {
        const rows = await collectRows(inputs.source!.readRows())
        await output.writeRows(rows)
      })
    const pipeline = definePipeline("copy").then(step)
    // Runs of one pipeline never overlap, but another pipeline may write the same output.
    const other = definePipeline("copy-too").then(step)
    const runtime = createRuntime({
      pipelines: [pipeline, other],
      datasets: [source, target],
      lakeStorage,
    })
    const slow = runPipelineJob({ runtime, job: { id: "slow", pipelineId: pipeline.id } })
    await ready
    try {
      await seedDatasetVersion(lakeStorage, source, [{ id: "42", name: "Samuel" }])
      await runPipelineJob({ runtime, job: { id: "fast", pipelineId: other.id } })
    } finally {
      release()
    }
    await expect(slow).rejects.toThrow("Optimistic")
    expect(await collectRows(lakeStorage.readRows({ datasetId: target.id }))).toEqual([
      { id: "42", name: "Samuel" },
    ])
    expect(
      await runtime.pipelineRunsStorage.getById({ projectId: runtime.id, id: "slow" })
    ).toMatchObject({ status: "failed", error: { code: "pipeline.step_failed", retryable: false } })
    // An explicit new run reads current inputs. Repeating the same inputs is still a no-op.
    const latest = await lakeStorage.getLatestVersion(target.id)
    await runPipelineJob({ runtime, job: { id: "fresh", pipelineId: pipeline.id } })
    expect(await lakeStorage.getLatestVersion(target.id)).toEqual(latest)
  })
}
