import { expect, spyOn, test } from "bun:test"
import {
  col,
  defineDataset,
  defineObjectType,
  defineProjection,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  SixbHost,
} from "@sixb/core"
import {
  getProjectionDispatchDescriptors,
  ProjectionRunDispatcher,
} from "@sixb/core/internal/projections"
import type { DatasetVersion, ReadDatasetRowsInput } from "@sixb/core/lake-storage"
import { LakeChangeFeed } from "../../core/src/maintenance/passes/lake-change-feed"
import { projectionsPass } from "../../core/src/maintenance/passes/projections-pass"
import { ProjectionWorker } from "../src"

// A branch starts from a copy of production's objects, with how far each projection is, but not
// from its run history, and reads the lake as production held it, under the same version ids. Its
// first maintenance pass must not project again what production applied.

const Room = defineObjectType({
  id: "Room",
  name: "Room",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string"),
    prop("temperature", "double", { mode: "telemetry" }),
  ],
})
const rooms = defineDataset("canonical.rooms", {
  schema: [col("room_id", "string"), col("room_name", "string")],
})
const roomProjection = defineProjection("room-proj", Room)
  .fromDataset(rooms)
  .properties({ id: "room_id", name: "room_name" })
const readings = defineDataset("canonical.readings", {
  schema: [col("room_id", "string"), col("at", "timestamp"), col("value", "float64")],
})
const readingProjection = defineProjection("reading-proj", Room.p.temperature)
  .fromDataset(readings)
  .points({ objectId: "room_id", at: "at", value: "value" })

const signal = new AbortController().signal

function hostOn(storage: InMemoryStorage, lakeStorage: InMemoryLakeStorage) {
  return new SixbHost({
    id: "branch-first-pass",
    ontology: [Room],
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    storage,
    lakeStorage,
    datasets: [rooms, readings],
    projections: [roomProjection, readingProjection],
  })
}

async function commit(lake: InMemoryLakeStorage, name: string, count = 1) {
  await lake.createDataset(rooms)
  const write = await lake.beginWrite({ dataset: rooms, mode: "snapshot" })
  await write.writeRows(
    Array.from({ length: count }, (_, i) => ({ room_id: `r${i + 1}`, room_name: name }))
  )
  return write.commit()
}

/** Adds a reading of room r1 to the dataset of readings. */
async function measure(lake: InMemoryLakeStorage, value: number) {
  await lake.createDataset(readings)
  const write = await lake.beginWrite({ dataset: readings, mode: "append" })
  await write.writeRows([{ room_id: "r1", at: `2026-12-01T10:${value}:00.000Z`, value }])
  return write.commit()
}

/** The projection's run for this version, as the maintenance pass asks for it. */
function dispatch(host: SixbHost, version: DatasetVersion, projectionId = roomProjection.id) {
  return new ProjectionRunDispatcher(host).dispatch({
    projectionId,
    datasetVersion: {
      datasetId: version.datasetId,
      versionId: version.versionId,
      createdAt: version.createdAt.toISOString(),
    },
  })
}

