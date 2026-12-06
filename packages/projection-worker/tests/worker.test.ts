import { describe, expect, spyOn, test } from "bun:test"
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
  InMemoryQueues,
  InMemoryStorage,
  type LakeStorage,
  type ProjectionDefinition,
  prop,
  type SixbErrorContext,
  type SixbErrorHandler,
  SixbHost,
  type SixbHostOptions,
} from "@sixb/core"
import {
  ProjectionRunDispatcher,
  type ProjectionRunDispatcherDependencies,
} from "@sixb/core/internal/projections"
import type { ProjectionRunStorage } from "@sixb/core/storage"
import { ProjectionWorker } from "../src"
import { projectionRetryDelayMs } from "../src/retry-backoff"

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

function createDeps() {
  return {
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
  }
}

function createSixb(
  options: {
    datasets?: readonly DatasetDefinition[]
    projections?: readonly ProjectionDefinition[]
    onError?: SixbErrorHandler
  },
  deps: Pick<SixbHostOptions, keyof ReturnType<typeof createDeps>> = createDeps()
) {
  const hostOptions = {
    id: "projection-worker-tests",
    ontology: [Room],
    ...deps,
    datasets: options.datasets ?? [],
    projections: options.projections ?? [],
    onError: options.onError,
  }

  return new SixbHost(hostOptions)
}

function requireProjectionRunsStorage(input: {
  readonly storage: { readonly projectionRuns?: ProjectionRunStorage }
}): ProjectionRunStorage {
  const projectionRunsStorage = input.storage.projectionRuns
  if (!projectionRunsStorage) {
    throw new Error("Expected projection run storage in test runtime.")
  }
  return projectionRunsStorage
}

async function commitDatasetVersion(
  lakeStorage: LakeStorage,
  dataset: DatasetDefinition,
  rows: readonly DatasetRow[]
) {
  await lakeStorage.createDataset(dataset)
  const write = await lakeStorage.beginWrite({
    dataset,
    mode: "snapshot",
    producer: { kind: "sync", id: "test-sync", runId: "sync-run-1" },
  })
  await write.writeRows(rows)
  return write.commit({ commitMessage: "test projection input" })
}

