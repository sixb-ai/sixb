import { expect, test } from "bun:test"
import {
  col,
  defineDataset,
  defineObjectType,
  defineProjection,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  prop,
  SixbHost,
} from "@sixb/core"
import {
  getProjectionDispatchDescriptors,
  ProjectionRunDispatcher,
} from "@sixb/core/internal/projections"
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
    queues: new InMemoryQueues(),
    storage,
    lakeStorage,
    datasets: [rooms],
    projections: [roomProjection],
  })
}

async function commit(lake: InMemoryLakeStorage, name: string) {
  await lake.createDataset(rooms)
  const write = await lake.beginWrite({ dataset: rooms, mode: "snapshot" })
  await write.writeRows([{ room_id: "r1", room_name: name }])
  return write.commit()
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
// on `applied?.projectionRunId === runId`: the first pass queues a run for the applied version.
test("a branch's first pass projects nothing production applied, then one run per commit", async () => {
  const lake = new InMemoryLakeStorage()
  const production = hostOn(new InMemoryStorage(), lake)

  const applied = await commit(lake, "Kitchen")
  const { runId } = await new ProjectionRunDispatcher(production).dispatch({
    projectionId: roomProjection.id,
    datasetVersion: {
      datasetId: applied.datasetId,
      versionId: applied.versionId,
      createdAt: applied.createdAt.toISOString(),
    },
  })

  const worker = new ProjectionWorker(production)
  await worker.start()
  try {
    for (let attempt = 0; attempt < 1_000; attempt++) {
      const run = await production.storage.projectionRuns?.getById({
        projectId: production.id,
        id: runId,
      })
      if (run?.status === "succeeded") break
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  } finally {
    await worker.stop()
  }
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
