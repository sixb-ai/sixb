import { describe, expect, spyOn, test } from "bun:test"
import {
  col,
  type DatasetRow,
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
import { ProjectionRunDispatcher } from "@sixb/core/internal/projections"
import { RUN_LEASE_MS } from "@sixb/core/internal/storage"
import type { ReadDatasetRowsInput } from "@sixb/core/lake-storage"
import { createTestSixb, RecoveryGate, runRunRecoveryContractSuite } from "@sixb/core/testing"
import { ProjectionWorker } from "../src"

const Room = defineObjectType({
  id: "Room",
  name: "Room",
  properties: [prop("id", "string", { required: true, primary: true }), prop("name", "string")],
})

const rooms = defineDataset("rooms", {
  schema: [col("room_id", "string"), col("room_name", "string")],
})

const roomProjection = defineProjection("rooms-projection", Room)
  .fromDataset(rooms)
  .properties({ id: "room_id", name: "room_name" })

/** Tells a test when an execution has nothing left to do, which `stop` would otherwise decide. */
class WatchedProjectionWorker extends ProjectionWorker {
  ended: Promise<void> = Promise.resolve()

  protected override executeRun(
    ...args: Parameters<ProjectionWorker["executeRun"]>
  ): Promise<void> {
    const execution = super.executeRun(...args)
    this.ended = execution.then(
      () => {},
      () => {}
    )
    return execution
  }
}

/** Counts the claims that found nothing ready: a worker that looked, and left every run alone. */
function countEmptyClaims(host: SixbHost): () => number {
  const projectionRuns = host.storage.projectionRuns!
  const claimNext = projectionRuns.claimNext.bind(projectionRuns)
  let empty = 0

  projectionRuns.claimNext = async (input) => {
    const taken = await claimNext(input)
    if (!taken) empty += 1
    return taken
  }
  return () => empty
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await condition())) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/** A lake whose first read of the rooms blocks halfway, and which counts the reads. */
class BlockingLakeStorage extends InMemoryLakeStorage {
  readonly gate = new RecoveryGate()
  reads = 0

  override async *readRows(input: ReadDatasetRowsInput): AsyncIterable<DatasetRow> {
    this.reads += 1
    for await (const row of super.readRows(input)) {
      await this.gate.wait(input.signal)
      yield row
    }
  }
}

function createHost(lakeStorage: InMemoryLakeStorage) {
  return new SixbHost({
    id: "projection-recovery",
    ontology: [Room],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage,
    blobStorage: new InMemoryBlobStorage(),
    datasets: [rooms],
    projections: [roomProjection],
  })
}

/** Dispatches a projection of one committed version, and tells which run took it. */
async function dispatchRooms(host: SixbHost, lakeStorage: InMemoryLakeStorage): Promise<string> {
  await lakeStorage.createDataset(rooms)
  const write = await lakeStorage.beginWrite({
    dataset: rooms,
    mode: "snapshot",
    producer: { kind: "sync", id: "rooms-sync", runId: "sync-run" },
  })
  await write.writeRows([{ room_id: "r1", room_name: "Kitchen" }])
  const version = await write.commit()

  const dispatched = await new ProjectionRunDispatcher(host).dispatch({
    projectionId: roomProjection.id,
    datasetVersion: {
      datasetId: version.datasetId,
      versionId: version.versionId,
      createdAt: version.createdAt.toISOString(),
    },
  })

  return dispatched.runId
}

