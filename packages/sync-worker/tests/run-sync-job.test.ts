import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import type {
  BlobStorage,
  DatasetDefinition,
  DatasetRow,
  FileRef,
  JsonValue,
  LakeStorage,
  SixbBranch,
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
import {
  claimTestRun,
  dieLogging,
  readLoggedEvents,
  replaceRunWrites,
  startTestRun,
} from "@sixb/core/testing"
import { runSyncJob as runSyncJobWithDurableRun } from "../src/run-sync-job"
import type { RunSyncJobInput, SyncWorkerContext } from "../src/types"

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

/** The worker's context over a whole in-memory storage, which the tests queue runs in. */
type TestRuntime = SyncWorkerContext & { readonly storage: InMemoryStorage }

function createRuntime(options: {
  sync: SyncDefinition
  storage?: InMemoryStorage
  lakeStorage?: LakeStorage
  blobStorage?: BlobStorage
  client?: unknown
  onConnect?: () => Promise<void> | void
  branch?: SixbBranch
}): TestRuntime {
  const storage = options.storage ?? new InMemoryStorage()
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
    branch: options.branch ?? null,
    storage,
    syncRunsStorage: storage.syncRuns,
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

interface TestSyncJob {
  readonly id: string
  readonly syncId: string
  readonly expectedLatestVersionId?: string
  readonly commitMessage?: string
}

type TestRunSyncJobInput = Omit<RunSyncJobInput, "claim" | "correlationId" | "runtime"> & {
  readonly runtime: TestRuntime
  readonly job: TestSyncJob
}

async function queueTestSyncRun(runtime: TestRuntime, job: TestSyncJob) {
  const existing = await runtime.syncRunsStorage.getById({ projectId: runtime.id, id: job.id })
  if (existing) return existing

  const sync = runtime.syncs.getById(job.syncId)
  if (!sync) throw new Error(`[Test] Unknown Sync '${job.syncId}'.`)
  const executionId = `exec:${job.id}`
  await runtime.storage.executions.create({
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
  return runSyncJobWithDurableRun({ ...options, claim, correlationId: `correlation:${run.id}` })
}

async function startSyncRun(
  storage: InMemoryStorage,
  input: {
    readonly id: string
    readonly projectId: string
    readonly syncId: string
    readonly datasetId: string
    readonly mode: "snapshot" | "append" | "merge"
  }
) {
  const executionId = `exec:${input.id}`
  await storage.executions.create({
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
  await storage.syncRuns.queue({ ...input, executionId })
  return startTestRun(storage.syncRuns, input)
}

async function collectRows(rows: AsyncIterable<DatasetRow>): Promise<DatasetRow[]> {
  const result: DatasetRow[] = []
  for await (const row of rows) {
    result.push(row)
  }
  return result
}

afterEach(() => {
  setSystemTime()
})

/** What the log says of how the project's runs ended. */
async function finishedEvents(storage: InMemoryStorage) {
  const events = await readLoggedEvents(storage, "project-1")
  return events.filter((event) => event.type === "sync.run.finished")
}

/** What the log says of a run that ended, its process having died once logging `diesLogging`. */
async function history(diesLogging?: string): Promise<readonly string[]> {
  const storage = new InMemoryStorage()
  const sync = defineSync("sync-orders")
    .from(erpDb)
    .read(() => [{ orderId: "ord_1" }])
    .intoDataset(rawOrdersDataset)
  const runtime = createRuntime({ sync, storage })
  const first = diesLogging === undefined ? null : dieLogging(storage, diesLogging)

  await runSyncJob({ runtime, job: { id: "run_1", syncId: sync.id } }).catch(() => {})
  if (first) {
    expect(first.died).toBe(true)
    first.revive()

    // Past the lease of the process that died.
    setSystemTime(Date.now() + 120_000)
    await runSyncJob({ runtime, job: { id: "run_1", syncId: sync.id } })
  }

  return (await readLoggedEvents(storage, "project-1")).map((event) => event.type)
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

    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
    const runtime = createRuntime({ sync, storage })

    const result = await runSyncJob({
      runtime,
      job: {
        id: "run_1",
        syncId: "sync-orders",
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
    expect(await finishedEvents(storage)).toMatchObject([
      { payload: { runId: run?.id, status: run?.status } },
    ])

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
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
    await startSyncRun(storage, {
      id: "run_previous",
      projectId: "project-1",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "append",
    })
    await syncRunsStorage.finish({
      id: "run_previous",
      projectId: "project-1",
      status: "succeeded",
      finishedAt: new Date(),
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
        storage,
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

  describe("an append sync on a branch", () => {
    /** Tickets read from a till that issued `issued`, by a sync that remembers the last one it read. */
    function tillSync(issued: number[], mode: "append" | "snapshot" = "append") {
      return defineSync("sync-tickets", { mode })
        .checkpoint<{ last: number }>()
        .from(erpDb)
        .read(async (_client, { checkpoint, setCheckpoint }) => {
          const found = issued.filter((ticket) => ticket > (checkpoint?.last ?? 0))
          if (found.length > 0) setCheckpoint({ last: found.at(-1)! })
          return found.map((ticket) => ({ orderId: String(ticket) }))
        })
        .intoDataset(rawSingleDataset)
    }

    /** Production's runs up to the copy of its storage, then those up to the copy of its lake. */
    async function branched(runs: {
      readonly before: number[][]
      readonly between: number[][]
      readonly mode?: "append" | "snapshot"
    }) {
      const issued: number[] = []
      const sync = tillSync(issued, runs.mode)
      const production = createRuntime({ sync })
      let ran = 0
      // Each write at a time of its own: the lake lists versions by it.
      let minute = 0
      const tick = () => {
        minute += 1
        setSystemTime(new Date(Date.UTC(2026, 11, 26, 10, minute)))
      }
      const run = async (runtime: TestRuntime, tickets: readonly number[]) => {
        issued.push(...tickets)
        ran += 1
        tick()
        await runSyncJob({ runtime, job: { id: `run-${ran}`, syncId: sync.id } }).catch(() => {})
        return runtime.syncRunsStorage.getById({ projectId: runtime.id, id: `run-${ran}` })
      }

      for (const tickets of runs.before) await run(production, tickets)
      await production.storage.branches!.create("feature/tickets")
      for (const tickets of runs.between) await run(production, tickets)

      const branch = createRuntime({
        sync,
        branch: { name: "feature/tickets", copy: "feature/tickets@1a2b3c4d" },
        storage: await production.storage.branches!.open("feature/tickets"),
        lakeStorage: production.lakeStorage,
      })
      const held = async () =>
        (await collectRows(branch.lakeStorage.readRows({ datasetId: rawSingleDataset.id })))
          .map((row) => Number(row.orderId))
          .sort()
      return {
        run: (tickets: readonly number[]) => run(branch, tickets),
        held,
        /** Another writer of the dataset adds `count` versions, each a ticket of its own. */
        async othersWrite(count: number) {
          for (let ticket = 1_001; ticket <= 1_000 + count; ticket += 1) {
            tick()
            const write = await branch.lakeStorage.beginWrite({
              dataset: rawSingleDataset,
              mode: "append",
              producer: { kind: "sync", id: "sync-refunds", runId: `refunds-${ticket}` },
            })
            await write.writeRows([{ orderId: String(ticket) }])
            await write.commit()
          }
        },
      }
    }

    // Guard check: compare with the run that wrote the newest version instead of the version the copied
    // run ended on, in `assertCopyHoldsPosition`: the copy knows production's last run alone, which wrote
    // nothing, and the branch is refused.
    test.each([
      ["wrote rows", [[1, 2]]],
      ["found nothing new", [[1, 2], [], []]],
    ])("goes on from production's last run when it %s", async (_case, before) => {
      const { run, held } = await branched({ before, between: [] })

      expect(await run([3])).toMatchObject({ status: "succeeded", rowsRead: 1 })
      expect(await run([])).toMatchObject({ status: "succeeded", rowsRead: 0 })
      expect(await run([4])).toMatchObject({ status: "succeeded", rowsRead: 1 })
      expect(await held()).toEqual([1, 2, 3, 4])
    })

    // Guard check: take any producer for the sync's own in `assertCopyHoldsPosition`: a dataset several
    // syncs write is refused on every branch.
    test("goes on when only others wrote the dataset since", async () => {
      const { run, othersWrite } = await branched({ before: [[1]], between: [] })
      await othersWrite(2)

      expect(await run([2])).toMatchObject({ status: "succeeded", rowsRead: 1 })
    })

    // Guard check: read the 200 newest versions alone in `newestVersions` (core,
    // `datasets/produced-version.ts`): production's run is past them, and its ticket is added twice.
    test("is refused however many versions others added since", async () => {
      const { run, othersWrite } = await branched({ before: [[1]], between: [[2]] })
      await othersWrite(250)

      expect(await run([3])).toMatchObject({ status: "failed", error: { code: "branch.refused" } })
    })

    // Guard check: drop the mode from `assertCopyHoldsPosition`: a sync that replaces the rows it reads
    // again is refused for nothing.
    test("is the only one refused: a snapshot runs all the same", async () => {
      const { run } = await branched({ before: [[1]], between: [[2]], mode: "snapshot" })

      expect(await run([3])).toMatchObject({ status: "succeeded" })
    })

    // Guard check: drop `assertCopyHoldsPosition` from `commitRun`: the branch reads from the older
    // position, and the dataset holds the last ticket twice.
    test.each([
      ["had a checkpoint", [[1]]],
      ["had read nothing yet", [[]]],
      ["had never run", []],
    ])(
      "is refused when production added rows as its data was copied, and %s",
      async (_case, before) => {
        const { run, held } = await branched({ before, between: [[2]] })
        const rows = await held()

        const refused = await run([3])

        expect(refused).toMatchObject({ status: "failed", error: { code: "branch.refused" } })
        expect(refused?.error?.message).toContain(
          "production ran sync 'sync-tickets' while its data was copied"
        )
        expect(await held()).toEqual(rows)
      }
    )
  })

  test("streams ordered merge changes and stores the successful checkpoint", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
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
      runtime: createRuntime({ sync, storage, lakeStorage }),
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
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
    const sync = defineSync("sync-keyed-orders", { mode: "merge" })
      .checkpoint<{ cursor: string }>()
      .from(erpDb)
      .read(function* (_client, context) {
        yield change.delete({ orderId: "missing" })
        context.setCheckpoint({ cursor: "event-1" })
      })
      .intoDataset(keyedOrdersDataset)
    const runtime = createRuntime({ sync, storage, lakeStorage })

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
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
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
          storage,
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
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
    await startSyncRun(storage, {
      id: "run_previous",
      projectId: "project-1",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "append",
    })
    await syncRunsStorage.finish({
      id: "run_previous",
      projectId: "project-1",
      status: "succeeded",
      finishedAt: new Date(),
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
          storage,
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
        storage,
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
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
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
          storage,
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
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
    let seenStatus: string | undefined

    const sync = defineSync("sync-orders")
      .from(erpDb)
      .read(() => [])
      .intoDataset(rawOrdersDataset)

    const runtime = createRuntime({
      sync,
      storage,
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
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
    const lakeStorage = new InMemoryLakeStorage()

    const sync = defineSync("sync-orders")
      .from(erpDb)
      .read(() => [{ orderId: "ord_1" }, 42])
      .intoDataset(rawOrdersDataset)

    await expect(
      runSyncJob({
        runtime: createRuntime({ sync, storage, lakeStorage }),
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
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
    const sync = defineSync("sync-orders")
      .from(erpDb)
      .read(() => 42)
      .intoDataset(rawOrdersDataset)

    await expect(
      runSyncJob({
        runtime: createRuntime({
          sync,
          storage,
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
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns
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
      storage,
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
    const storage = new InMemoryStorage()
    const syncRunsStorage = storage.syncRuns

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
          storage,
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

  // Removal proof: log the events in `finishRun` once its transaction committed, or say
  // `sync.run.started` only for a claim that starts the run.
  test.each(["sync.run.started", "dataset.version.committed", "sync.run.finished"])(
    "says all that happened once, whoever dies logging %s",
    async (type) => {
      const undisturbed = await history()
      expect(undisturbed).toContain(type)

      expect(await history(type)).toEqual(undisturbed)
    }
  )

  test("surfaces bookkeeping failures after the lake commit clearly", async () => {
    const storage = new InMemoryStorage()
    replaceRunWrites(storage, "syncRuns", (runs) => ({
      finish: async (input) => {
        if (input.status === "succeeded") throw new Error("finish exploded")
        return runs.finish(input)
      },
    }))

    const lakeStorage = new InMemoryLakeStorage()
    const sync = defineSync("sync-orders")
      .from(erpDb)
      .read(() => [{ orderId: "ord_1" }])
      .intoDataset(rawOrdersDataset)

    await expect(
      runSyncJob({
        runtime: createRuntime({
          sync,
          storage,
          lakeStorage,
        }),
        job: {
          id: "run_1",
          syncId: "sync-orders",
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

    const run = await storage.syncRuns.getById({
      projectId: "project-1",
      id: "run_1",
    })
    expect(run?.status).toBe("running")
    expect(await finishedEvents(storage)).toEqual([])
  })
})
