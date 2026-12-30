import { describe, expect, setSystemTime, spyOn, test } from "bun:test"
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
  type LakeStorage,
  type ProjectionDefinition,
  prop,
  type SixbErrorContext,
  type SixbErrorHandler,
  SixbHost,
  type SixbHostOptions,
} from "@sixb/core"
import { flushSixbErrors } from "@sixb/core/internal/error-reporting"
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

const Office = defineObjectType({
  id: "Office",
  name: "Office",
  properties: [prop("id", "string", { required: true, primary: true }), prop("name", "string")],
})

const officesDataset = defineDataset("canonical.offices", {
  schema: [col("office_id", "string"), col("office_name", "string")],
})

const officeProjection = defineProjection("office-proj", Office)
  .fromDataset(officesDataset)
  .properties({ id: "office_id", name: "office_name" })

function createDeps() {
  return {
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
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
    ontology: [Room, Office],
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
    const logged = spyOn(console, "warn").mockImplementation(() => {})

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
        expect.stringContaining(`[SixbWorker] Projection run '${runId}' failed attempt`)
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

      // A projection runs no code of the project's: its failure is all it logs.
      await flushSixbErrors(sixb)
      const { lines } = await sixb.storage.logs.read({ projectId: sixb.id, limit: 10 })
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatchObject({
        level: "error",
        message: reports[0]?.error.message,
        context: { run: { kind: "projection", id: runId, definitionId: roomProjection.id } },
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
    const logged = spyOn(console, "warn").mockImplementation(() => {})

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

  // Removal proof: drop the projection's `group` from `InMemoryProjectionRunStorage.claimNext`;
  // the worker claims v2 and v3 beside v1, and they are not still queued once the office is in.
  test("runs one version of a projection at a time, and only the newest of those that waited", async () => {
    const sixb = createSixb({
      datasets: [roomsDataset, officesDataset],
      projections: [roomProjection, officeProjection],
    })
    const runs = requireProjectionRunsStorage(sixb)
    // Versions a second apart, as a sync's are: a version is newer by when it was created.
    const versions = []
    for (const [second, name] of ["Kitchen", "Pantry", "Dining room"].entries()) {
      setSystemTime(new Date(Date.now() + second * 1_000))
      try {
        versions.push(
          await commitDatasetVersion(sixb.lakeStorage, roomsDataset, [
            { room_id: "r1", room_name: name },
          ])
        )
      } finally {
        setSystemTime()
      }
    }
    const [v1, v2, v3] = versions as [
      (typeof versions)[0],
      (typeof versions)[0],
      (typeof versions)[0],
    ]

    // v1 reads its rows only once the test lets it, so it is still running when v2 and v3 arrive.
    const released = Promise.withResolvers<void>()
    const reading = Promise.withResolvers<void>()
    const readRows = sixb.lakeStorage.readRows.bind(sixb.lakeStorage)
    sixb.lakeStorage.readRows = (input) => {
      if (input.versionId !== v1.versionId) return readRows(input)
      return (async function* () {
        reading.resolve()
        await released.promise
        yield* readRows(input)
      })()
    }

    const first = await dispatchProjectionRun(sixb, roomProjection.id, v1)
    const worker = new ProjectionWorker(sixb, { concurrency: 3 })
    await worker.start()
    try {
      await reading.promise
      const second = await dispatchProjectionRun(sixb, roomProjection.id, v2)
      const third = await dispatchProjectionRun(sixb, roomProjection.id, v3)

      // Another projection's run, queued after them, is claimed and done: the claims went past
      // v2 and v3, which wait for v1.
      const offices = await commitDatasetVersion(sixb.lakeStorage, officesDataset, [
        { office_id: "o1", office_name: "Studio" },
      ])
      const office = await dispatchProjectionRun(sixb, officeProjection.id, offices)
      await waitFor(
        () => runs.getById({ projectId: sixb.id, id: office.runId }),
        (run) => run?.status === "succeeded"
      )
      const status = async (id: string) => (await runs.getById({ projectId: sixb.id, id }))?.status
      expect(await status(first.runId)).toBe("running")
      expect(await status(second.runId)).toBe("queued")
      expect(await status(third.runId)).toBe("queued")

      released.resolve()
      await waitFor(
        () => status(third.runId),
        (value) => value === "succeeded"
      )
      expect(await status(first.runId)).toBe("succeeded")
      expect(await status(second.runId)).toBe("superseded")
      const room = await sixb.storage.objects.getByPrimaryId({
        projectId: sixb.id,
        objectTypeId: "Room",
        primaryId: "r1",
      })
      expect(room?.properties.name).toBe("Dining room")
    } finally {
      released.resolve()
      await worker.stop()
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