/** Runs a projection worker until `done`. */
async function work(host: SixbHost, done: () => Promise<boolean>) {
  const worker = new ProjectionWorker(host)
  await worker.start()
  try {
    for (let turn = 0; turn < 10_000 && !(await done()); turn++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  } finally {
    await worker.stop()
  }
}

async function runStatus(host: SixbHost, runId: string) {
  const run = await host.storage.projectionRuns?.getById({ projectId: host.id, id: runId })
  return run?.status
}

/** Production's storage as a branch gets it. */
async function branchCopy(production: SixbHost): Promise<InMemoryStorage> {
  const { branches } = production.storage as InMemoryStorage
  await branches!.create("feature/rooms")
  return branches!.open("feature/rooms")
}

// Red check: in ProjectionRunDispatcher.dispatch (`projections/run-dispatch.ts`), drop the return
// on `holdsWhole`: the first pass queues a run for the applied version.
test("a branch's first pass projects nothing production applied, then one run per commit", async () => {
  const lake = new InMemoryLakeStorage()
  const production = hostOn(new InMemoryStorage(), lake)

  const applied = await commit(lake, "Kitchen")
  const { runId } = await dispatch(production, applied)
  await work(production, async () => (await runStatus(production, runId)) === "succeeded")
  expect(
    (
      await production.storage.ontology.sources.getActive({
        projectId: production.id,
        source: { projectionId: roomProjection.id },
      })
    )?.projectionRunId
  ).toBe(runId)

  const storage = await branchCopy(production)
  const branch = hostOn(storage, lake)
  const pass = projectionsPass({
    projectId: branch.id,
    dispatcher: new ProjectionRunDispatcher(branch),
    descriptors: getProjectionDispatchDescriptors(branch),
    feed: new LakeChangeFeed({ projectId: branch.id, freshForMs: 0, lakeStorage: lake }),
    lakeStorage: lake,
  })
  const runs = async () =>
    (await storage.projectionRuns.list({ projectId: branch.id })).runs.map(
      (run) => run.identity.datasetVersion.versionId
    )

  await pass.run(signal)
  expect(await runs()).toEqual([])

  const next = await commit(lake, "Kitchen, renamed on the branch")
  await pass.run(signal)
  await pass.run(signal)

  expect(await runs()).toEqual([next.versionId])
})

// Red check: leave the telemetry runs behind in `branchSnapshot` (core, `storage/in-memory`): the
// first pass queues a run for the applied version, which fails on production's own commit.
test("a branch's first pass applies no telemetry again, then only the rows added since", async () => {
  const lake = new InMemoryLakeStorage()
  const production = hostOn(new InMemoryStorage(), lake)
  const measured = async (host: SixbHost) => {
    const points = await host.storage.timeseries.getHistory({
      projectId: host.id,
      objectTypeId: Room.id,
      objectId: "r1",
      propertyId: "temperature",
    })
    return points.map((point) => point.value)
  }

  const version = await commit(lake, "Kitchen")
  const applied = await dispatch(production, version)
  await work(production, async () => (await runStatus(production, applied.runId)) === "succeeded")
  const reading = await measure(lake, 20)
  const { runId } = await dispatch(production, reading, readingProjection.id)
  await work(production, async () => (await runStatus(production, runId)) === "succeeded")

  const branch = hostOn(await branchCopy(production), lake)
  expect(await dispatch(branch, reading, readingProjection.id)).toMatchObject({
    runId,
    created: false,
  })

  const next = await dispatch(branch, await measure(lake, 21), readingProjection.id)
  expect(next.created).toBe(true)
  await work(branch, async () => (await runStatus(branch, next.runId)) === "succeeded")
  expect(await measured(branch)).toEqual([20, 21])
  expect(await measured(production)).toEqual([20])
})

/** Stops a read after enough rows for one commit, until `repaired`. */
class InterruptedLake extends InMemoryLakeStorage {
  repaired = false

  override async *readRows(input: ReadDatasetRowsInput) {
    let read = 0
    for await (const row of super.readRows(input)) {
      if (!this.repaired && read++ >= 1_150) throw new Error("synthetic interruption")
      yield row
    }
  }
}

// Red check: in `holdsWhole` (`projections/run-dispatch.ts`), drop `!source.applying`: the branch takes the
// version for applied, and never gets the rest of it.
test("a branch copied in the middle of a run applies the rest of its version", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined)
  const lake = new InterruptedLake()
  const production = hostOn(new InMemoryStorage(), lake)
  const source = { projectionId: roomProjection.id }
  const activeOn = (host: SixbHost) =>
    host.storage.ontology.sources.getActive({ projectId: host.id, source })
  const room = (host: SixbHost, primaryId: string) =>
    host.storage.objects.getByPrimaryId({ projectId: host.id, objectTypeId: Room.id, primaryId })

  try {
    const version = await commit(lake, "Kitchen", 1_200)
    await dispatch(production, version)
    await work(production, async () => (await activeOn(production)) !== null)
    expect(await activeOn(production)).toMatchObject({ applying: { first: true } })

    const branch = hostOn(await branchCopy(production), lake)
    const before = await room(branch, "r1")
    expect(before).not.toBeNull()
    expect(await room(branch, "r1200")).toBeNull()

    lake.repaired = true
    const { runId, created } = await dispatch(branch, version)
    expect(created).toBe(true)
    await work(branch, async () => (await runStatus(branch, runId)) === "succeeded")

    expect(await activeOn(branch)).toMatchObject({ applying: null })
    expect(await room(branch, "r1200")).not.toBeNull()
    expect(await room(branch, "r1")).toEqual(before)
  } finally {
    warn.mockRestore()
  }
})
