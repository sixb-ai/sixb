import { describe, expect, test } from "bun:test"
import type {
  BlobStorage,
  DatasetDefinition,
  DatasetRow,
  FileRef,
  JsonValue,
  LakeStorage,
  SyncDefinition,
} from "@sixb/core"
import {
  change,
  col,
  defineConnector,
  defineDataset,
  defineSync,
  InMemoryBlobStorage,
  InMemoryLakeStorage,
  InMemoryStorage,
} from "@sixb/core"
import { writeDataset } from "@sixb/core/internal/datasets"
import type { SyncConnectorSourceResolver } from "@sixb/core/internal/syncs"
import type { ExecutionStorage, SyncRunRecord, SyncRunStorage } from "@sixb/core/storage"
import { claimTestRun, startTestRun } from "@sixb/core/testing"
import { runSyncJob as runSyncJobWithDurableRun } from "../src/run-sync-job"
import type { RunSyncJobInput, SyncWorkerContext } from "../src/types"

const executionsByRunStorage = new WeakMap<SyncRunStorage, ExecutionStorage>()

const erpDb = defineConnector("erpDb", {
  type: "sql",
  connect() {
    return {
      async query() {
        return []
      },
    }
  },
})

function makeDataset(id: string): DatasetDefinition {
  return defineDataset(id, {
    schema: [
      col("orderId", "string"),
      col("customerName", "string", { nullable: true }),
      col("status", "string", { nullable: true }),
      col("total", "float64", { nullable: true }),
      col("discountCode", "string", { nullable: true }),
      col("metadata", "json", { nullable: true }),
      col("tags", "json", { nullable: true }),
    ],
  })
}

const rawOrdersDataset = makeDataset("raw.erp.orders")
const rawSingleDataset = makeDataset("raw.erp.single")
const rawIterableDataset = makeDataset("raw.erp.iterable")
const rawAsyncDataset = makeDataset("raw.erp.async")
const keyedOrdersDataset = defineDataset("raw.erp.keyed-orders", {
  schema: rawOrdersDataset.schema.columns,
  primaryKey: "orderId",
})
const rawDocsDataset = defineDataset("raw.docs", {
  schema: [col("id", "string"), col("attachment", "fileRef", { nullable: true })],
})
function storedErpCheckpoint(value: JsonValue): JsonValue {
  return {
    kind: "sync_checkpoint",
    version: 1,
    connectorId: erpDb.id,
    strategy: "single",
    value,
  }
}

function createRuntime(options: {
  sync: SyncDefinition
  syncRunsStorage?: SyncRunStorage
  lakeStorage?: LakeStorage
  blobStorage?: BlobStorage
  client?: unknown
  onConnect?: () => Promise<void> | void
}): SyncWorkerContext {
  const syncRunsStorage = options.syncRunsStorage ?? createSyncRunStorage()
  const lakeStorage = options.lakeStorage ?? new InMemoryLakeStorage()
  const blobStorage = options.blobStorage ?? new InMemoryBlobStorage()
  const client = options.client ?? {}

  const connectorSources: SyncConnectorSourceResolver = {
    async list() {
      return [
        {
          async connect() {
            await options.onConnect?.()
            return client
          },
        },
      ] as never
    },
  }

  return {
    id: "project-1",
    syncRunsStorage,
    lakeStorage,
    blobs: blobStorage,
    datasets: {
      getById(datasetId: string) {
        return datasetId === options.sync.target.dataset.id ? options.sync.target.dataset : null
      },
    },
    syncs: {
      getById(syncId: string) {
        return syncId === options.sync.id ? options.sync : null
      },
    },
    connectorSources,
  }
}

function createSyncRunStorage(): SyncRunStorage {
  const provider = new InMemoryStorage()
  executionsByRunStorage.set(provider.syncRuns, provider.executions)
  return provider.syncRuns
}

function registerSyncRunStorage(
  storage: SyncRunStorage,
  executions: ExecutionStorage
): SyncRunStorage {
  executionsByRunStorage.set(storage, executions)
  return storage
}

interface TestSyncJob {
  readonly id: string
  readonly syncId: string
  readonly expectedLatestVersionId?: string
  readonly commitMessage?: string
}

type TestRunSyncJobInput = Omit<RunSyncJobInput, "claim"> & {
  readonly job: TestSyncJob
}

