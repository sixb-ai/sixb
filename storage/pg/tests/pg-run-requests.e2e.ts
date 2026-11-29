import { afterEach, describe, expect, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  definePipeline,
  definePipelineStep,
  defineSync,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  SixbHost,
} from "@sixb/core"
import { PipelineRunDispatcher } from "@sixb/core/internal/pipelines"
import { createTestSixb } from "@sixb/core/testing"
import { PostgresStorage } from "../src"
import { createPgClient } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

// Run requests on PostgreSQL, many at once, as a step requesting a run per thread sends them.
//
// Reproduce the conflicts these tests guard against: pass `{ isolation: "serializable" }` again in
// `runAdmissionTransaction` (packages/core/src/workers/queued-run-dispatch.ts) for a request that
// does not join, or in `workflowAdmissionTransaction` (packages/core/src/workflows/run-dispatch.ts)
// for a workflow request. Reading a run id that does not exist yet then locks the B-tree page it would sit
// on, neighbouring ids share that page, and requests fail with `serialization_failure`; requests
// for one id fail the same way instead of finding the run.

/** Requests in flight at once: enough for several transactions to overlap on one page. */
const CONCURRENT = 20

const Threads = defineDataset("raw.threads", { schema: [col("id", "string")] })

const mailbox = defineConnector("mailbox", {
  type: "test",
  async connect() {
    return {}
  },
})

const importThreads = defineSync("import-threads")
  .from(mailbox)
  .read(() => [])
  .intoDataset(Threads)

const prepareThreads = definePipeline("prepare-threads").then(
  definePipelineStep("copy-threads")
    .inputs({ threads: Threads })
    .output(Threads)
    .run(async () => {})
)

const classify = defineWorkflowStep("classify")
  .input({ threadId: "string" })
  .output({ label: "string" })
  .run(({ input }) => ({ label: input.threadId }))

const classifyThread = defineWorkflow("classify-thread")
  .input({ threadId: "string" })
  .then(classify)

const disposables: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) await dispose()
})

async function project() {
  const { storage: owner, schemaName, connectionString } = await createTestStorage()
  disposables.push(() => disposeTestStorage(owner))

  // The test storage keeps five connections; requests at once need one each.
  const storage = new PostgresStorage({ connectionString, schemaName, max: CONCURRENT + 2 })
  disposables.push(() => storage.close())

  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  disposables.push(() => sql.end())

  const queues = new InMemoryQueues()
  const host = new SixbHost({
    id: "requests",
    ontology: [],
    datasets: [Threads],
    connectors: [mailbox],
    syncs: [importThreads],
    pipelines: [prepareThreads],
    workflows: [classifyThread],
    storage,
    queues,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })

  const count = async (table: string, executorKind: string) => {
    const [row] = await sql.unsafe<{ runs: number; executions: number }[]>(`
      SELECT
        (SELECT count(*)::int FROM "${schemaName}".${table}) AS runs,
        (SELECT count(*)::int FROM "${schemaName}".executions
          WHERE executor_kind = '${executorKind}') AS executions
    `)
    return row
  }

  const jobs = async (queue: "workflows" | "syncRuns" | "pipelines") =>
    (await queues[queue].claim({ projectId: host.id, workerId: "test", limit: 100 })).length

  return { host, sixb: createTestSixb(host), storage, count, jobs }
}

/** Every settled request, an error as its message. */
function settle<T>(requests: Promise<T>[]): Promise<(T | string)[]> {
  return Promise.all(
    requests.map((request) => request.catch((error: Error) => `${error.name}: ${error.message}`))
  )
}

function createdCounts(results: readonly ({ readonly created: boolean } | string)[]) {
  return {
    created: results.filter((result) => typeof result !== "string" && result.created).length,
    existing: results.filter((result) => typeof result !== "string" && !result.created).length,
    errors: results.filter((result) => typeof result === "string"),
  }
}