runRunRecoveryContractSuite("Projection", async () => {
  const lakeStorage = new BlockingLakeStorage()
  const host = createHost(lakeStorage)

  const projectionRuns = host.storage.projectionRuns!
  let runId = ""
  const readRun = () => projectionRuns.getById({ projectId: host.id, id: runId })

  const first = new WatchedProjectionWorker(host)
  const emptyClaims = countEmptyClaims(host)

  const runWorkerUntilOver = async () => {
    const worker = new ProjectionWorker(host)
    await worker.start()
    try {
      await waitFor(async () => (await readRun())?.status !== "running")
    } finally {
      await worker.stop()
    }
  }

  return {
    afterCrash: "resumes",
    afterShutdown: "resumes",
    leaseMs: RUN_LEASE_MS,

    async begin() {
      runId = await dispatchRooms(host, lakeStorage)

      await first.start()
      await lakeStorage.gate.reached
    },
    unblock: () => lakeStorage.gate.open(),
    firstExecutionEnded: () => first.ended,
    stop: () => first.stop(),

    redeliver: runWorkerUntilOver,

    // A second worker looks for work while the first holds the run.
    async deliverDuplicate() {
      const before = emptyClaims()
      const worker = new ProjectionWorker(host)
      await worker.start()
      try {
        await waitFor(() => emptyClaims() > before)
      } finally {
        await worker.stop()
      }
    },

    status: async () => String((await readRun())?.status),
    workStarts: () => lakeStorage.reads,

    async outputCopies() {
      const { objects } = await host.storage.objects.list({
        projectId: host.id,
        objectTypeId: "Room",
      })
      return objects.length
    },
    dispose: () => first.stop(),
  }
})

describe("cancelling a projection run", () => {
  const countRooms = async (host: SixbHost) => {
    const { objects } = await host.storage.objects.list({
      projectId: host.id,
      objectTypeId: "Room",
    })
    return objects.length
  }

  test("a run cancelled while it reads writes nothing more, and says nothing", async () => {
    const lakeStorage = new BlockingLakeStorage()
    const host = createHost(lakeStorage)
    const runId = await dispatchRooms(host, lakeStorage)
    const said = [spyOn(console, "warn"), spyOn(console, "error")]
    const worker = new WatchedProjectionWorker(host)
    await worker.start()
    await lakeStorage.gate.reached

    const result = await createTestSixb(host).projections.runs.cancel(runId)
    lakeStorage.gate.open()
    await worker.ended
    await worker.stop()
    const lines = said.flatMap((spy) => spy.mock.calls)
    for (const spy of said) spy.mockRestore()

    expect(result).toMatchObject({ outcome: "cancelled", run: { status: "cancelled" } })
    expect(await countRooms(host)).toBe(0)
    expect(lines).toEqual([])
  })

  // Its commits overlap: a cancel that did not first refuse new ones could wait for one after
  // another. Red check: drop `interrupt` from `cancelProjectionRun`.
  test("a cancel stops the run's commits before it waits for those that are open", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    const host = createHost(lakeStorage)
    const id = await dispatchRooms(host, lakeStorage)
    const runs = host.storage.projectionRuns!
    const statuses: unknown[] = []
    const interrupt = runs.interrupt.bind(runs)
    runs.interrupt = async (input) => {
      statuses.push((await runs.getById({ projectId: host.id, id }))?.status)
      return interrupt(input)
    }

    const result = await createTestSixb(host).projections.runs.cancel(id)
    expect(result?.outcome).toBe("cancelled")
    expect(statuses).toEqual(["queued"])
  })

  // Drop the check for the run's last commit from `cancelProjectionRun`: the run then ends
  // cancelled with everything it was for applied.
  test("a run cancelled after its last commit is left to say it succeeded", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    const host = createHost(lakeStorage)
    const runId = await dispatchRooms(host, lakeStorage)
    const read = () => host.storage.projectionRuns!.getById({ projectId: host.id, id: runId })
    const runUntilOver = async () => {
      const worker = new ProjectionWorker(host)
      await worker.start()
      await waitFor(async () => (await read())?.status === "succeeded")
      await worker.stop()
    }
    await runUntilOver()
    // As its worker leaves it between the two: applied, and not yet over.
    const { rows } = host.storage.projectionRuns as unknown as { rows: Map<string, object> }
    const [key, ended] = [...rows.entries()][0] as [string, object]
    rows.set(key, { ...ended, status: "running", finishedAt: undefined, executionToken: "held" })

    expect(await createTestSixb(host).projections.runs.cancel(runId)).toMatchObject({
      outcome: "saving",
      run: { status: "running" },
    })

    rows.set(key, { ...rows.get(key), leaseExpiresAt: new Date(0), availableAt: undefined })
    await runUntilOver()
    expect(await countRooms(host)).toBe(1)
  })
})