async function queueTestSyncRun(runtime: SyncWorkerContext, job: TestSyncJob) {
  const existing = await runtime.syncRunsStorage.getById({ projectId: runtime.id, id: job.id })
  if (existing) return existing

  const sync = runtime.syncs.getById(job.syncId)
  if (!sync) throw new Error(`[Test] Unknown Sync '${job.syncId}'.`)
  const executions = executionsByRunStorage.get(runtime.syncRunsStorage)
  if (!executions) throw new Error("[Test] Sync run storage has no associated execution storage.")
  const executionId = `exec:${job.id}`
  await executions.create({
    id: executionId,
    projectId: runtime.id,
    executor: { type: "primitive", kind: "sync", runId: job.id },
    source: { type: "schedule", eventId: `event:${job.id}` },
    correlationId: `correlation:${job.id}`,
    authorizationRef: {
      type: "trustedPrimitive",
      primitive: { kind: "sync", id: job.syncId, runId: job.id },
    },
  })
  return runtime.syncRunsStorage.queue({
    id: job.id,
    projectId: runtime.id,
    executionId,
    syncId: job.syncId,
    datasetId: sync.target.dataset.id,
    mode: sync.config.mode,
    expectedLatestVersionId: job.expectedLatestVersionId,
    commitMessage: job.commitMessage,
  })
}

async function runSyncJob(input: TestRunSyncJobInput) {
  const { job, ...options } = input
  const run = await queueTestSyncRun(input.runtime, job)
  const claim = await claimTestRun(input.runtime.syncRunsStorage, run)
  return runSyncJobWithDurableRun({ ...options, claim })
}

async function startSyncRun(
  storage: SyncRunStorage,
  input: {
    readonly id: string
    readonly projectId: string
    readonly syncId: string
    readonly datasetId: string
    readonly mode: "snapshot" | "append" | "merge"
    readonly startedAt?: Date
  }
) {
  const executions = executionsByRunStorage.get(storage)
  if (!executions) throw new Error("[Test] Sync run storage has no associated execution storage.")
  const executionId = `exec:${input.id}`
  await executions.create({
    id: executionId,
    projectId: input.projectId,
    executor: { type: "primitive", kind: "sync", runId: input.id },
    source: { type: "schedule", eventId: `event:${input.id}` },
    correlationId: `correlation:${input.id}`,
    authorizationRef: {
      type: "trustedPrimitive",
      primitive: { kind: "sync", id: input.syncId, runId: input.id },
    },
  })
  const { startedAt, ...queuedRun } = input
  await storage.queue({ ...queuedRun, executionId, queuedAt: startedAt })
  return startTestRun(storage, input)
}

async function collectRows(rows: AsyncIterable<DatasetRow>): Promise<DatasetRow[]> {
  const result: DatasetRow[] = []
  for await (const row of rows) {
    result.push(row)
  }
  return result
}

