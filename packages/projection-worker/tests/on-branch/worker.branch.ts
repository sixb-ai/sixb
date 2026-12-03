import { expect, test } from "bun:test"
import {
  col,
  type DatasetRow,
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
import { ProjectionRunDispatcher } from "@sixb/core/internal/projections"
import { onBranch } from "../../../core/tests/helpers/branchable"
import { ProjectionWorker } from "../../src"

// The projection worker on a branch, in a process on it as production starts one:
// `tests/on-branch.test.ts` runs this file.

const Room = defineObjectType({
  id: "Room",
  name: "Room",
  properties: [prop("id", "string", { required: true, primary: true }), prop("name", "string")],
})
const roomsDataset = defineDataset("canonical.rooms", {
  schema: [col("room_id", "string"), col("room_name", "string")],
})
const roomProjection = defineProjection("room-proj", Room)
  .fromDataset(roomsDataset)
  .properties({ id: "room_id", name: "room_name" })

// A branch's runs live in the branch's own storage, under the run ids main would give them.
test("on a branch, runs a projection as on main", async () => {
  const sixb = new SixbHost(
    await onBranch({
      id: "projection-worker-tests",
      ontology: [Room],
      broker: new InMemoryBroker(),
      storage: new InMemoryStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
      queues: new InMemoryQueues(),
      datasets: [roomsDataset],
      projections: [roomProjection],
    })
  )
  expect(sixb.branch).not.toBeNull()

  await sixb.lakeStorage.createDataset(roomsDataset)
  const write = await sixb.lakeStorage.beginWrite({
    dataset: roomsDataset,
    mode: "snapshot",
    producer: { kind: "sync", id: "test-sync", runId: "sync-run-1" },
  })
  const rows: DatasetRow[] = [{ room_id: "r1", room_name: "Kitchen" }]
  await write.writeRows(rows)
  const version = await write.commit({ commitMessage: "test projection input" })
  const { runId } = await new ProjectionRunDispatcher(sixb).dispatch({
    projectionId: roomProjection.id,
    datasetVersion: {
      datasetId: version.datasetId,
      versionId: version.versionId,
      createdAt: version.createdAt.toISOString(),
    },
  })

  const worker = new ProjectionWorker(sixb)
  await worker.start()
  try {
    let run = await sixb.storage.projectionRuns?.getById({ projectId: sixb.id, id: runId })
    for (
      let turn = 0;
      turn < 20_000 && run?.status !== "succeeded" && run?.status !== "failed";
      turn += 1
    ) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      run = await sixb.storage.projectionRuns?.getById({ projectId: sixb.id, id: runId })
    }
    expect(run?.status).toBe("succeeded")
  } finally {
    await worker.stop()
  }
})
