import { afterEach, describe, expect, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  defineObjectType,
  definePipeline,
  definePipelineStep,
  defineProjection,
  defineSync,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  prop,
  SixbHost,
} from "@sixb/core"
import { PipelineRunDispatcher } from "@sixb/core/internal/pipelines"
import { ProjectionRunDispatcher } from "@sixb/core/internal/projections"
import { SyncRunDispatcher } from "@sixb/core/internal/syncs"
import { createTestSixb, startTestRun } from "@sixb/core/testing"
import { PostgresStorage } from "../src"
import { createPgClient } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

// Run requests on PostgreSQL, many at once, as a step requesting a run per thread sends them.
//
// Reproduce the conflicts these tests guard against: pass `{ isolation: "serializable" }` again in
// `runAdmissionTransaction` (packages/core/src/workers/queued-run-dispatch.ts) for a request that
// does not join. Reading a run id that does not exist yet then locks the B-tree page it would sit
// on, neighbouring ids share that page, and requests fail with `serialization_failure`; requests
// for one id fail the same way instead of finding the run.
//
// Triggers join the run that has not started yet. Each guard of that path names how to remove it
// above the test that proves it.

/** Requests in flight at once: enough for several transactions to overlap on one page. */
const CONCURRENT = 20

const Threads = defineDataset("raw.threads", { schema: [col("id", "string")] })

const Thread = defineObjectType({
  id: "Thread",
  name: "Thread",
  properties: [prop("id", "string", { primary: true, required: true })],
})

const projectThreads = defineProjection("project-threads", Thread)
  .fromDataset(Threads)
  .properties({ id: "id" })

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