async function dispatchProjectionRun(
  sixb: ProjectionRunDispatcherDependencies,
  projectionId: string,
  version: { readonly datasetId: string; readonly versionId: string; readonly createdAt: Date }
) {
  return new ProjectionRunDispatcher(sixb).dispatch({
    projectionId,
    datasetVersion: {
      datasetId: version.datasetId,
      versionId: version.versionId,
      createdAt: version.createdAt.toISOString(),
    },
  })
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 2_000
): Promise<T> {
  const startedAt = Date.now()

  while (Date.now() - startedAt < timeoutMs) {
    const value = await fn()
    if (predicate(value)) {
      return value
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  throw new Error("Timed out waiting for condition.")
}

describe("ProjectionWorker", () => {
  test("defaults to one run at a time and accepts an explicit limit", () => {
    const sixb = createSixb({ datasets: [roomsDataset], projections: [roomProjection] })

    expect(new ProjectionWorker(sixb).concurrency).toBe(1)
    expect(new ProjectionWorker(sixb, { concurrency: 3 }).concurrency).toBe(3)
  })

  test("takes a dispatched run from the run table and materializes it", async () => {
    const sixb = createSixb({
      datasets: [roomsDataset],
      projections: [roomProjection],
    })
    const version = await commitDatasetVersion(sixb.lakeStorage, roomsDataset, [
      { room_id: "r1", room_name: "Kitchen" },
    ])
    const dispatched = await dispatchProjectionRun(sixb, roomProjection.id, version)
    const runId = dispatched.runId

    const worker = new ProjectionWorker(sixb)
    await worker.start()

    try {
      const projectionRunsStorage = requireProjectionRunsStorage(sixb)
      const run = await waitFor(
        () => projectionRunsStorage.getById({ projectId: sixb.id, id: runId }),
        (value) => value?.status === "succeeded"
      )
      expect(run?.progress.sourceRowsRead).toBe(1)

      const room = await sixb.storage.objects.getByPrimaryId({
        projectId: sixb.id,
        objectTypeId: "Room",
        primaryId: "r1",
      })
      expect(room?.properties.name).toBe("Kitchen")
      expect(await projectionRunsStorage.claimNext({ projectId: sixb.id })).toBeNull()
    } finally {
      await worker.stop()
    }
  })

  // Leave the run running on a permanent failure to watch the worker hand it back to be retried.
  test("reports once and retries nothing when a claimed run fails", async () => {
    const reports: { error: Error; context: SixbErrorContext }[] = []
    const sixb = createSixb({
      datasets: [roomsDataset],
      projections: [roomProjection],
      onError(error, context) {
        reports.push({ error, context })
      },
    })
    const version = await commitDatasetVersion(sixb.lakeStorage, roomsDataset, [
      { room_id: "r1", room_name: "Kitchen" },
    ])
    Object.defineProperty(sixb.lakeStorage, "readRows", {
      configurable: true,
      value: async function* () {
        yield { room_id: 42, room_name: "invalid" }
      },
    })
    const { runId } = await dispatchProjectionRun(sixb, roomProjection.id, version)
    const logged = spyOn(console, "error").mockImplementation(() => {})

    const worker = new ProjectionWorker(sixb)
    await worker.start()

    try {
      const run = await waitFor(
        () => requireProjectionRunsStorage(sixb).getById({ projectId: sixb.id, id: runId }),
        (value) => value?.status === "failed"
      )
      // The execution that failed the run has ended, and handed nothing back.
      await worker.stop()
      expect(logged).not.toHaveBeenCalledWith(
        `[SixbWorker] Run '${runId}' did not finish; it will be tried again.`,
        expect.anything()
      )
      expect(run?.error).toMatchObject({
        code: "projection.execution_failed",
        message: "Projection execution failed.",
        retryable: false,
        details: {
          projectionId: roomProjection.id,
          runId,
          datasetId: roomsDataset.id,
          versionId: version.versionId,
        },
      })

      expect(reports).toHaveLength(1)
      expect(reports[0]?.error.message).toContain("room_id")
      expect(reports[0]?.context).toEqual({
        type: "run.failed",
        notificationId: `project:${sixb.id}:run:projection:${runId}:failed:${run!.error!.at}`,
        projectId: sixb.id,
        occurredAt: run!.error!.at,
        attempt: 1,
        runKind: "projection",
        run: {
          runId,
          projectionId: roomProjection.id,
          projectionKind: "object",
        },
        failure: run!.error!,
      })
    } finally {
      logged.mockRestore()
      await worker.stop()
    }
  })

  test("accepts reordered version columns and an unreferenced nullable addition", async () => {
    const deps = createDeps()
    const committedDataset = defineDataset("canonical.rooms", {
      schema: [col("room_name", "string"), col("room_id", "string")],
    })
    const currentDataset = defineDataset("canonical.rooms", {
      schema: [
        col("room_id", "string"),
        col("note", "string", { nullable: true }),
        col("room_name", "string"),
      ],
    })
    const currentProjection = defineProjection("room-proj", Room)
      .fromDataset(currentDataset)
      .properties({ id: "room_id", name: "room_name" })
    const version = await commitDatasetVersion(deps.lakeStorage, committedDataset, [
      { room_name: "Kitchen", room_id: "r1" },
    ])
    const sixb = createSixb({ datasets: [currentDataset], projections: [currentProjection] }, deps)
    const { runId } = await dispatchProjectionRun(sixb, currentProjection.id, version)

    const worker = new ProjectionWorker(sixb)
    await worker.start()
    try {
      const run = await waitFor(
        () => requireProjectionRunsStorage(sixb).getById({ projectId: sixb.id, id: runId }),
        (value) => value?.status === "succeeded"
      )
      expect(run?.progress.sourceRowsRead).toBe(1)
      expect(
        await sixb.storage.objects.getByPrimaryId({
          projectId: sixb.id,
          objectTypeId: Room.id,
          primaryId: "r1",
        })
      ).toMatchObject({ properties: { id: "r1", name: "Kitchen" } })
    } finally {
      await worker.stop()
    }
  })

  // Drop the worker's `retryAfterMs` to watch the run wait the shared backoff instead.
  test("hands back a run that failed transiently, to wait its own backoff", async () => {
    const sixb = createSixb({ datasets: [roomsDataset], projections: [roomProjection] })
    const version = await commitDatasetVersion(sixb.lakeStorage, roomsDataset, [
      { room_id: "r1", room_name: "Kitchen" },
    ])
    const { runId } = await dispatchProjectionRun(sixb, roomProjection.id, version)

    sixb.lakeStorage.getDataset = async () => {
      throw new Error("temporary lake outage")
    }
    const runs = requireProjectionRunsStorage(sixb)
    const handBack = runs.handBack.bind(runs)
    let retryAfterMs: number | undefined
    runs.handBack = async (input) => {
      retryAfterMs = input.retryAfterMs
      return handBack(input)
    }
    const logged = spyOn(console, "error").mockImplementation(() => {})

    const worker = new ProjectionWorker(sixb)
    await worker.start()
    try {
      await waitFor(
        async () => retryAfterMs,
        (delay) => delay !== undefined
      )
      expect(retryAfterMs).toBe(projectionRetryDelayMs({ runId, attempt: 1 }))
      await expect(runs.getById({ projectId: sixb.id, id: runId })).resolves.toMatchObject({
        status: "running",
        error: { code: "projection.execution_failed" },
      })
    } finally {
      await worker.stop()
      logged.mockRestore()
    }
  })

  test("requires registered projections and projection run storage", () => {
    expect(() => new ProjectionWorker(createSixb({ datasets: [roomsDataset] }))).toThrow(
      "No projection definitions"
    )

    const sixb = createSixb({
      datasets: [roomsDataset],
      projections: [roomProjection],
    })
    const storage = { ...sixb.storage, projectionRuns: undefined }
    const withoutProjectionRuns = new Proxy(sixb, {
      get(target, property, receiver) {
        return property === "storage" ? storage : Reflect.get(target, property, receiver)
      },
    })

    expect(() => new ProjectionWorker(withoutProjectionRuns)).toThrow("storage.projectionRuns")
  })
})
