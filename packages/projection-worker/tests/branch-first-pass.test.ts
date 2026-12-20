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

// A branch starts from a copy of production's objects, their applied sources included, but not
// from its run history, and reads the lake as production held it, under the same version ids. Its
// first maintenance pass must not project again what production applied.

const Room = defineObjectType({
  id: "Room",
  name: "Room",
  properties: [prop("id", "string", { required: true, primary: true }), prop("name", "string")],
})
const rooms = defineDataset("canonical.rooms", {
  schema: [col("room_id", "string"), col("room_name", "string")],
})
const roomProjection = defineProjection("room-proj", Room)
  .fromDataset(rooms)
  .properties({ id: "room_id", name: "room_name" })

const signal = new AbortController().signal

function hostOn(storage: InMemoryStorage, lakeStorage: InMemoryLakeStorage) {
  return new SixbHost({
    id: "branch-first-pass",
    ontology: [Room],
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    storage,
    lakeStorage,
    datasets: [rooms],
    projections: [roomProjection],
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

/** The projection's run for this version, as the maintenance pass asks for it. */
function dispatch(host: SixbHost, version: DatasetVersion) {
  return new ProjectionRunDispatcher(host).dispatch({
    projectionId: roomProjection.id,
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

interface Copyable {
  snapshot(): Record<string, unknown>
  restore(snapshot: Record<string, unknown>): void
}

/** Production's storage as a branch gets it: everything but runs and their executions. */
function branchCopy(production: InMemoryStorage): InMemoryStorage {
  const branch = new InMemoryStorage()
  const empty = (branch as unknown as Copyable).snapshot()
  const copied = (production as unknown as Copyable).snapshot()

  ;(branch as unknown as Copyable).restore({
    ...copied,
    projectionRuns: empty.projectionRuns,
    executions: empty.executions,
  })
  return branch
}

// Red check: in ProjectionRunDispatcher.dispatch (`projections/run-dispatch.ts`), drop the return
// on `applied?.projectionRunId === runId && !applied.applying`: the first pass queues a run for the applied version.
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

  const storage = branchCopy(production.storage as InMemoryStorage)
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

// Red check: in ProjectionRunDispatcher.dispatch, drop `&& !applied.applying`: the branch takes the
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

    const branch = hostOn(branchCopy(production.storage as InMemoryStorage), lake)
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