describe("Run requests on PostgreSQL", () => {
  test("concurrent workflow requests for neighbouring run ids all queue their run", async () => {
    const { sixb, count, jobs } = await project()

    const results = await settle(
      Array.from({ length: CONCURRENT }, (_, index) =>
        sixb.workflows.requestById({
          workflowId: "classify-thread",
          runId: `classify-thread-${index}`,
          input: { threadId: `thread-${index}` },
        })
      )
    )

    expect(createdCounts(results)).toEqual({ created: CONCURRENT, existing: 0, errors: [] })
    expect(await count("workflow_runs", "workflow")).toEqual({
      runs: CONCURRENT,
      executions: CONCURRENT,
    })
    expect(await jobs("workflows")).toBe(CONCURRENT)
  })

  test("one workflow run id requested at once is created once, and the others find it", async () => {
    const { sixb, count, jobs } = await project()
    const request = (threadId: string) =>
      sixb.workflows.requestById({
        workflowId: "classify-thread",
        runId: "classify-thread-42",
        input: { threadId },
      })

    const results = await settle(Array.from({ length: CONCURRENT }, () => request("thread-42")))
    const otherInput = await request("thread-43").catch((error: Error) => error.message)

    expect(createdCounts(results)).toEqual({ created: 1, existing: CONCURRENT - 1, errors: [] })
    expect(otherInput).toContain("already exists with a different request payload")

    // A request that lost the race wrote nothing: its execution rolled back with its run.
    expect(await count("workflow_runs", "workflow")).toEqual({ runs: 1, executions: 1 })
    expect(await jobs("workflows")).toBe(1)
  })

  test("concurrent sync and pipeline requests for neighbouring run ids all queue their run", async () => {
    const { sixb, count, jobs } = await project()

    const syncs = await settle(
      Array.from({ length: CONCURRENT }, (_, index) =>
        sixb.syncs
          .request({ syncId: "import-threads", runId: `import-threads-${index}` })
          .then(({ runs: [run] }) => run ?? "no run")
      )
    )
    const pipelines = await settle(
      Array.from({ length: CONCURRENT }, (_, index) =>
        sixb.pipelines.request({ pipelineId: "prepare-threads", runId: `prepare-${index}` })
      )
    )

    expect(createdCounts(syncs)).toEqual({ created: CONCURRENT, existing: 0, errors: [] })
    expect(createdCounts(pipelines)).toEqual({ created: CONCURRENT, existing: 0, errors: [] })
    expect(await count("sync_runs", "sync")).toEqual({ runs: CONCURRENT, executions: CONCURRENT })
    expect(await count("pipeline_runs", "pipeline")).toEqual({
      runs: CONCURRENT,
      executions: CONCURRENT,
    })
    expect(await jobs("syncRuns")).toBe(CONCURRENT)
    expect(await jobs("pipelines")).toBe(CONCURRENT)
  })

  // Reproduce the second guard here: drop `ON CONFLICT (project_id, id) DO NOTHING` from the sync
  // or pipeline queue insert (storage/pg/src/pg-*-run-storage.ts). The losing insert then aborts
  // its transaction before the queue can read the run that won, and the request fails.
  test("one sync or pipeline run id requested at once is created once, and the others find it", async () => {
    const { sixb, count, jobs } = await project()

    const syncs = await settle(
      Array.from({ length: CONCURRENT }, () =>
        sixb.syncs
          .request({ syncId: "import-threads", runId: "import-threads-nightly" })
          .then(({ runs: [run] }) => run ?? "no run")
      )
    )
    const pipelines = await settle(
      Array.from({ length: CONCURRENT }, () =>
        sixb.pipelines.request({ pipelineId: "prepare-threads", runId: "prepare-nightly" })
      )
    )

    expect(createdCounts(syncs)).toEqual({ created: 1, existing: CONCURRENT - 1, errors: [] })
    expect(createdCounts(pipelines)).toEqual({ created: 1, existing: CONCURRENT - 1, errors: [] })
    expect(await count("sync_runs", "sync")).toEqual({ runs: 1, executions: 1 })
    expect(await count("pipeline_runs", "pipeline")).toEqual({ runs: 1, executions: 1 })
    expect(await jobs("syncRuns")).toBe(1)
    expect(await jobs("pipelines")).toBe(1)
  })

  // Reproduce: drop the serializable isolation for a joining request in `runAdmissionTransaction`,
  // and several triggers each find no queued run and queue their own; drop its retry instead, and
  // the triggers PostgreSQL aborts fail with `serialization_failure`.
  test("concurrent triggers of one pipeline queue one run and join it", async () => {
    const { host, storage, count } = await project()
    const dispatcher = new PipelineRunDispatcher({
      id: host.id,
      definitions: host.definitions,
      storage,
      queues: host.queues,
    })

    const results = await settle(
      Array.from({ length: CONCURRENT }, (_, index) =>
        dispatcher.dispatch({
          pipelineId: "prepare-threads",
          runId: `threads-version-${index}`,
          source: { type: "datasetVersion", datasetId: "raw.threads", versionId: `v${index}` },
          correlationId: `threads-version-${index}`,
        })
      )
    )

    expect(createdCounts(results)).toEqual({ created: 1, existing: CONCURRENT - 1, errors: [] })
    const runIds = new Set(results.map((result) => typeof result !== "string" && result.runId))
    expect(runIds.size).toBe(1)
    expect(await count("pipeline_runs", "pipeline")).toEqual({ runs: 1, executions: 1 })
  })
})
