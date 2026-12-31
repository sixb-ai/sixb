import { describe, expect, test } from "bun:test"
import {
  col,
  type DatasetDefinition,
  type DatasetRow,
  defineDataset,
  defineObjectType,
  defineProjection,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  type ProjectionDefinition,
  prop,
  SixbHost,
} from "@sixb/core"
import { ProjectionRunDispatcher } from "@sixb/core/internal/projections"
import type { ReadDatasetRowsInput } from "@sixb/core/lake-storage"
import { createTestSixb } from "@sixb/core/testing"
import { ProjectionWorker } from "../src"

// A dataset that does not change makes no new version, so nothing else brings back what a cancelled
// run left out.

const Room = defineObjectType({
  id: "Room",
  name: "Room",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string"),
    prop("temperature", "double", { mode: "telemetry" }),
  ],
})

const rooms = defineDataset("rooms", {
  schema: [col("room_id", "string"), col("room_name", "string")],
})
const readings = defineDataset("readings", {
  schema: [col("room_id", "string"), col("at", "timestamp"), col("value", "float64")],
})

const roomNames = defineProjection("room-names", Room)
  .fromDataset(rooms)
  .properties({ id: "room_id", name: "room_name" })
const roomTemperatures = defineProjection("room-temperatures", Room.p.temperature)
  .fromDataset(readings)
  .points({ objectId: "room_id", at: "at", value: "value" })

/** Calls back once a read has given so many rows, and remembers where each read began. */
class WatchedLake extends InMemoryLakeStorage {
  onRow: { readonly after: number; readonly call: () => Promise<unknown> } | null = null
  readonly offsets: number[] = []

  override readChanges = undefined as never

  override async *readRows(input: ReadDatasetRowsInput) {
    this.offsets.push(input.offset ?? 0)
    let read = 0
    for await (const row of super.readRows(input)) {
      if (this.onRow && read++ === this.onRow.after) await this.onRow.call()
      yield row
    }
  }
}

async function createProject(projection: ProjectionDefinition, dataset: DatasetDefinition) {
  const storage = new InMemoryStorage()
  const lake = new WatchedLake()
  const host = new SixbHost({
    id: "projection-retry",
    ontology: [Room],
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    storage,
    lakeStorage: lake,
    datasets: [dataset],
    projections: [projection],
  })
  const { runs } = createTestSixb(host).projections
  const dispatcher = new ProjectionRunDispatcher(host)
  await lake.createDataset(dataset)

  const queue = async (mode: "append" | "snapshot", rows: readonly DatasetRow[]) => {
    const write = await lake.beginWrite({ dataset, mode })
    await write.writeRows(rows)
    const { versionId, createdAt } = await write.commit()
    const { runId } = await dispatcher.dispatch({
      projectionId: projection.id,
      datasetVersion: { datasetId: dataset.id, versionId, createdAt: createdAt.toISOString() },
    })
    return runId
  }

  const work = async () => {
    const worker = new ProjectionWorker(host)
    const isIdle = async () =>
      (await runs.list({ statuses: ["queued", "running"], limit: 1 })).total === 0
    await worker.start()
    while (!(await isIdle())) await new Promise<void>((resolve) => setImmediate(resolve))
    await worker.stop()
  }

  /** Runs until a read has given so many rows, then cancels. */
  const cancelAfter = async (runId: string, rows: number) => {
    lake.onRow = { after: rows, call: () => runs.cancel(runId) }
    await work()
    lake.onRow = null
    expect(await runs.getById(runId)).toMatchObject({ status: "cancelled" })
  }

  return { host, storage, lake, runs, queue, work, cancelAfter }
}

const roomRows = (name: string) =>
  Array.from({ length: 1_200 }, (_, index) => ({ room_id: `r${index}`, room_name: name }))

const readingRows = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => ({
    room_id: "r1",
    at: new Date(Date.UTC(2026, 5, 1) + (from + index) * 60_000).toISOString(),
    value: from + index,
  }))

describe("retrying a projection run", () => {
  // Red check: in `dispatch`, ask `mayRunAgain` for a retry too. The rooms then stay as they are.
  test("brings the objects a cancelled run left behind to its version", async () => {
    const { host, storage, runs, queue, work, cancelAfter } = await createProject(roomNames, rooms)
    const countNamed = async (name: string) => {
      const { objects } = await storage.objects.list({
        projectId: host.id,
        objectTypeId: Room.id,
        limit: 1_200,
      })
      return objects.filter(({ properties }) => properties.name === name).length
    }

    await queue("snapshot", roomRows("old"))
    await work()
    const cancelled = await queue("snapshot", roomRows("new"))
    await cancelAfter(cancelled, 1_150)
    expect(await countNamed("new")).toBeLessThan(1_200)

    const retried = await runs.retry(cancelled)
    expect(retried).toMatchObject({ id: `${cancelled}-2`, status: "queued" })
    await work()
    expect(await countNamed("new")).toBe(1_200)
    expect(await runs.getById(cancelled)).toMatchObject({ status: "cancelled" })
  })

  test("is refused to a run that succeeded, or that another came after", async () => {
    const { runs, queue, work, cancelAfter } = await createProject(roomNames, rooms)
    const retry = (runId: string) => runs.retry(runId).catch((error: unknown) => error)

    const cancelled = await queue("snapshot", roomRows("old"))
    await cancelAfter(cancelled, 10)
    const next = await queue("snapshot", roomRows("new"))
    await work()

    expect(await retry(cancelled)).toMatchObject({
      name: "ProjectionRunRetryError",
      message: expect.stringContaining(`run '${next}' came after it`),
    })
    expect(await retry(next)).toMatchObject({
      name: "ProjectionRunRetryError",
      message: expect.stringContaining("it is succeeded"),
    })
    expect(await retry("nothing")).toBeNull()
  })

  // Red check: in `readsAlike`, take only earlier versions. The retry then reads from the first row.
  test("reads only what telemetry's last successful run had not", async () => {
    const { host, storage, lake, runs, queue, work, cancelAfter } = await createProject(
      roomTemperatures,
      readings
    )
    await createTestSixb(host)
      .objects(Room)
      .upsert({ properties: { id: "r1", name: "Kitchen" } })

    await queue("append", readingRows(0, 600))
    await work()
    const cancelled = await queue("append", readingRows(600, 1_800))
    await cancelAfter(cancelled, 700)

    await runs.retry(cancelled)
    await work()
    const history = await storage.timeseries.getHistory({
      projectId: host.id,
      objectTypeId: Room.id,
      objectId: "r1",
      propertyId: "temperature",
    })
    expect(history.map(({ value }) => value).sort((a, b) => Number(a) - Number(b))).toEqual(
      readingRows(0, 1_800).map(({ value }) => value)
    )
    expect(lake.offsets).toEqual([0, 600, 600])
  })
})
