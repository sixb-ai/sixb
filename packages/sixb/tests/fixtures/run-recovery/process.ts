/**
 * One process of the run recovery end-to-end test: a real sync, pipeline or projection worker on
 * SQLite and DuckLake files, which `crash` phases kill with SIGKILL at a chosen point.
 *
 * bun process.ts <state directory> <sync|pipeline|projection> <crash point|resume|lost-reply|queue-only>
 *
 * `lost-reply` kills nothing: the first commit lands and answers with an error, as a connection
 * lost during COMMIT does, and the process runs on. `queue-only` queues the run and exits, and the
 * run waits in its table.
 */
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { type DatasetRow, InMemoryBlobStorage, InMemoryBroker, SixbHost } from "@sixb/core"
import { ProjectionRunDispatcher } from "@sixb/core/internal/projections"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PipelineWorker } from "@sixb/pipeline-worker"
import { ProjectionWorker } from "@sixb/projection-worker"
import { migrateSqliteStorage, SqliteStorage } from "@sixb/sqlite"
import { SyncWorker } from "@sixb/sync-worker"
import { createDefinitions } from "./definitions"

type Phase =
  | "mid-read"
  | "after-commit"
  | "after-sql-commit"
  | "as-it-logs"
  | "resume"
  | "lost-reply"
  | "queue-only"

const [stateDir, primitive, phase] = process.argv.slice(2) as [
  string,
  "sync" | "pipeline" | "projection",
  Phase,
]

const projectId = "recovery-e2e"
const runId = "run-1"

/** A projection commits 1,000 objects at a time: the last one is alone in the second commit. */
const PROJECTED_ROWS = 1_001

function die(point: Phase): void {
  if (phase === point) process.kill(process.pid, "SIGKILL")
}

const { source, orders, published, erp, ordersSync, pipeline, Order, projection } =
  createDefinitions((point) => die(point))

mkdirSync(join(stateDir, "lake"), { recursive: true })

const storagePath = join(stateDir, "storage")
await migrateSqliteStorage(storagePath)

const storage = new SqliteStorage({ path: storagePath })
const lakeStorage = new DuckLakeStorage({
  catalog: { type: "duckdb", path: join(stateDir, "lake", "catalog.ducklake") },
  dataPath: join(stateDir, "lake", "data"),
})

// Dies with the last write of a run uncommitted, and what tells of it logged beside it.
const eventLog = Object.getPrototypeOf(storage.events) as Pick<typeof storage.events, "append">
const { append } = eventLog
let projected = 0
eventLog.append = async function (input) {
  const logged = await append.call(this, input)
  projected += input.events.filter(({ type }) => type === "object.created").length
  if (
    projected === PROJECTED_ROWS ||
    input.events.some(({ type }) => type.endsWith(".run.finished"))
  )
    die("as-it-logs")
  return logged
}

let replyLost = phase !== "lost-reply"

const beginWrite = lakeStorage.beginWrite.bind(lakeStorage)
lakeStorage.beginWrite = async (input) => {
  const session = await beginWrite(input)
  const commit = session.commit.bind(session)

  session.commit = async (commitInput) => {
    const committed = await commit(commitInput)
    die("after-commit")

    if (replyLost) return committed

    replyLost = true
    throw new Error("connection lost during COMMIT")
  }
  return session
}

const executeSql = lakeStorage.sql.execute.bind(lakeStorage.sql)
lakeStorage.sql.execute = async (input) => {
  const committed = await executeSql(input)
  die("after-sql-commit")
  return committed
}

const host = new SixbHost({
  id: projectId,
  ontology: [Order],
  connectors: [erp],
  broker: new InMemoryBroker(),
  storage,
  lakeStorage,
  blobStorage: new InMemoryBlobStorage(),
  datasets: [source, orders, published],
  syncs: [ordersSync],
  pipelines: [pipeline],
  projections: [projection],
})

async function queueSyncRun(id: string): Promise<void> {
  await storage.executions.create({
    id: `exec:${id}`,
    projectId,
    executor: { type: "primitive", kind: "sync", runId: id },
    source: { type: "schedule", eventId: `event:${id}` },
    correlationId: `correlation:${id}`,
    authorizationRef: {
      type: "trustedPrimitive",
      primitive: { kind: "sync", id: ordersSync.id, runId: id },
    },
  })
  await storage.syncRuns.queue({
    id,
    projectId,
    executionId: `exec:${id}`,
    syncId: ordersSync.id,
    datasetId: orders.id,
    mode: "append",
  })
}