describe("runSyncJob", () => {
  test("fails a source tie after rebasing a snapshot without advancing its checkpoint", async () => {
    const dataset = defineDataset("source.conflict", {
      schema: [col("id", "string"), col("revision", "int64"), col("name", "string")],
      primaryKey: "id",
      sequenceBy: "revision",
    })
    const lakeStorage = new InMemoryLakeStorage()
    const signal = new AbortController().signal
    let reads = 0
    const sync = defineSync("source.conflict-sync", { mode: "snapshot" })
      .checkpoint<{ page: number }>()
      .from(erpDb)
      .read(async (_client, context) => {
        reads += 1
        context.setCheckpoint({ page: 2 })
        await writeDataset({
          lakeStorage,
          blobStorage: new InMemoryBlobStorage(),
          dataset,
          signal,
          mode: "merge",
          readValues: async () => [
            { value: change.upsert({ id: "42", revision: 8, name: "webhook" }) },
          ],
        })
        return [
          { id: "other", revision: 1, name: "partial" },
          { id: "42", revision: 8, name: "snapshot" },
        ]
      })
      .intoDataset(dataset)
    const runtime = createRuntime({ sync, lakeStorage })
    await expect(
      runSyncJob({ runtime, job: { id: "conflict-run", syncId: sync.id }, signal })
    ).rejects.toThrow("conflicting content")
    expect(reads).toBe(1)
    expect(
      (await collectRows(lakeStorage.readRows({ datasetId: dataset.id }))).map((row) => row.name)
    ).toEqual(["webhook"])
    const run = await runtime.syncRunsStorage.getById({ projectId: runtime.id, id: "conflict-run" })
    expect(run?.status).toBe("failed")
    expect(run?.checkpoint).toBeUndefined()
  })
  test("reconciles a one-shot snapshot with concurrent source writes", async () => {
    // Regression proof: disable snapshot reconciliation or provider retries; the stale snapshot fails/overwrites.
    const lakeStorage = new InMemoryLakeStorage()
    const dataset = defineDataset("source.people", {
      schema: [col("id", "string"), col("revision", "int64"), col("name", "string")],
      primaryKey: "id",
      sequenceBy: "revision",
    })
    const signal = new AbortController().signal
    const ingest = (changes: DatasetRow[]) =>
      writeDataset({
        lakeStorage,
        blobStorage: new InMemoryBlobStorage(),
        dataset,
        signal,
        mode: "merge",
        readValues: async () => changes.map((row) => ({ value: change.upsert(row) })),
      })
    let reads = 0
    const sync = defineSync("source.snapshot", { mode: "snapshot" })
      .checkpoint<{ page: string }>()
      .from(erpDb)
      .read(async function* (_client, { setCheckpoint }) {
        reads += 1
        setCheckpoint({ page: "done" })
        const reused = { id: "42", revision: 7, name: "snapshot" }
        yield reused
        await ingest([
          { id: "42", revision: 8, name: "webhook" },
          { id: "new", revision: 1, name: "created" },
        ])
        reused.id = "snapshot-only"
        reused.name = "snapshot-only"
        yield reused
      })
      .intoDataset(dataset)
    const runtime = createRuntime({ sync, lakeStorage })
    const result = await runSyncJob({
      runtime,
      job: { id: "ordered-run", syncId: sync.id },
      signal,
    })
    expect(reads).toBe(1)
    expect(result.rowsRead).toBe(2)
    expect(result.version?.mode).toBe("merge")
    expect(
      (await collectRows(lakeStorage.readRows({ datasetId: dataset.id })))
        .map((row) => row.name)
        .sort()
    ).toEqual(["created", "snapshot-only", "webhook"])
    expect(
      (await runtime.syncRunsStorage.getById({ projectId: runtime.id, id: "ordered-run" }))
        ?.checkpoint
    ).toEqual(storedErpCheckpoint({ page: "done" }))
    const empty = defineSync("source.empty", { mode: "snapshot" })
      .from(erpDb)
      .read(() => [])
      .intoDataset(dataset)
    const emptyResult = await runSyncJob({
      runtime: createRuntime({ sync: empty, lakeStorage }),
      job: { id: "empty-run", syncId: empty.id },
      signal,
    })
    expect(emptyResult.versionCreated).toBe(false)
    expect(emptyResult.version?.versionId).toBe(result.version?.versionId)
  })
  test("initializes an empty sequenced snapshot and stores its version and checkpoint", async () => {
    // Regression proof: remove createInitialVersion in writeDataset; the first sync succeeds
    // without an output version and cannot feed dataset-updated consumers.
    const dataset = defineDataset("source.empty-initial", {
      schema: [col("id", "string"), col("revision", "int64")],
      primaryKey: "id",
      sequenceBy: "revision",
    })
    const sync = defineSync("source.empty-initial", { mode: "snapshot" })
      .checkpoint<{ page: string }>()
      .from(erpDb)
      .read((_client, { setCheckpoint }) => {
        setCheckpoint({ page: "done" })
        return []
      })
      .intoDataset(dataset)
    const runtime = createRuntime({ sync })
    const first = await runSyncJob({ runtime, job: { id: "empty-first", syncId: sync.id } })
    expect(first).toMatchObject({ rowsRead: 0, versionCreated: true, version: { rowCount: 0 } })
    expect(
      await runtime.syncRunsStorage.getById({ projectId: runtime.id, id: first.id })
    ).toMatchObject({
      status: "succeeded",
      output: { datasetId: dataset.id, versionId: first.version?.versionId },
      checkpoint: storedErpCheckpoint({ page: "done" }),
    })
    const second = await runSyncJob({ runtime, job: { id: "empty-second", syncId: sync.id } })
    expect(second).toMatchObject({ versionCreated: false, version: first.version })
  })

  test("commits a snapshot sync and stores a succeeded run", async () => {
    let seenContext:
      | {
          projectId: string
          syncId: string
          signal: AbortSignal
        }
      | undefined

    const sync = defineSync("sync-orders")
      .from(erpDb)
      .read(async (_client, context) => {
        seenContext = context
        return [
          { orderId: "ord_1", customerName: "Ada" },
          { orderId: "ord_2", customerName: "Grace" },
        ]
      })
      .intoDataset(rawOrdersDataset)

    const syncRunsStorage = createSyncRunStorage()
    const runtime = createRuntime({ sync, syncRunsStorage })
    const finishedRuns: SyncRunRecord[] = []

    const result = await runSyncJob({
      runtime,
      job: {
        id: "run_1",
        syncId: "sync-orders",
      },
      onRunFinished(run) {
        finishedRuns.push(run)
      },
    })

    expect(seenContext?.projectId).toBe("project-1")
    expect(seenContext?.syncId).toBe("sync-orders")
    expect(seenContext?.signal).toBeInstanceOf(AbortSignal)
    expect(result.rowsRead).toBe(2)
    expect(result.version!.producer).toEqual({
      kind: "sync",
      id: "sync-orders",
      runId: "run_1",
    })

    const run = await syncRunsStorage.getById({
      projectId: "project-1",
      id: "run_1",
    })
    expect(run).toMatchObject({
      id: "run_1",
      projectId: "project-1",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "snapshot",
      status: "succeeded",
      rowsRead: 2,
      output: {
        datasetId: "raw.erp.orders",
        versionId: result.version!.versionId,
      },
    })
    if (!run) throw new Error("Expected the sync run to be persisted.")
    expect(finishedRuns).toEqual([run])

    const rows = await collectRows(runtime.lakeStorage.readRows({ datasetId: "raw.erp.orders" }))
    expect(rows).toEqual([
      { orderId: "ord_1", customerName: "Ada" },
      { orderId: "ord_2", customerName: "Grace" },
    ])
  })

  test("supports single-row, iterable, and async iterable read results", async () => {
    const syncSingle = defineSync("sync-single")
      .from(erpDb)
      .read(() => ({ orderId: "ord_1" }))
      .intoDataset(rawSingleDataset)
    const singleResult = await runSyncJob({
      runtime: createRuntime({ sync: syncSingle }),
      job: {
        id: "run_single",
        syncId: "sync-single",
      },
    })

    expect(singleResult.rowsRead).toBe(1)

    const syncIterable = defineSync("sync-iterable")
      .from(erpDb)
      .read(() => [{ orderId: "ord_2" }, { orderId: "ord_3" }])
      .intoDataset(rawIterableDataset)
    const iterableResult = await runSyncJob({
      runtime: createRuntime({ sync: syncIterable }),
      job: {
        id: "run_iterable",
        syncId: "sync-iterable",
      },
    })

    expect(iterableResult.rowsRead).toBe(2)

    const syncAsync = defineSync("sync-async")
      .from(erpDb)
      .read(async function* () {
        yield { orderId: "ord_4" }
        yield { orderId: "ord_5" }
      })
      .intoDataset(rawAsyncDataset)
    const asyncResult = await runSyncJob({
      runtime: createRuntime({ sync: syncAsync }),
      job: {
        id: "run_async",
        syncId: "sync-async",
      },
    })

    expect(asyncResult.rowsRead).toBe(2)
  })

  test("passes the latest successful checkpoint and stores the next checkpoint", async () => {
    const syncRunsStorage = createSyncRunStorage()
    await startSyncRun(syncRunsStorage, {
      id: "run_previous",
      projectId: "project-1",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "append",
      startedAt: new Date("2026-04-06T15:00:00.000Z"),
    })
    await syncRunsStorage.finish({
      id: "run_previous",
      projectId: "project-1",
      status: "succeeded",
      finishedAt: new Date("2026-04-06T15:00:01.000Z"),
      rowsRead: 1,
      output: {
        datasetId: "raw.erp.orders",
        versionId: "ver_previous",
      },
      checkpoint: { cursor: "cursor-1" },
    })

    let seenCheckpoint: { cursor: string } | undefined
    const sync = defineSync("sync-orders", { mode: "append" })
      .checkpoint<{ cursor: string }>()
      .from(erpDb)
      .read((_client, context) => {
        seenCheckpoint = context.checkpoint
        context.setCheckpoint({ cursor: "cursor-2" })
        return [{ orderId: "ord_1" }]
      })
      .intoDataset(rawOrdersDataset)

    await runSyncJob({
      runtime: createRuntime({
        sync,
        syncRunsStorage,
      }),
      job: {
        id: "run_1",
        syncId: "sync-orders",
      },
    })

    const run = await syncRunsStorage.getById({
      projectId: "project-1",
      id: "run_1",
    })
    expect(seenCheckpoint).toEqual({ cursor: "cursor-1" })
    expect(run?.checkpoint).toEqual(storedErpCheckpoint({ cursor: "cursor-2" }))
  })

  test("streams ordered merge changes and stores the successful checkpoint", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    const syncRunsStorage = createSyncRunStorage()
    const sync = defineSync("sync-keyed-orders", { mode: "merge" })
      .checkpoint<{ cursor: string }>()
      .from(erpDb)
      .read(async function* (_client, context) {
        yield change.upsert({ orderId: "ord_1", status: "open" })
        context.setCheckpoint({ cursor: "event-1" })
        yield change.delete({ orderId: "missing" })
        context.setCheckpoint({ cursor: "event-2" })
      })
      .intoDataset(keyedOrdersDataset)

    const result = await runSyncJob({
      runtime: createRuntime({ sync, syncRunsStorage, lakeStorage }),
      job: { id: "run_merge", syncId: sync.id },
    })

    expect(result).toMatchObject({
      mode: "merge",
      rowsRead: 2,
      versionCreated: true,
      version: {
        mode: "merge",
        rowCount: 1,
        producer: { kind: "sync", id: sync.id, runId: "run_merge" },
      },
    })
    expect(await collectRows(lakeStorage.readRows({ datasetId: keyedOrdersDataset.id }))).toEqual([
      { orderId: "ord_1", status: "open" },
    ])
    expect(
      await syncRunsStorage.getById({ projectId: "project-1", id: "run_merge" })
    ).toMatchObject({
      mode: "merge",
      status: "succeeded",
      rowsRead: 2,
      checkpoint: storedErpCheckpoint({ cursor: "event-2" }),
    })
  })

  // A pipeline reading the dataset fails while it has no version. To watch this fail, drop
  // `createInitialVersion` from the sync worker's `writeDataset` call.
  test("commits an empty first version for an initial merge no-op, and nothing after", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    const syncRunsStorage = createSyncRunStorage()
    const sync = defineSync("sync-keyed-orders", { mode: "merge" })
      .checkpoint<{ cursor: string }>()
      .from(erpDb)
      .read(function* (_client, context) {
        yield change.delete({ orderId: "missing" })
        context.setCheckpoint({ cursor: "event-1" })
      })
      .intoDataset(keyedOrdersDataset)
    const runtime = createRuntime({ sync, syncRunsStorage, lakeStorage })

    const first = await runSyncJob({ runtime, job: { id: "run_initial_noop", syncId: sync.id } })

    expect(first).toMatchObject({ rowsRead: 1, versionCreated: true })
    expect(await collectRows(lakeStorage.readRows({ datasetId: keyedOrdersDataset.id }))).toEqual(
      []
    )
    expect(
      await syncRunsStorage.getById({ projectId: "project-1", id: "run_initial_noop" })
    ).toMatchObject({
      status: "succeeded",
      rowsRead: 1,
      checkpoint: storedErpCheckpoint({ cursor: "event-1" }),
      output: { datasetId: keyedOrdersDataset.id, versionId: first.version?.versionId },
    })

    const next = await runSyncJob({ runtime, job: { id: "run_next_noop", syncId: sync.id } })

    expect(next).toMatchObject({ versionCreated: false, version: first.version })
    expect(await lakeStorage.listVersions(keyedOrdersDataset.id)).toHaveLength(1)
  })

  test("rejects a stale requested merge version before connecting to the source", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    const syncRunsStorage = createSyncRunStorage()
    await lakeStorage.createDataset(keyedOrdersDataset)
    const seed = await lakeStorage.beginMerge({ dataset: keyedOrdersDataset })
    await seed.writeChanges([change.upsert({ orderId: "ord_1", status: "open" })])
    await seed.commit()

    let connectorCalls = 0
    let readCalls = 0
    const sync = defineSync("sync-keyed-orders", { mode: "merge" })
      .from(erpDb)
      .read(() => {
        readCalls += 1
        return [change.upsert({ orderId: "ord_2", status: "open" })]
      })
      .intoDataset(keyedOrdersDataset)

    await expect(
      runSyncJob({
        runtime: createRuntime({
          sync,
          syncRunsStorage,
          lakeStorage,
          onConnect() {
            connectorCalls += 1
          },
        }),
        job: {
          id: "run_stale_request",
          syncId: sync.id,
          expectedLatestVersionId: "stale-version",
        },
      })
    ).rejects.toThrow("Optimistic merge start failed")

    expect(connectorCalls).toBe(0)
    expect(readCalls).toBe(0)
    expect(
      await syncRunsStorage.getById({ projectId: "project-1", id: "run_stale_request" })
    ).toMatchObject({ status: "failed", rowsRead: 0 })
    expect(await lakeStorage.listVersions(keyedOrdersDataset.id)).toHaveLength(1)
  })

  test("does not advance checkpoints from failed runs", async () => {
    const syncRunsStorage = createSyncRunStorage()
    await startSyncRun(syncRunsStorage, {
      id: "run_previous",
      projectId: "project-1",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "append",
      startedAt: new Date("2026-04-06T15:00:00.000Z"),
    })
    await syncRunsStorage.finish({
      id: "run_previous",
      projectId: "project-1",
      status: "succeeded",
      finishedAt: new Date("2026-04-06T15:00:01.000Z"),
      rowsRead: 1,
      output: {
        datasetId: "raw.erp.orders",
        versionId: "ver_previous",
      },
      checkpoint: { cursor: "cursor-1" },
    })

    let shouldFail = true
    const seenCheckpoints: Array<{ cursor: string } | undefined> = []
    const sync = defineSync("sync-orders", { mode: "append" })
      .checkpoint<{ cursor: string }>()
      .from(erpDb)
      .read((_client, context) => {
        seenCheckpoints.push(context.checkpoint ? structuredClone(context.checkpoint) : undefined)
        if (shouldFail) {
          context.setCheckpoint({ cursor: "cursor-bad" })
          return [42]
        }

        context.setCheckpoint({ cursor: "cursor-2" })
        return [{ orderId: "ord_1" }]
      })
      .intoDataset(rawOrdersDataset)

    await expect(
      runSyncJob({
        runtime: createRuntime({
          sync,
          syncRunsStorage,
        }),
        job: {
          id: "run_failed",
          syncId: "sync-orders",
        },
      })
    ).rejects.toThrow("returned an invalid row")

    const failedRun = await syncRunsStorage.getById({
      projectId: "project-1",
      id: "run_failed",
    })
    expect(failedRun?.checkpoint).toBeUndefined()

    shouldFail = false
    await runSyncJob({
      runtime: createRuntime({
        sync,
        syncRunsStorage,
      }),
      job: {
        id: "run_succeeded",
        syncId: "sync-orders",
      },
    })

    const succeededRun = await syncRunsStorage.getById({
      projectId: "project-1",
      id: "run_succeeded",
    })
    expect(seenCheckpoints).toEqual([{ cursor: "cursor-1" }, { cursor: "cursor-1" }])
    expect(succeededRun?.checkpoint).toEqual(storedErpCheckpoint({ cursor: "cursor-2" }))
  })

  test("rejects non-JSON checkpoint values", async () => {
    const syncRunsStorage = createSyncRunStorage()
    const sync = defineSync("sync-orders", { mode: "append" })
      .checkpoint<unknown>()
      .from(erpDb)
      .read((_client, context) => {
        context.setCheckpoint(new Date("2026-04-06T15:00:00.000Z"))
        return [{ orderId: "ord_1" }]
      })
      .intoDataset(rawOrdersDataset)

    await expect(
      runSyncJob({
        runtime: createRuntime({
          sync,
          syncRunsStorage,
        }),
        job: {
          id: "run_1",
          syncId: "sync-orders",
        },
      })
    ).rejects.toThrow("checkpoint must be a JSON value")

    const run = await syncRunsStorage.getById({
      projectId: "project-1",
      id: "run_1",
    })
    expect(run).toMatchObject({
      status: "failed",
      rowsRead: 0,
    })
    expect(run?.checkpoint).toBeUndefined()
  })

  test("writes the running record before connector execution", async () => {
    const syncRunsStorage = createSyncRunStorage()
    let seenStatus: string | undefined

    const sync = defineSync("sync-orders")
      .from(erpDb)
      .read(() => [])
      .intoDataset(rawOrdersDataset)

    const runtime = createRuntime({
      sync,
      syncRunsStorage,
      onConnect: async () => {
        seenStatus = (
          await syncRunsStorage.getById({
            projectId: "project-1",
            id: "run_1",
          })
        )?.status
      },
    })

    await runSyncJob({
      runtime,
      job: {
        id: "run_1",
        syncId: "sync-orders",
      },
    })

    expect(seenStatus).toBe("running")
  })

  test("marks the run failed and commits nothing when a row is invalid", async () => {
    const syncRunsStorage = createSyncRunStorage()
    const lakeStorage = new InMemoryLakeStorage()

    const sync = defineSync("sync-orders")
      .from(erpDb)
      .read(() => [{ orderId: "ord_1" }, 42])
      .intoDataset(rawOrdersDataset)

    await expect(
      runSyncJob({
        runtime: createRuntime({ sync, syncRunsStorage, lakeStorage }),
        job: {
          id: "run_1",
          syncId: "sync-orders",
        },
      })
    ).rejects.toThrow("returned an invalid row at item 2")

    expect(await lakeStorage.getLatestVersion(rawOrdersDataset.id)).toBeNull()

    const run = await syncRunsStorage.getById({
      projectId: "project-1",
      id: "run_1",
    })
    expect(run).toMatchObject({
      status: "failed",
      rowsRead: 1,
      error: {
        code: "sync.execution_failed",
        message: "Sync execution failed. Dataset 'raw.erp.orders' rows must be plain objects.",
        retryable: false,
        at: expect.any(String),
        details: {
          syncId: "sync-orders",
          runId: "run_1",
          datasetId: "raw.erp.orders",
        },
      },
    })
  })

  test("rejects unsupported top-level read results", async () => {
    const syncRunsStorage = createSyncRunStorage()
    const sync = defineSync("sync-orders")
      .from(erpDb)
      .read(() => 42)
      .intoDataset(rawOrdersDataset)

    await expect(
      runSyncJob({
        runtime: createRuntime({
          sync,
          syncRunsStorage,
        }),
        job: {
          id: "run_1",
          syncId: "sync-orders",
        },
      })
    ).rejects.toThrow("returned an unsupported read result")

    const run = await syncRunsStorage.getById({
      projectId: "project-1",
      id: "run_1",
    })
    expect(run).toMatchObject({
      status: "failed",
      rowsRead: 0,
      error: {
        code: "sync.execution_failed",
        message: "Sync execution failed.",
        retryable: false,
        at: expect.any(String),
        details: {
          syncId: "sync-orders",
          runId: "run_1",
          datasetId: "raw.erp.orders",
        },
      },
    })
  })

  test("lets sync read handlers store blobs and return validated fileRefs", async () => {
    const syncRunsStorage = createSyncRunStorage()
    const blobStorage = new InMemoryBlobStorage()
    const body = new TextEncoder().encode("hello from a synced document")
    let storedFileRef: FileRef | undefined

    const sync = defineSync("sync-docs")
      .from(erpDb)
      .read(async (_client, context) => {
        const fileRef = await context.blobs.put({
          body,
          fileName: "hello.txt",
          mediaType: "text/plain",
          logicalPath: "docs/hello.txt",
        })
        storedFileRef = fileRef

        return [{ id: "doc_1", attachment: fileRef }]
      })
      .intoDataset(rawDocsDataset)

    const runtime = createRuntime({
      sync,
      syncRunsStorage,
      blobStorage,
    })

    const result = await runSyncJob({
      runtime,
      job: {
        id: "run_blob_ingestion",
        syncId: "sync-docs",
      },
    })

    expect(result.rowsRead).toBe(1)
    expect(storedFileRef).toBeDefined()

    const fileRef = storedFileRef!
    await expect(blobStorage.stat(fileRef.blobId)).resolves.toEqual({
      blobId: fileRef.blobId,
      digest: fileRef.digest,
      sizeBytes: fileRef.sizeBytes,
    })

    const rows = await collectRows(runtime.lakeStorage.readRows({ datasetId: rawDocsDataset.id }))
    expect(rows).toEqual([{ id: "doc_1", attachment: fileRef }])

    const run = await syncRunsStorage.getById({
      projectId: "project-1",
      id: "run_blob_ingestion",
    })
    expect(run).toMatchObject({
      status: "succeeded",
      rowsRead: 1,
      output: {
        datasetId: "raw.docs",
        versionId: result.version!.versionId,
      },
    })
  })

  // A stopped worker says nothing about the run. Finish it on an aborted signal to watch this fail.
  test("leaves the run running when the signal aborts during iteration", async () => {
    const controller = new AbortController()
    const syncRunsStorage = createSyncRunStorage()

    const sync = defineSync("sync-orders")
      .from(erpDb)
      .read(async function* () {
        yield { orderId: "ord_1" }
        controller.abort()
        yield { orderId: "ord_2" }
      })
      .intoDataset(rawOrdersDataset)

    await expect(
      runSyncJob({
        runtime: createRuntime({
          sync,
          syncRunsStorage,
        }),
        job: {
          id: "run_1",
          syncId: "sync-orders",
        },
        signal: controller.signal,
      })
    ).rejects.toThrow()

    const run = await syncRunsStorage.getById({
      projectId: "project-1",
      id: "run_1",
    })
    expect(run).toMatchObject({ status: "running" })
    expect(run?.error).toBeUndefined()
    expect(run?.finishedAt).toBeUndefined()
  })

  test("forwards optimistic commit expectations and keeps rowsRead distinct from version rowCount", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    await lakeStorage.createDataset(rawOrdersDataset)

    const seedWrite = await lakeStorage.beginWrite({
      dataset: rawOrdersDataset,
      mode: "snapshot",
    })
    await seedWrite.writeRows([{ orderId: "existing" }])
    const initialVersion = await seedWrite.commit()

    const sync = defineSync("sync-orders", { mode: "append" })
      .from(erpDb)
      .read(() => [{ orderId: "ord_1" }, { orderId: "ord_2" }])
      .intoDataset(rawOrdersDataset)

    const result = await runSyncJob({
      runtime: createRuntime({
        sync,
        lakeStorage,
      }),
      job: {
        id: "run_1",
        syncId: "sync-orders",
        expectedLatestVersionId: initialVersion.versionId,
      },
    })

    expect(result.rowsRead).toBe(2)
    expect(result.version!.rowCount).toBe(3)
    expect(result.version!.parentVersionId).toBe(initialVersion.versionId)
  })

  test("surfaces bookkeeping failures after the lake commit clearly", async () => {
    const delegate = createSyncRunStorage()
    const syncRunsStorage: SyncRunStorage = {
      joins: delegate.joins,
      queue(input) {
        return delegate.queue(input)
      },
      claimNext(input) {
        return delegate.claimNext(input)
      },
      renew(input) {
        return delegate.renew(input)
      },
      handBack(input) {
        return delegate.handBack(input)
      },
      startOrReclaim(input) {
        return delegate.startOrReclaim(input)
      },
      confirmExecutionOwnership(input) {
        return delegate.confirmExecutionOwnership(input)
      },
      listLost(input) {
        return delegate.listLost(input)
      },
      releaseExecution(input) {
        return delegate.releaseExecution(input)
      },
      prepareCommit(input) {
        return delegate.prepareCommit(input)
      },
      finish(input) {
        if (input.status === "succeeded") {
          throw new Error("finish exploded")
        }

        return delegate.finish(input)
      },
      getById(params) {
        return delegate.getById(params)
      },
      list(input) {
        return delegate.list(input)
      },
      listLatestBySyncIds(input) {
        return delegate.listLatestBySyncIds(input)
      },
      listLatestByConnection(input) {
        return delegate.listLatestByConnection(input)
      },
      oldestQueued(input) {
        return delegate.oldestQueued(input)
      },
      lockRunId(params) {
        return delegate.lockRunId(params)
      },
      getRequested(params) {
        return delegate.getRequested(params)
      },
    }
    registerSyncRunStorage(syncRunsStorage, executionsByRunStorage.get(delegate)!)

    const lakeStorage = new InMemoryLakeStorage()
    const finishedRuns: SyncRunRecord[] = []
    const sync = defineSync("sync-orders")
      .from(erpDb)
      .read(() => [{ orderId: "ord_1" }])
      .intoDataset(rawOrdersDataset)

    await expect(
      runSyncJob({
        runtime: createRuntime({
          sync,
          syncRunsStorage,
          lakeStorage,
        }),
        job: {
          id: "run_1",
          syncId: "sync-orders",
        },
        onRunFinished(run) {
          finishedRuns.push(run)
        },
      })
    ).rejects.toMatchObject({
      code: "internal.unexpected",
      message: expect.stringContaining("failed to finalize sync run 'run_1'"),
      details: {
        syncId: "sync-orders",
        runId: "run_1",
        datasetId: "raw.erp.orders",
        versionId: expect.any(String),
      },
    })

    const latestVersion = await lakeStorage.getLatestVersion("raw.erp.orders")
    expect(latestVersion?.producer).toEqual({
      kind: "sync",
      id: "sync-orders",
      runId: "run_1",
    })

    const run = await delegate.getById({
      projectId: "project-1",
      id: "run_1",
    })
    expect(run?.status).toBe("running")
    expect(finishedRuns).toHaveLength(0)
  })
})
