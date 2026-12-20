import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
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
import { createSixbError } from "@sixb/core/internal/errors"
import {
  getProjectionDispatchDescriptors,
  ProjectionRunDispatcher,
} from "@sixb/core/internal/projections"
import type { ReadDatasetRowsInput } from "@sixb/core/lake-storage"
import { LakeChangeFeed } from "../../core/src/maintenance/passes/lake-change-feed"
import { projectionsPass } from "../../core/src/maintenance/passes/projections-pass"
import { ProjectionWorker } from "../src"

// A run commits its version bit by bit, so one that stops for good leaves its source half applied.
// The start of a project brings every source to its dataset's latest version, under its own code.

const Room = defineObjectType({
  id: "Room",
  name: "Room",
  properties: [prop("id", "string", { required: true, primary: true }), prop("name", "string")],
})
const rooms = defineDataset("rooms", {
  schema: [col("room_id", "string"), col("short_name", "string"), col("long_name", "string")],
})

/** The same projection, as two releases of the code define it. */
const shortNames = defineProjection("rooms", Room)
  .fromDataset(rooms)
  .properties({ id: "room_id", name: "short_name" })
const longNames = defineProjection("rooms", Room)
  .fromDataset(rooms)
  .properties({ id: "room_id", name: "long_name" })

const ROOMS = 1_200
/** Enough rows for one commit, and not for the rest. */
const ROWS_BEFORE_ERROR = 1_150
const signal = new AbortController().signal

/** Stops a read once it gave rows for one commit, as long as it has an error to stop it with. */
class InterruptedLake extends InMemoryLakeStorage {
  error: Error | null = null

  override async *readRows(input: ReadDatasetRowsInput) {
    let read = 0
    for await (const row of super.readRows(input)) {
      if (this.error && read++ >= ROWS_BEFORE_ERROR) throw this.error
      yield row
    }
  }
}

const lastingError = () =>
  createSixbError("dataset.version_incompatible", "[SixbTest] These rows cannot be read.")

let warn: ReturnType<typeof spyOn<Console, "warn">>
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

async function createProject() {
  const storage = new InMemoryStorage()
  const lake = new InterruptedLake()

  await lake.createDataset(rooms)
  const write = await lake.beginWrite({ dataset: rooms, mode: "snapshot" })
  await write.writeRows(
    Array.from({ length: ROOMS }, (_, index) => ({
      room_id: `r${index}`,
      short_name: "short",
      long_name: "long",
    }))
  )
  await write.commit()

  /** Starts the project with one release of its code, as a process that runs its passes. */
  const start = (projection: typeof shortNames) => {
    const host = new SixbHost({
      id: "project-start",
      ontology: [Room],
      broker: new InMemoryBroker(),
      blobStorage: new InMemoryBlobStorage(),
      storage,
      lakeStorage: lake,
      datasets: [rooms],
      projections: [projection],
      onError: () => undefined,
    })
    const pass = projectionsPass({
      projectId: host.id,
      dispatcher: new ProjectionRunDispatcher(host),
      descriptors: getProjectionDispatchDescriptors(host),
      feed: new LakeChangeFeed({ projectId: host.id, freshForMs: 0, lakeStorage: lake }),
      lakeStorage: lake,
    })
    return { pass: () => pass.run(signal), work: (done: () => unknown) => work(host, done) }
  }

  const runs = async () =>
    (await storage.projectionRuns.list({ projectId: "project-start", order: "asc" })).runs
  const source = () =>
    storage.ontology.sources.getActive({
      projectId: "project-start",
      source: { projectionId: shortNames.id },
    })

  return {
    lake,
    start,
    source,
    runs,
    idle: async () =>
      (await runs()).every(({ status }) => status !== "queued" && status !== "running"),
    /** How many rooms have each name. */
    async names() {
      const { objects } = await storage.objects.list({
        projectId: "project-start",
        objectTypeId: Room.id,
        limit: ROOMS,
      })
      const counts: Record<string, number> = {}
      for (const { properties } of objects) {
        const name = String(properties.name)
        counts[name] = (counts[name] ?? 0) + 1
      }
      return counts
    },
  }
}

async function work(host: SixbHost, done: () => unknown): Promise<void> {
  const worker = new ProjectionWorker(host)
  await worker.start()
  try {
    while (!(await done())) await new Promise<void>((resolve) => setImmediate(resolve))
  } finally {
    await worker.stop()
  }
}

// Removal proof: in `mayRunAgain`, return false for a run that succeeded.
test("finishes what a release left half applied, once the one before it is back", async () => {
  const project = await createProject()
  const before = project.start(shortNames)
  await before.pass()
  await before.work(project.idle)

  project.lake.error = new Error("The process stops here.")
  const after = project.start(longNames)
  await after.pass()
  await after.work(async () => (await project.source())?.applying)
  expect(await project.names()).toEqual({ short: 200, long: 1_000 })

  project.lake.error = null
  const back = project.start(shortNames)
  await back.pass()
  await back.work(project.idle)

  expect(await project.names()).toEqual({ short: ROOMS })
  expect(await project.source()).toMatchObject({ applying: null })
  // The run of the release that left is refused by the code that came back.
  expect((await project.runs()).map(({ status }) => status)).toEqual([
    "succeeded",
    "failed",
    "succeeded",
  ])
})

test("applies again what a release replaced, once the one before it is back", async () => {
  const project = await createProject()

  for (const projection of [shortNames, longNames, shortNames, longNames]) {
    const started = project.start(projection)
    await started.pass()
    await started.work(project.idle)

    expect(await project.names()).toEqual({
      [projection === shortNames ? "short" : "long"]: ROOMS,
    })
  }

  // A start of the same code finds nothing to do.
  await project.start(longNames).pass()
  expect(await project.runs()).toHaveLength(4)
})

// Removal proof: in `projectionsPass`, ask for a restart at every lookup. The passes that cannot
// read the lake's changes look everything up, and each one starts the run over.
test("starts a failed run over once per start of the project", async () => {
  const project = await createProject()
  project.lake.error = lastingError()

  const first = project.start(longNames)
  await first.pass()
  await first.work(project.idle)
  expect((await project.runs()).map(({ status }) => status)).toEqual(["failed"])

  project.lake.listLatestVersionsSince = () => Promise.reject(new Error("catalog unavailable"))
  for (let pass = 0; pass < 3; pass++) await first.pass().catch(() => undefined)
  expect(await project.runs()).toHaveLength(1)

  const second = project.start(longNames)
  await second.pass().catch(() => undefined)
  // Another process that starts finds that run, and does not double it.
  await project
    .start(longNames)
    .pass()
    .catch(() => undefined)
  expect(await project.runs()).toHaveLength(2)

  await second.work(project.idle)
  for (let pass = 0; pass < 3; pass++) await second.pass().catch(() => undefined)
  expect((await project.runs()).map(({ status }) => status)).toEqual(["failed", "failed"])

  project.lake.error = null
  const third = project.start(longNames)
  await third.pass().catch(() => undefined)
  await third.work(project.idle)

  expect((await project.runs()).map(({ status }) => status)).toEqual([
    "failed",
    "failed",
    "succeeded",
  ])
  expect(await project.names()).toEqual({ long: ROOMS })
})