async function queuePipelineRun(id: string): Promise<void> {
  await storage.executions.create({
    id: `exec:pipeline:${id}`,
    projectId,
    executor: { type: "primitive", kind: "pipeline", runId: id },
    source: { type: "schedule", eventId: `event:${id}` },
    correlationId: `correlation:${id}`,
    authorizationRef: {
      type: "trustedPrimitive",
      primitive: { kind: "pipeline", id: pipeline.id, runId: id },
    },
  })
  await storage.pipelineRuns.queue({
    id,
    projectId,
    executionId: `exec:pipeline:${id}`,
    pipelineId: pipeline.id,
  })
}

async function seedSource(rows: number) {
  await lakeStorage.createDataset(source)
  const seed = await beginWrite({ dataset: source, mode: "snapshot" })
  await seed.writeRows(Array.from({ length: rows }, (_, index) => ({ id: `row-${index + 1}` })))
  return seed.commit()
}

async function queueProjectionRun(): Promise<void> {
  const { datasetId, versionId, createdAt } = await seedSource(PROJECTED_ROWS)
  await new ProjectionRunDispatcher(host).dispatch({
    projectionId: projection.id,
    datasetVersion: { datasetId, versionId, createdAt: createdAt.toISOString() },
  })
}

async function readRows(datasetId: string): Promise<DatasetRow[]> {
  if (!(await lakeStorage.getLatestVersion(datasetId))) return []

  const rows: DatasetRow[] = []
  for await (const row of lakeStorage.readRows({ datasetId })) rows.push(row)
  return rows
}

async function readRun(id = runId) {
  if (primitive === "sync") return storage.syncRuns.getById({ projectId, id })
  if (primitive === "pipeline") return storage.pipelineRuns.getById({ projectId, id })

  // Its id comes from the version it reads: it is the only one.
  const { runs } = await storage.projectionRuns.list({ projectId })
  return runs[0]
}

/** How many events of each type tell of the first run. */
async function countEvents(): Promise<Record<string, number>> {
  const { events } = await storage.events.read({ projectId, limit: 2 * PROJECTED_ROWS })
  const counts: Record<string, number> = {}
  for (const { type, event } of events) {
    if (JSON.stringify(event).includes('"run-2"')) continue
    counts[type] = (counts[type] ?? 0) + 1
  }
  return counts
}

async function settled(id: string): Promise<void> {
  for (;;) {
    const status = (await readRun(id))?.status
    if (status !== "queued" && status !== "running") return
    await Bun.sleep(10)
  }
}

const workers = {
  sync: SyncWorker,
  pipeline: PipelineWorker,
  projection: ProjectionWorker,
}
const worker = new workers[primitive](host)

/** Runs what is left, then the next sync, which reads from the checkpoint this one paid for. */
async function finishAndReport(): Promise<never> {
  await settled(runId)

  if (primitive === "sync") {
    await queueSyncRun("run-2")
    await settled("run-2")
  }
  await worker.stop()

  console.log(
    JSON.stringify({
      run: await readRun(),
      orders: await readRows(orders.id),
      published: primitive === "pipeline" ? await readRows(published.id) : [],
      steps:
        primitive === "pipeline"
          ? (await storage.pipelineRuns.listSteps({ projectId, pipelineRunId: runId })).steps
          : [],
      events: await countEvents(),
    })
  )
  process.exit(0)
}

if (phase === "resume") {
  await worker.start()
  await finishAndReport()
}

if (primitive === "sync") {
  await queueSyncRun(runId)
} else if (primitive === "pipeline") {
  await seedSource(2)
  await queuePipelineRun(runId)
} else {
  await queueProjectionRun()
}

if (phase === "queue-only") process.exit(0)

await worker.start()
if (phase === "lost-reply") await finishAndReport()

await settled(runId)

// A crash phase never gets here.
throw new Error(`The worker was meant to die at '${phase}'.`)
