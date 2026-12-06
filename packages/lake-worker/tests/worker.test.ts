import { afterEach, describe, expect, jest, test } from "bun:test"
import {
  change,
  col,
  defineDataset,
  defineObjectType,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  type LakeMaintenanceOptions,
  prop,
  type SixbErrorContext,
  SixbHost,
} from "@sixb/core"
import type { LakeMaintenance, LakeRetentionReport } from "@sixb/core/lake-storage"
import type { PutJobInput } from "@sixb/core/storage"
import { createTestingScope } from "../../core/src/execution/scopes"
import { LakeWorker, type LakeWorkerOptions } from "../src"

const Room = defineObjectType({
  id: "Room",
  name: "Room",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const rooms = defineDataset("raw.rooms", { schema: [col("id", "string")] })

const people = defineDataset("raw.people", {
  schema: [col("id", "string"), col("name", "string")],
  primaryKey: "id",
})

const PROJECT_ID = "lake-project"
const MINUTE = 60_000

const REPORT: LakeRetentionReport = {
  dryRun: false,
  keepVersionsForMs: 0,
  deleteFilesAfterMs: 0,
  expiredVersions: 0,
  keptVersions: 0,
  deletedFiles: 0,
  orphanedFiles: 0,
  hasMore: false,
}

/** A provider whose passes wait for the test to settle them, one at a time. */
class ControlledLakeStorage extends InMemoryLakeStorage {
  readonly passes: {
    resolve(report?: Partial<LakeRetentionReport>): void
    reject(error: Error): void
  }[] = []

  readonly maintenance: LakeMaintenance = {
    applyRetention: () =>
      new Promise<LakeRetentionReport>((resolve, reject) => {
        this.passes.push({ resolve: (report) => resolve({ ...REPORT, ...report }), reject })
      }),
    describeStorage: async () => [],
  }
}

const workers: LakeWorker[] = []
const lakes: ControlledLakeStorage[] = []

afterEach(async () => {
  // A pass a failing test left open would otherwise keep its worker from stopping.
  for (const lake of lakes.splice(0)) for (const pass of lake.passes) pass.resolve()
  await Promise.all(workers.splice(0).map((worker) => worker.stop()))
  jest.useRealTimers()
})

function createHost(
  input: {
    ingest?: boolean
    lakeMaintenance?: LakeMaintenanceOptions
    errors?: SixbErrorContext[]
  } = {}
) {
  const lakeStorage = new ControlledLakeStorage()
  lakes.push(lakeStorage)
  const sixb = new SixbHost({
    id: PROJECT_ID,
    ontology: [Room],
    datasets: input.ingest ? [rooms, people] : [rooms],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    queues: new InMemoryQueues(),
    lakeStorage,
    lakeMaintenance: input.lakeMaintenance,
    blobStorage: new InMemoryBlobStorage(),
    onError: (_error, context) => {
      input.errors?.push(context)
    },
  })

  return { sixb, lakeStorage, jobs: sixb.storage.jobs }
}

async function start(sixb: SixbHost, options?: LakeWorkerOptions) {
  const worker = new LakeWorker(sixb, options)
  workers.push(worker)
  await worker.start()
  return worker
}

/** Stores a delivery as `ingest` does, leaving its flush to the worker under test. */
async function ingestPerson(sixb: SixbHost, id: string) {
  await sixb.storage.datasetIngest?.append({
    projectId: PROJECT_ID,
    datasetId: people.id,
    executionId: `exec-${id}`,
    correlationId: `corr-${id}`,
    definitionHash: "definition-1",
    changes: [change.upsert(person(id))],
  })
}

function person(id: string) {
  return { id, name: `Person ${id}` }
}

/** Asks for a flush for what waits, as the orchestrator's `ingest` pass does. */
async function askLikeTheIngestPass(sixb: SixbHost) {
  const summaries = await sixb.storage.datasetIngest!.summarize({ projectId: PROJECT_ID })

  for (const { request, pendingDeliveries, leaseExpiresAt } of summaries) {
    if (pendingDeliveries > 0 && leaseExpiresAt === null) await putFlush(sixb, request)
  }
}

const flushRef = (request: number) => ({
  projectId: PROJECT_ID,
  kind: "dataset.ingest.flush",
  key: `${people.id}:${request}`,
})

async function putFlush(sixb: SixbHost, request: number) {
  await sixb.storage.jobs.put({ ...flushRef(request), payload: { datasetId: people.id } })
}

const retentionRef = (intervalStart: string) => ({
  projectId: PROJECT_ID,
  kind: "lake.retention",
  key: intervalStart,
})

async function putRetention(sixb: SixbHost, intervalStart: string) {
  await sixb.storage.jobs.put({ ...retentionRef(intervalStart), payload: { intervalStart } })
}

/** The jobs the worker asks for again, with `replace`, as it asks. */
function recordAgain(sixb: SixbHost): PutJobInput[] {
  const again: PutJobInput[] = []
  const put = sixb.storage.jobs.put.bind(sixb.storage.jobs)
  sixb.storage.jobs.put = async (input) => {
    if (input.replace) again.push(input)
    await put(input)
  }
  return again
}

/** Lets the worker's idle look pass: with nothing ready, it looks again a second later. */
async function nextLook(): Promise<void> {
  jest.advanceTimersByTime(1_000)
  await settle()
}

/** Waits a bounded number of event-loop turns: fake timers freeze the clock a timeout would use. */
async function eventually(predicate: () => boolean, turns = 500): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    if (predicate()) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error("Condition not reached.")
}

/** A few event-loop turns, for the promises a timer started. */
async function settle(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/** As `eventually`, for a condition read from storage. */
async function eventuallyAsync(predicate: () => Promise<boolean>, turns = 500): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    if (await predicate()) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error("Condition not reached.")
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const warn = console.warn
  console.warn = () => {}
  try {
    return await run()
  } finally {
    console.warn = warn
  }
}

describe("LakeWorker", () => {
  // Reproduce: drop DEFAULT_CONCURRENCY from `slots` in worker.ts.
  test("runs four jobs at once unless told otherwise", () => {
    const { sixb } = createHost()

    expect(new LakeWorker(sixb).concurrency).toBe(4)
    expect(new LakeWorker(sixb, { concurrency: 3 }).concurrency).toBe(3)
  })

  // Reproduce: set DEFAULT_CONCURRENCY to 1 in worker.ts, and the flush waits behind the run; or
  // drop the `retentionRunning` check, and each request takes a slot and runs beside the first.
  test("flushes ingested changes beside a retention run, and runs one retention at a time", async () => {
    jest.useFakeTimers()
    const { sixb, lakeStorage } = createHost({ ingest: true })
    const now = Date.now()

    // More requests than slots: one runs, the others find it running and leave it the work.
    for (let minutes = 4; minutes >= 0; minutes -= 1) {
      await putRetention(sixb, new Date(now - minutes * MINUTE).toISOString())
    }
    await start(sixb)
    await eventually(() => lakeStorage.passes.length === 1)

    await ingestPerson(sixb, "1")
    await putFlush(sixb, 0)
    await nextLook()
    await eventuallyAsync(async () => (await lakeStorage.listVersions(people.id)).length === 1)

    lakeStorage.passes[0]!.resolve()
    await settle(50)
    expect(lakeStorage.passes).toHaveLength(1)
  })

  // Reproduce: read the retention runtime alone, and refuse a host that does not run it.
  test("flushes a dataset that can be ingested, without retention", async () => {
    const { sixb, lakeStorage } = createHost({
      ingest: true,
      lakeMaintenance: { enabled: false },
    })

    await ingestPerson(sixb, "1")
    await putFlush(sixb, 0)
    await start(sixb)

    await eventuallyAsync(async () => (await lakeStorage.listVersions(people.id)).length === 1)
  })

  // Reproduce: throw from the flush handler's catch in worker.ts; the store fails the job at its
  // fifth attempt, and a request whose key it keeps is never asked for again.
  test("retries a failing flush sooner at first, and never fails its job", async () => {
    jest.useFakeTimers()
    const errors: SixbErrorContext[] = []
    const { sixb, lakeStorage, jobs } = createHost({ ingest: true, errors })
    const again = recordAgain(sixb)

    const beginMerge = lakeStorage.beginMerge.bind(lakeStorage)
    let offline = true
    lakeStorage.beginMerge = async (input) => {
      if (offline) throw new Error("lake offline")
      return beginMerge(input)
    }

    await ingestPerson(sixb, "1")
    await putFlush(sixb, 0)
    await start(sixb)

    await quietly(async () => {
      await eventually(() => again.length === 1)
      expect(again[0]).toMatchObject({ ...flushRef(0), delayMs: 1_000 })

      jest.advanceTimersByTime(1_000)
      await settle()
      await nextLook()
      await eventually(() => again.length === 2)
      expect(again[1]).toMatchObject({ ...flushRef(0), delayMs: 2_000 })

      offline = false
      jest.advanceTimersByTime(2_000)
      await settle()
      await nextLook()
      await eventuallyAsync(async () => (await lakeStorage.listVersions(people.id)).length === 1)
    })

    expect(await jobs.get(flushRef(0))).toMatchObject({ state: "done" })
    expect(errors).toEqual([])
  })

  // Reproduce: count the failures from `job.attempt` in the flush handler's catch; each try is a
  // new job at its first attempt, and a refused lease is tried again every second, for good.
  test("backs off a flush that storage refuses before it can hold the dataset", async () => {
    jest.useFakeTimers()
    const { sixb, lakeStorage } = createHost({ ingest: true })
    const again = recordAgain(sixb)
    const inbox = sixb.storage.datasetIngest!
    const acquire = inbox.acquire.bind(inbox)
    let offline = true
    inbox.acquire = async (input) => {
      if (offline) throw new Error("storage offline")
      return acquire(input)
    }

    await ingestPerson(sixb, "1")
    await putFlush(sixb, 0)
    await start(sixb)

    await quietly(async () => {
      for (const [index, delayMs] of [1_000, 2_000, 4_000].entries()) {
        await eventually(() => again.length === index + 1)
        expect(again[index]).toMatchObject({ delayMs, payload: { failures: index + 1 } })
        if (index === 2) offline = false
        jest.advanceTimersByTime(delayMs)
        await settle()
        await nextLook()
      }
      await eventuallyAsync(async () => (await lakeStorage.listVersions(people.id)).length === 1)
    })
  })

  // The job that resumes a dead flush's batch runs under the open request, which only a new batch
  // moves. Past its budget, asking again under that request names the job itself, which storage
  // keeps a day: the delivery joins the request, the `ingest` pass asks under the same key, and
  // nothing flushes the dataset until storage forgets the job.
  // Reproduce: leave `request` as it is in `handOver` (provider.ts).
  test("a job that resumes a batch and spends its budget leaves a job for what came after", async () => {
    jest.useFakeTimers()
    const { sixb, lakeStorage } = createHost({ ingest: true })
    const inbox = sixb.storage.datasetIngest!

    await ingestPerson(sixb, "1")

    const dead = await inbox.acquire({
      projectId: PROJECT_ID,
      datasetId: people.id,
      owner: "dead-flush",
      leaseMs: 0,
    })
    if (!dead.acquired) throw new Error("expected the test to hold the lease")
    await inbox.takeBatch({ lease: dead.lease, flushId: "flush_dead", maxChanges: 10 })

    // The resumed batch takes the whole budget, and a delivery arrives while it does.
    const handler = sixb.withScope(createTestingScope({ projectId: PROJECT_ID }))
    const beginMerge = lakeStorage.beginMerge.bind(lakeStorage)
    lakeStorage.beginMerge = async (input) => {
      lakeStorage.beginMerge = beginMerge
      jest.setSystemTime(new Date(Date.now() + 31_000))
      await handler.datasets.ingest(people, { changes: [change.upsert(person("2"))] })
      return beginMerge(input)
    }

    await askLikeTheIngestPass(sixb)
    await start(sixb)

    await eventuallyAsync(async () => (await lakeStorage.listVersions(people.id)).length >= 1)
    await askLikeTheIngestPass(sixb)
    await nextLook()

    await eventuallyAsync(async () => (await lakeStorage.listVersions(people.id)).length === 2)
    expect(await inbox.summarize({ projectId: PROJECT_ID })).toEqual([])
  })

  // No orchestrator runs here: the worker and the deliveries are all there is.
  // Reproduce: join any open request in `requestFlushIn` (provider.ts).
  test("a later delivery restarts ingestion after storage refused a request's job", async () => {
    jest.useFakeTimers()
    const { sixb, lakeStorage, jobs } = createHost({ ingest: true })
    const handler = sixb.withScope(createTestingScope({ projectId: PROJECT_ID }))
    const ingest = (id: string) =>
      handler.datasets.ingest(people, { changes: [change.upsert(person(id))] })

    await start(sixb)

    const put = jobs.put.bind(jobs)
    jobs.put = async () => {
      throw new Error("storage offline")
    }
    await quietly(() => ingest("1"))
    jobs.put = put

    jest.advanceTimersByTime(30_000)
    await ingest("2")
    await nextLook()

    await eventuallyAsync(async () => (await lakeStorage.listVersions(people.id)).length === 1)
    expect(await sixb.storage.datasetIngest!.summarize({ projectId: PROJECT_ID })).toEqual([])
  })

  // Reproduce: complete the job without asking again when the flush answers "busy", and the
  // delivery waits for a request no job serves; or wait for the other lease to expire, and it
  // waits up to a minute after that flush has finished.
  test("tries again within a second when another flush holds the dataset", async () => {
    jest.useFakeTimers()
    const errors: SixbErrorContext[] = []
    const { sixb, lakeStorage } = createHost({ ingest: true, errors })
    const again = recordAgain(sixb)

    await ingestPerson(sixb, "1")
    const inbox = sixb.storage.datasetIngest!
    const held = await inbox.acquire({
      projectId: PROJECT_ID,
      datasetId: people.id,
      owner: "another-worker",
      leaseMs: 60_000,
    })
    if (!held.acquired) throw new Error("expected the test to hold the lease")

    await putFlush(sixb, 0)
    await start(sixb)

    await eventually(() => again.length === 1)
    expect(again[0]).toMatchObject({ ...flushRef(0), delayMs: 1_000 })
    expect(await lakeStorage.listVersions(people.id)).toEqual([])

    // The other flush finishes long before its lease would expire.
    await inbox.release({ lease: held.lease })
    jest.advanceTimersByTime(1_000)
    await settle()
    await nextLook()

    await eventuallyAsync(async () => (await lakeStorage.listVersions(people.id)).length === 1)
    expect(errors).toEqual([])
  })

  test("runs a retention request", async () => {
    const { sixb, lakeStorage } = createHost()

    await putRetention(sixb, new Date().toISOString())
    await start(sixb)

    await eventually(() => lakeStorage.passes.length === 1)
    lakeStorage.passes[0]!.resolve()
  })

  // Listing `lake` is what the docs ask of a deployment, and `enabled: false` what they offer as
  // the way out: the two together must not take the worker group down.
  test("idles when lake retention does not run on its own", async () => {
    const { sixb, jobs } = createHost({ lakeMaintenance: { enabled: false } })
    const intervalStart = new Date().toISOString()

    await putRetention(sixb, intervalStart)
    const worker = await start(sixb)
    await eventuallyAsync(
      async () => (await jobs.get(retentionRef(intervalStart)))?.state === "done"
    )

    await worker.stop()
    expect(await sixb.storage.lakeRetentionRuns?.getLast({ projectId: PROJECT_ID })).toBeNull()
  })

  // Reproduce: rethrow from the retention handler's catch in worker.ts; the job runs again.
  test("reports a failed run once and leaves the next interval to try again", async () => {
    const errors: SixbErrorContext[] = []
    const { sixb, lakeStorage, jobs } = createHost({ errors })
    const intervalStart = new Date().toISOString()

    await putRetention(sixb, intervalStart)
    await start(sixb)
    await eventually(() => lakeStorage.passes.length === 1)
    lakeStorage.passes[0]!.reject(new Error("catalog unreachable"))
    await eventuallyAsync(
      async () => (await jobs.get(retentionRef(intervalStart)))?.state === "done"
    )

    expect(await jobs.get(retentionRef(intervalStart))).toMatchObject({ attempt: 1 })
    expect(errors).toEqual([
      expect.objectContaining({
        type: "lake.retention.failed",
        projectId: PROJECT_ID,
        intervalStart,
        notificationId: `lake-retention:${PROJECT_ID}:${intervalStart}`,
        failure: expect.objectContaining({ code: "internal.unexpected" }),
      }),
    ])
  })

  // On a short interval the run after a failure can land past the interval, which used to complete
  // the job without a report. Reproduce: retry the run instead, and skip past the interval.
  test("reports the failure of a run that outlasted its interval", async () => {
    jest.useFakeTimers()
    const errors: SixbErrorContext[] = []
    const { sixb, lakeStorage } = createHost({
      errors,
      lakeMaintenance: { cleanupEvery: "2m" },
    })

    await putRetention(sixb, new Date().toISOString())
    await start(sixb)
    await eventually(() => lakeStorage.passes.length === 1)

    // In steps, as a clock moves: the job's one-minute lease renews on the way.
    for (let elapsed = 0; elapsed < 3 * MINUTE; elapsed += 20_000) {
      jest.advanceTimersByTime(20_000)
      await settle()
    }

    lakeStorage.passes[0]!.reject(new Error("catalog unreachable"))
    await eventually(() => errors.length === 1)

    expect(errors[0]?.type).toBe("lake.retention.failed")
  })

  // Reproduce: report the error before the `signal.aborted` check in the retention handler.
  test("hands the job back on shutdown, and reports nothing", async () => {
    const errors: SixbErrorContext[] = []
    const { sixb, lakeStorage, jobs } = createHost({ errors })
    const intervalStart = new Date().toISOString()

    await putRetention(sixb, intervalStart)
    const worker = await start(sixb)
    await eventually(() => lakeStorage.passes.length === 1)

    const stopping = worker.stop()
    lakeStorage.passes[0]!.resolve({ hasMore: true })
    await stopping

    expect(await jobs.get(retentionRef(intervalStart))).toMatchObject({
      state: "waiting",
      attempt: 0,
    })
    expect(errors).toEqual([])
  })
})