async function project(options: { readonly defaultIsolation?: "repeatable read" } = {}) {
  const { storage: owner, schemaName, connectionString } = await createTestStorage()
  disposables.push(() => disposeTestStorage(owner))

  // Every session opened from here on starts its transactions at that level unless told otherwise.
  if (options.defaultIsolation) {
    const admin = createPgClient({ connectionString, schemaName, max: 1 })
    await admin.unsafe(
      `ALTER DATABASE "${new URL(connectionString).pathname.slice(1)}"
         SET default_transaction_isolation = '${options.defaultIsolation}'`
    )
    await admin.end()
  }

  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  disposables.push(() => sql.end())

  // The test storage keeps five connections; requests at once need one each.
  const storage = new PostgresStorage({ connectionString, schemaName, max: CONCURRENT + 2 })
  disposables.push(() => storage.close())

  const queues = new InMemoryQueues()
  const lakeStorage = new InMemoryLakeStorage()
  const host = new SixbHost({
    id: "requests",
    ontology: [Thread],
    datasets: [Threads],
    projections: [projectThreads],
    connectors: [mailbox],
    syncs: [importThreads],
    pipelines: [prepareThreads],
    workflows: [classifyThread],
    storage,
    queues,
    broker: new InMemoryBroker(),
    lakeStorage,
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

  const jobs = async (queue: "workflows" | "syncRuns" | "pipelines" | "projections") =>
    (await queues[queue].claim({ projectId: host.id, workerId: "test", limit: 100 })).length

  const joins = async (table: "sync_run_joins" | "pipeline_run_joins") => {
    const [row] = await sql.unsafe<{ joins: number }[]>(
      `SELECT count(*)::int AS joins FROM "${schemaName}".${table}`
    )
    return row?.joins
  }

  const isolation = async () => {
    const [row] = await sql.unsafe<{ level: string }[]>(
      "SELECT current_setting('default_transaction_isolation') AS level"
    )
    return row?.level
  }

  return {
    host,
    sixb: createTestSixb(host),
    storage,
    lakeStorage,
    count,
    jobs,
    joins,
    isolation,
  }
}

type Project = Awaited<ReturnType<typeof project>>

/**
 * An event schedule's trigger of the threads sync or pipeline, as the orchestrator sends it: one
 * run id per event, derived from it, so a replayed event asks for the same run.
 */
function triggers(kind: "sync" | "pipeline", { host, storage }: Project) {
  const dependencies = {
    id: host.id,
    definitions: host.definitions,
    storage,
    queues: host.queues,
    branch: null,
  }
  const syncs = new SyncRunDispatcher(dependencies)
  const pipelines = new PipelineRunDispatcher(dependencies)
  const runId = (eventId: string) => `${kind}:on-thread-change:event:${eventId}`
  const provenance = (eventId: string) => ({
    source: { type: "event", eventId } as const,
    correlationId: eventId,
  })

  const table = kind === "sync" ? "sync_runs" : "pipeline_runs"

  return {
    table,
    joinTable: kind === "sync" ? "sync_run_joins" : "pipeline_run_joins",
    executorKind: kind,

    dispatch: async (eventId: string, id = runId(eventId)) => {
      if (kind === "pipeline") {
        return pipelines.dispatch({
          pipelineId: "prepare-threads",
          runId: id,
          ...provenance(eventId),
        })
      }

      const [run] = await syncs.dispatch({
        syncId: "import-threads",
        runId: id,
        ...provenance(eventId),
      })
      if (!run) throw new Error("A static sync queues one run.")
      return run
    },

    /** Start the run and end it, as a worker that finished it would. */
    finish: async (id: string) => {
      const run = { projectId: host.id, id }

      if (kind === "sync") {
        await startTestRun(storage.syncRuns, run)
        await storage.syncRuns.finish({ ...run, status: "cancelled" })
      } else {
        await startTestRun(storage.pipelineRuns, run)
        await storage.pipelineRuns.finish({ ...run, status: "cancelled" })
      }
    },

    runId,
  } as const
}

/** Commit `count` versions of the threads dataset, one after the other, as syncs flush them. */
async function commitThreadVersions(lakeStorage: InMemoryLakeStorage, count: number) {
  await lakeStorage.createDataset(Threads)

  const versions = []
  for (let index = 0; index < count; index += 1) {
    const write = await lakeStorage.beginWrite({ dataset: Threads, mode: "snapshot" })
    await write.writeRows([{ id: `thread-${index}` }])
    versions.push(await write.commit())
  }
  return versions
}

function projectionDispatch(version: Awaited<ReturnType<typeof commitThreadVersions>>[number]) {
  return {
    projectionId: projectThreads.id,
    datasetVersion: {
      datasetId: version.datasetId,
      versionId: version.versionId,
      createdAt: version.createdAt.toISOString(),
    },
  }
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

  // Reproduce: pass `{ isolation: "serializable" }` again for the transaction in
  // `persistProjectionRun` (packages/core/src/projections/run-dispatch.ts). Dispatches for
  // neighbouring versions then read and write the same index pages and fail with
  // `serialization_failure`; dispatches of one version fail the same way instead of finding the run.
  test("concurrent projection dispatches for neighbouring dataset versions all queue their run", async () => {
    const { host, lakeStorage, count, jobs } = await project()
    const dispatcher = new ProjectionRunDispatcher(host)
    const versions = await commitThreadVersions(lakeStorage, CONCURRENT)

    const results = await settle(
      versions.map((version) => dispatcher.dispatch(projectionDispatch(version)))
    )

    expect(createdCounts(results)).toEqual({ created: CONCURRENT, existing: 0, errors: [] })
    expect(await count("projection_runs", "projection")).toEqual({
      runs: CONCURRENT,
      executions: CONCURRENT,
    })
    expect(await jobs("projections")).toBe(CONCURRENT)
  })

  test("one dataset version dispatched to a projection at once, live and by the reconciler, is one run", async () => {
    const { host, lakeStorage, count, jobs } = await project()
    const dispatcher = new ProjectionRunDispatcher(host)
    const [version] = await commitThreadVersions(lakeStorage, 1)
    if (!version) throw new Error("No dataset version was committed.")

    const results = await settle(
      Array.from({ length: CONCURRENT }, () => dispatcher.dispatch(projectionDispatch(version)))
    )

    expect(createdCounts(results)).toEqual({ created: 1, existing: CONCURRENT - 1, errors: [] })
    const runIds = new Set(results.map((result) => typeof result !== "string" && result.runId))
    expect(runIds.size).toBe(1)

    // A dispatch that lost the race wrote nothing: its execution rolled back with its run.
    expect(await count("projection_runs", "projection")).toEqual({ runs: 1, executions: 1 })
    expect(await jobs("projections")).toBe(1)
  })
})

describe.each(["sync", "pipeline"] as const)("Triggers of a %s on PostgreSQL", (kind) => {
  // Reproduce: drop the key's lock from `oldestQueued` (storage/pg/src/pg-*-run-storage.ts). The
  // triggers then each find no queued run and queue their own.
  test("concurrent triggers queue one run and join it", async () => {
    const target = await project()
    const trigger = triggers(kind, target)

    const results = await settle(
      Array.from({ length: CONCURRENT }, (_, index) => trigger.dispatch(`thread-${index}`))
    )

    expect(createdCounts(results)).toEqual({ created: 1, existing: CONCURRENT - 1, errors: [] })
    const runIds = new Set(results.map((result) => typeof result !== "string" && result.runId))
    expect(runIds.size).toBe(1)
    expect(await target.count(trigger.table, trigger.executorKind)).toEqual({
      runs: 1,
      executions: 1,
    })
    expect(await target.joins(trigger.joinTable)).toBe(CONCURRENT - 1)
  })

  // Reproduce: open the joining transaction at the default isolation in `runAdmissionTransaction`,
  // and let `runPgTransaction` (storage/pg/src/transactions.ts) open a transaction given no level at
  // the server's default: either one alone still asks for READ COMMITTED. A trigger's snapshot is
  // then taken before it waits for the key, it never sees the run the one before it queued, and
  // queues its own.
  test("concurrent triggers queue one run on a database that defaults to REPEATABLE READ", async () => {
    const target = await project({ defaultIsolation: "repeatable read" })
    const trigger = triggers(kind, target)
    expect(await target.isolation()).toBe("repeatable read")

    const results = await settle(
      Array.from({ length: CONCURRENT }, (_, index) => trigger.dispatch(`thread-${index}`))
    )

    expect(createdCounts(results)).toEqual({ created: 1, existing: CONCURRENT - 1, errors: [] })
    expect(await target.count(trigger.table, trigger.executorKind)).toEqual({
      runs: 1,
      executions: 1,
    })
  })

  // Reproduce: drop `lockRunId` from `persistRunInTransaction`. A trigger delivered twice at once
  // then waits on the key alone, finds the run its twin queued under its own id, and records a join
  // of that id to itself.
  test("one trigger delivered many times at once queues its run once and joins nothing", async () => {
    const target = await project()
    const trigger = triggers(kind, target)

    const results = await settle(
      Array.from({ length: CONCURRENT }, () => trigger.dispatch("thread-1"))
    )

    expect(createdCounts(results)).toEqual({ created: 1, existing: CONCURRENT - 1, errors: [] })
    expect(await target.count(trigger.table, trigger.executorKind)).toEqual({
      runs: 1,
      executions: 1,
    })
    expect(await target.joins(trigger.joinTable)).toBe(0)
  })

  // The orchestrator reads retained events again from the start on every deploy. Reproduce: make
  // `findRequestedRun` (packages/core/src/workers/queued-run-dispatch.ts) ignore a join. The
  // triggers that joined then find no run under their ids, nothing queued, and queue a new one.
  test("triggers replayed after the run they joined ended queue nothing", async () => {
    const target = await project()
    const trigger = triggers(kind, target)
    const events = Array.from({ length: CONCURRENT }, (_, index) => `thread-${index}`)

    for (const eventId of events) await trigger.dispatch(eventId)
    await trigger.finish(trigger.runId("thread-0"))

    const replayed = await settle(events.map((eventId) => trigger.dispatch(eventId)))

    expect(createdCounts(replayed)).toEqual({ created: 0, existing: CONCURRENT, errors: [] })
    expect(new Set(replayed.map((result) => typeof result !== "string" && result.runId))).toEqual(
      new Set([trigger.runId("thread-0")])
    )
    expect(await target.count(trigger.table, trigger.executorKind)).toEqual({
      runs: 1,
      executions: 1,
    })
  })
})
