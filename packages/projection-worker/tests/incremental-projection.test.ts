import { expect, setSystemTime, test } from "bun:test"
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
  link,
  type ObjectTypeWithPropertyTokens,
  type ProjectionDefinition,
  type Property,
  prop,
  SixbHost,
} from "@sixb/core"
import { bindDurablePrimitiveExecution } from "@sixb/core/internal/primitive-execution"
import {
  createProjectionRunId,
  getProjectionRegistry,
  projectionTargetOf,
  shareProjectionRegistry,
} from "@sixb/core/internal/projections"
import { registerOntologyMutationRuntime } from "@sixb/core/internal/runtime"
import { shareDatasetVersionMarkings } from "@sixb/core/internal/security"
import type {
  DatasetChanges,
  ReadDatasetChangesInput,
  ReadDatasetRowsInput,
} from "@sixb/core/lake-storage"
import type { ProjectionRunClaim } from "@sixb/core/storage"
import {
  createTestSixb,
  queueTestProjectionRun,
  reclaimTestProjectionRun,
  startTestSyncRun,
  takeTestProjectionRun,
} from "@sixb/core/testing"
import { runProjectionJob } from "../src/run-projection-job"

const Device = defineObjectType({
  id: "IncrementalDevice",
  name: "Device",
  properties: [prop("id", "string", { primary: true, required: true }), prop("name", "string")],
  links: [link.self("parent", { cardinality: "one" }), link.self("peers", { cardinality: "many" })],
})
const dataset = defineDataset("incremental_devices", {
  schema: [
    col("id", "string"),
    col("name", "string"),
    col("parent", "string", { nullable: true }),
    col("unused", "string", { nullable: true }),
  ],
})
const projection = defineProjection("incremental_devices", Device)
  .fromDataset(dataset)
  .properties({ id: "id", name: "name" })
  .withLinks({ parent: { link: Device.l.parent, sourceField: "parent", target: Device } })

class InstrumentedLake extends InMemoryLakeStorage {
  fullReads = 0
  deltaReads = 0
  closed = 0
  /** How many rows or changes a read yields before it fails. */
  failsAfter = Number.POSITIVE_INFINITY
  mode: "complete" | "truncated" | "unsupported" | "failure" = "complete"
  override readRows(input: ReadDatasetRowsInput) {
    this.fullReads++
    return this.interrupted(super.readRows(input))
  }

  private async *interrupted<T>(items: AsyncIterable<T>): AsyncGenerator<T> {
    let read = 0
    for await (const item of items) {
      if (read++ >= this.failsAfter) throw new Error("synthetic interruption")
      yield item
    }
  }

  override async readChanges(input: ReadDatasetChangesInput): Promise<DatasetChanges | null> {
    this.deltaReads++
    if (this.mode === "unsupported") return null
    if (this.mode === "failure") throw new Error("synthetic lake failure")
    const delta = await super.readChanges(input)
    if (!delta) return null
    const complete = this.mode !== "truncated"
    let closed = false
    return {
      ...delta,
      changes: this.interrupted(
        (async function* () {
          let count = 0
          for await (const change of delta.changes) {
            if (!complete && count++ > 0) return
            yield change
          }
        })()
      ),
      close: async () => {
        if (!closed) this.closed++
        closed = true
        await delta.close()
      },
    }
  }
}

function fixture(
  definition: ProjectionDefinition = projection,
  shared?: { readonly lake: InstrumentedLake; readonly storage: InMemoryStorage },
  sourceDataset: DatasetDefinition = dataset,
  objectTypes: readonly ObjectTypeWithPropertyTokens[] = [Device]
) {
  const lake = shared?.lake ?? new InstrumentedLake()
  const storage = shared?.storage ?? new InMemoryStorage()
  const host = new SixbHost({
    id: "incremental-worker",
    ontology: objectTypes,
    datasets: [sourceDataset],
    projections: [definition],
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    lakeStorage: lake,
    storage,
  })
  let time = Date.parse("2026-01-01T00:00:00.000Z")
  /** Starts a sync run the way a claim does at `startedAt`: the claim stamps the store's clock. */
  const startSyncRunAt = async (runId: string, startedAt: Date) => {
    setSystemTime(startedAt)
    try {
      return await startTestSyncRun(storage, {
        id: runId,
        projectId: host.id,
        syncId: "synthetic",
        datasetId: sourceDataset.id,
        mode: "snapshot",
      })
    } finally {
      setSystemTime()
    }
  }
  /** Each run's last claim, which the run's next delivery takes over as a worker does. */
  const claims = new Map<string, ProjectionRunClaim>()
  /** Writes a version as a sync run would; one that `startedAt` gives is recorded as started then. */
  const write = async (rows: readonly DatasetRow[], startedAt?: Date) => {
    await lake.createDataset(sourceDataset)
    const latest = await lake.getLatestVersion(sourceDataset.id)
    while (latest && Date.now() <= latest.createdAt.getTime()) await Bun.sleep(1)
    const runId = `write-${time}`
    const syncRun = startedAt ? await startSyncRunAt(runId, startedAt) : null
    const writer = await lake.beginWrite({
      dataset: sourceDataset,
      mode: "snapshot",
      producer: { kind: "sync", id: "synthetic", runId },
    })
    await writer.writeRows(rows)
    const version = await writer.commit({ commitMessage: "synthetic changes" })
    if (syncRun) {
      await storage.syncRuns.finish({
        id: runId,
        projectId: host.id,
        executionToken: syncRun.execution?.token,
        status: "succeeded",
        rowsRead: rows.length,
        output: { datasetId: version.datasetId, versionId: version.versionId },
      })
    }
    time++
    return version
  }
  const run = async (versionId: string, forceFull = false) => {
    const version = await lake.getVersion(sourceDataset.id, versionId)
    if (!version) throw new Error("Missing synthetic version")
    const { datasetId, ...dispatch } = getProjectionRegistry(host).resolveDispatch(definition.id)
    const identity = {
      ...dispatch,
      datasetVersion: { datasetId, versionId, createdAt: version.createdAt.toISOString() },
    }
    if (identity.projectionKind === "telemetry") throw new Error("Unexpected telemetry projection")
    const id = createProjectionRunId(host.id, identity)
    let run = await storage.projectionRuns.getById({ projectId: host.id, id })
    if (!run) {
      const target = projectionTargetOf(definition)
      if (identity.projectionKind === "link" && "sourceObjectTypeId" in target) {
        await queueTestProjectionRun(storage, { projectId: host.id, id, identity, target })
      } else if (identity.projectionKind === "object" && "objectTypeId" in target) {
        await queueTestProjectionRun(storage, { projectId: host.id, id, identity, target })
      } else throw new Error("Unexpected projection target")
      run = await storage.projectionRuns.getById({ projectId: host.id, id })
    }
    // A version that did not change dispatches the run that already ended: nothing claims it.
    if (run?.status !== "queued" && run?.status !== "running") {
      return { run: run!, replayedTerminal: true }
    }
    const execution = await storage.executions.getById({ projectId: host.id, id: run!.executionId })
    const bound = bindDurablePrimitiveExecution(host, {
      execution: execution!,
      primitive: { kind: "projection", id: definition.id, runId: id },
    })
    const runtime = {
      projectId: host.id,
      ontology: host.definitions.ontology,
      lakeStorage: lake,
      projectionRunsStorage: storage.projectionRuns,
      syncRuns: storage.syncRuns,
      datasets: host.definitions.datasets,
      projections: host.definitions.projections,
    }
    shareProjectionRegistry(host, runtime)
    shareDatasetVersionMarkings(host, runtime)
    registerOntologyMutationRuntime(runtime, {
      ...bound.ontologyMutations,
      ...(forceFull ? { getProjectionSource: undefined } : {}),
    })
    const earlier = claims.get(id)
    const claim =
      run.status === "running" && earlier
        ? await reclaimTestProjectionRun(storage.projectionRuns, {
            projectId: host.id,
            execution: earlier.execution,
          })
        : await takeTestProjectionRun(storage.projectionRuns, { projectId: host.id, id })
    claims.set(id, claim)
    return runProjectionJob({ runtime, claim })
  }
  /** Ends the last run where its attempts left it. */
  const cancelLast = async () => {
    const last = [...claims.values()].at(-1)
    if (!last) throw new Error("No synthetic run was claimed")
    const { id, identity } = last.run
    await storage.projectionRuns.finish({
      projectId: host.id,
      id,
      identity,
      executionToken: last.execution.executionToken,
      protocol: "replacement",
      status: "cancelled",
    })
  }
  return {
    lake,
    storage,
    host,
    write,
    run,
    cancelLast,
    active: () =>
      storage.ontology.sources.getActive({
        projectId: host.id,
        source: { projectionId: definition.id },
      }),
    object: (primaryId: string) =>
      storage.objects.getByPrimaryId({ projectId: host.id, objectTypeId: Device.id, primaryId }),
  }
}

// Red proof: return null from prepareIncrementalReplacement; the read counters fail.
test("applies only complete changed roots and reuses unchanged provenance", async () => {
  const f = fixture()
  const a = { id: "a", name: "A" }
  const b = { id: "b", name: "B", parent: "a" }
  await f.run((await f.write([a, b])).versionId)
  const original = await f.object("a")
  const v2 = await f.write([a, { ...b, name: "B2" }])
  const result = await f.run(v2.versionId)
  expect(result.run.progress).toEqual({
    sourceRowsRead: 0,
    sourceRowsSkipped: 0,
    sourceChangesRead: 1,
  })
  expect(await f.object("a")).toEqual(original)
  const changed = await f.object("b")
  expect(changed).toMatchObject({ properties: { name: "B2" } })
  const v3 = await f.write([
    { ...a, unused: "irrelevant" },
    { ...b, name: "B2" },
  ])
  await f.run(v3.versionId)
  expect(await f.active()).toMatchObject({ datasetVersion: { versionId: v3.versionId } })
  expect(await f.object("b")).toEqual(changed)
  expect(f.lake.fullReads).toBe(1)
  expect(f.lake.closed).toBe(2)
  await f.run(v3.versionId)
  expect(f.lake.deltaReads).toBe(2)
})

test("handles removals, new identities, FK removal and an empty final source", async () => {
  const f = fixture()
  await f.run(
    (
      await f.write([
        { id: "a", name: "A" },
        { id: "b", name: "B", parent: "a" },
      ])
    ).versionId
  )
  await f.run(
    (
      await f.write([
        { id: "c", name: "C" },
        { id: "b", name: "B", parent: null },
      ])
    ).versionId
  )
  expect(await f.object("a")).toBeNull()
  expect(await f.object("c")).not.toBeNull()
  await f.run((await f.write([])).versionId)
  expect(await f.object("b")).toBeNull()
  expect(await f.object("c")).toBeNull()
})

test("rejects an incomplete delta without publishing and retries with a full fallback", async () => {
  const f = fixture()
  const initial = [
    { id: "a", name: "A" },
    { id: "b", name: "B" },
    { id: "c", name: "C" },
  ]
  await f.run((await f.write(initial)).versionId)
  const head = await f.active()
  const version = await f.write([])
  f.lake.mode = "truncated"
  await expect(f.run(version.versionId)).rejects.toThrow("EOF after 1 of 3")
  expect(await f.active()).toEqual(head)
  expect(await f.object("a")).not.toBeNull()
  expect(f.lake.closed).toBe(1)
  f.lake.mode = "unsupported"
  const result = await f.run(version.versionId)
  expect(result.run.status).toBe("succeeded")
  expect(result.run.attempt).toBe(2)
  expect(await f.object("a")).toBeNull()
})

test("does not mask operational change-reader failures as a full replacement", async () => {
  const f = fixture()
  await f.run((await f.write([{ id: "a", name: "A" }])).versionId)
  const version = await f.write([{ id: "a", name: "B" }])
  f.lake.mode = "failure"
  await expect(f.run(version.versionId)).rejects.toThrow("synthetic lake failure")
  expect(f.lake.fullReads).toBe(1)
  f.lake.mode = "complete"
  await f.run(version.versionId)
  expect(await f.object("a")).toMatchObject({ properties: { name: "B" } })
})

test("duplicate target identities take the full validation path and preserve the source", async () => {
  const f = fixture()
  await f.run((await f.write([{ id: "a", name: "A" }])).versionId)
  const head = await f.active()
  const version = await f.write([
    { id: "a", name: "B" },
    { id: "a", name: "C" },
  ])
  await expect(f.run(version.versionId)).rejects.toThrow("repeats root")
  expect(f.lake.fullReads).toBe(2)
  expect(await f.active()).toEqual(head)
})

// Removal proof: drop `sourceReadAt` from the replacement `runProjectionJob` sends; "acme" then
// stays. The last version is read as a delta, as every run after the first one is.
test("removes an object an Action created once a version read after it misses it", async () => {
  const f = fixture(projection.whenMissing("remove"))
  await f.run((await f.write([{ id: "known", name: "Known" }])).versionId)
  await createTestSixb(f.host)
    .objects(Device)
    .upsert({ properties: { id: "acme", name: "Acme" } })
  const actionWroteAt = Date.now()

  // The sync started before the Action wrote: it has not caught up yet.
  const before = await f.write([{ id: "known", name: "Known" }], new Date(actionWroteAt - 60_000))
  await f.run(before.versionId)
  expect(await f.object("acme")).not.toBeNull()

  const after = await f.write([{ id: "known", name: "Known 2" }], new Date(actionWroteAt + 60_000))
  const result = await f.run(after.versionId)
  expect(result.run.progress.sourceChangesRead).toBe(1)
  expect(await f.object("acme")).toBeNull()
})

test("a link projection replaces only changed edge roots and keeps unchanged edges", async () => {
  const definition = defineProjection("incremental_peers", Device.l.peers)
    .fromDataset(dataset)
    .sourceField("id")
    .targetField("name")
  const f = fixture(definition)
  for (const id of ["a", "b", "c"]) {
    await createTestSixb(f.host)
      .objects(Device)
      .upsert({ properties: { id, name: id } })
  }
  await f.run(
    (
      await f.write([
        { id: "a", name: "b" },
        { id: "b", name: "c" },
      ])
    ).versionId
  )
  await f.run(
    (
      await f.write([
        { id: "a", name: "c" },
        { id: "b", name: "c" },
      ])
    ).versionId
  )
  const links = await f.storage.objects.listLinks({
    projectId: f.host.id,
    objectTypeId: Device.id,
    objectId: "b",
    linkId: "peers",
  })
  expect(links.map((row) => row.targetId)).toEqual(["c"])
  const changed = await f.storage.objects.listLinks({
    projectId: f.host.id,
    objectTypeId: Device.id,
    objectId: "a",
    linkId: "peers",
  })
  expect(changed.map((row) => row.targetId)).toEqual(["c"])
  expect(f.lake.fullReads).toBe(1)
})

// Red proof: check the unseen live roots against the definition's scope again, as explicit
// deletions are; the second run then fails on every edge to a `Tank`.
test("a link whose target widens to a supertype deletes the edges to the old type", async () => {
  const Storage = defineObjectType({
    id: "IncrementalStorage",
    name: "Storage",
    properties: [prop("id", "string", { primary: true, required: true })],
  })
  const Tank = defineObjectType({
    id: "IncrementalTank",
    name: "Tank",
    extends: Storage,
    properties: [],
  })
  const drains = defineDataset("incremental_drains", {
    schema: [col("pump_id", "string"), col("tank_id", "string")],
  })
  const release = (target: ObjectTypeWithPropertyTokens) => {
    const Pump = defineObjectType({
      id: "IncrementalPump",
      name: "Pump",
      properties: [prop("id", "string", { primary: true, required: true })],
      links: [link("drains", target, { cardinality: "many" })],
    })
    const definition = defineProjection("incremental_drains", Pump.l.drains)
      .fromDataset(drains)
      .sourceField("pump_id")
      .targetField("tank_id")
    return { Pump, definition }
  }

  const tanks = release(Tank)
  const storages = release(Storage)
  const types = (Pump: ObjectTypeWithPropertyTokens) => [Storage, Tank, Pump]
  const original = fixture(tanks.definition, undefined, drains, types(tanks.Pump))
  const widened = fixture(storages.definition, original, drains, types(storages.Pump))
  // The same version read by the widened release alone.
  const complete = fixture(storages.definition, undefined, drains, types(storages.Pump))
  const edges = async (f: typeof original) => {
    const rows = []
    for (const id of ["p1", "p2"]) {
      const links = await f.storage.objects.listLinks({
        projectId: f.host.id,
        objectTypeId: tanks.Pump.id,
        objectId: id,
        linkId: "drains",
      })
      rows.push(...links.map((row) => [id, row.targetTypeId, row.targetId]))
    }
    return rows
  }
  try {
    for (const f of [original, complete]) {
      const sixb = createTestSixb(f.host)
      for (const id of ["p1", "p2"]) await sixb.objects(tanks.Pump).upsert({ properties: { id } })
      for (const id of ["t1", "t2"]) await sixb.objects(Tank).upsert({ properties: { id } })
    }
    await original.run((await original.write([{ pump_id: "p1", tank_id: "t1" }])).versionId)
    expect(await edges(original)).toEqual([["p1", Tank.id, "t1"]])

    const rows = [
      { pump_id: "p1", tank_id: "t1" },
      { pump_id: "p2", tank_id: "t2" },
    ]
    const result = await widened.run((await widened.write(rows)).versionId)
    expect(result.run.status).toBe("succeeded")
    // A delta of the old source: the edge to a `Tank` went, and both edges to a `Storage` came.
    await complete.run((await complete.write(rows)).versionId)
    expect(await edges(widened)).toEqual(await edges(complete))
  } finally {
    for (const f of [original, widened, complete]) await f.host.closeBroker()
  }
})

test("creating a missing target resolves a link retained from an older source version", async () => {
  const f = fixture()
  const a = { id: "a", name: "A", parent: "b" }
  await f.run((await f.write([a])).versionId)
  await f.run((await f.write([a, { id: "b", name: "B" }])).versionId)
  const links = await f.storage.objects.listLinks({
    projectId: f.host.id,
    objectTypeId: Device.id,
    objectId: "a",
    linkId: "parent",
  })
  expect(links.map((row) => row.targetId)).toEqual(["b"])
})

test("incremental and complete runs converge across mixed edits, deletions and dangling links", async () => {
  const incremental = fixture()
  const complete = fixture()
  // Six rounds of this seed delete, create, orphan and re-resolve parents and skip two versions.
  let seed = 1
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed
  }
  let rows: DatasetRow[] = Array.from({ length: 30 }, (_, i) => ({
    id: String(i),
    name: `value-${i}`,
    parent: String((i + 1) % 35),
  }))
  const snapshot = async (f: ReturnType<typeof fixture>) =>
    Promise.all(
      Array.from({ length: 35 }, async (_, i) => {
        const object = await f.object(String(i))
        const links = await f.storage.objects.listLinks({
          projectId: f.host.id,
          objectTypeId: Device.id,
          objectId: String(i),
          linkId: "parent",
        })
        return {
          id: String(i),
          properties: object?.properties ?? null,
          targets: links.map((row) => row.targetId).sort(),
        }
      })
    )
  try {
    for (let round = 0; round < 6; round++) {
      if (round > 0) {
        const next = new Map(rows.map((row) => [row.id, row]))
        for (let change = 0; change < 5; change++) {
          const id = String(random() % 35)
          if (random() % 4 === 0) next.delete(id)
          else
            next.set(id, {
              id,
              name: `value-${round}`,
              parent: random() % 3 === 0 ? null : String(random() % 35),
            })
        }
        rows = [...next.values()].reverse()
      }
      // Intermediate versions deliberately remain unprojected.
      if (round % 3 === 1) await incremental.write([{ id: "skipped", name: "temporary" }])
      await incremental.run((await incremental.write(rows)).versionId)
      await complete.run((await complete.write(rows)).versionId, true)
      expect(await snapshot(incremental)).toEqual(await snapshot(complete))
    }
    expect(incremental.lake.fullReads).toBe(1)
    expect(incremental.lake.deltaReads).toBe(5)
    expect(complete.lake.fullReads).toBe(6)
  } finally {
    await incremental.host.closeBroker()
    await complete.host.closeBroker()
  }
})

test("a changed mapping rebuilds every root even at the same dataset version", async () => {
  const original = fixture()
  const version = await original.write([
    { id: "a", name: "Original A", unused: "New A" },
    { id: "b", name: "Original B", unused: "New B" },
  ])
  await original.run(version.versionId)
  const changed = fixture(
    defineProjection(projection.id, Device)
      .fromDataset(dataset)
      .properties({ id: "id", name: "unused" }),
    original
  )
  try {
    await changed.run(version.versionId)
    expect(await changed.object("a")).toMatchObject({ properties: { name: "New A" } })
    expect(await changed.object("b")).toMatchObject({ properties: { name: "New B" } })
    expect(changed.lake.fullReads).toBe(2)
    expect(changed.lake.deltaReads).toBe(0)
  } finally {
    await original.host.closeBroker()
    await changed.host.closeBroker()
  }
})

/** The device type with one more property, and the projection mapping it as `projection` does. */
function redefined(extra: Property) {
  const type: ObjectTypeWithPropertyTokens = {
    ...Device,
    properties: [...Device.properties, extra],
  }
  const definition = defineProjection(projection.id, Device)
    .fromDataset(dataset)
    .properties({ id: "id", name: "name" })
    .withLinks({ parent: { link: Device.l.parent, sourceField: "parent", target: Device } })
  return { type, definition }
}

// Red proof: compare every revision in assertsLikeSource; the run then reads the whole version.
test("a property nothing maps records the new revisions without reading the dataset", async () => {
  const original = fixture()
  const version = await original.write([
    { id: "a", name: "A" },
    { id: "b", name: "B", parent: "a" },
  ])
  await original.run(version.versionId)
  const head = await original.active()
  const objects = [await original.object("a"), await original.object("b")]

  const { type, definition } = redefined(prop("note", "string"))
  const changed = fixture(definition, original, dataset, [type])
  try {
    const result = await changed.run(version.versionId)
    expect(result.run.progress).toEqual({
      sourceRowsRead: 0,
      sourceRowsSkipped: 0,
      sourceChangesRead: 0,
    })
    expect(changed.lake.fullReads).toBe(1)
    const active = await changed.active()
    expect(active).toMatchObject({
      ontologyRevision: getProjectionRegistry(changed.host).resolveSource(projection.id)
        .ontologyRevision,
    })
    expect(active!.ontologyRevision).not.toBe(head!.ontologyRevision)
    expect([await changed.object("a"), await changed.object("b")]).toEqual(objects)

    // The next version is a delta of that source.
    await changed.run((await changed.write([{ id: "a", name: "A2" }])).versionId)
    expect(await changed.object("a")).toMatchObject({ properties: { name: "A2" } })
    expect(await changed.object("b")).toBeNull()
    expect(changed.lake.fullReads).toBe(1)
  } finally {
    await original.host.closeBroker()
    await changed.host.closeBroker()
  }
})

// Red proof: leave the required set out of computeProjectionAssertionRevision; the run then
// applies as an empty delta and succeeds.
test("a property every object must now hold reads the whole version again", async () => {
  const original = fixture()
  const version = await original.write([{ id: "a", name: "A" }])
  await original.run(version.versionId)
  const head = await original.active()

  const { type, definition } = redefined(prop("serial", "string", { required: true }))
  const changed = fixture(definition, original, dataset, [type])
  try {
    const error = await changed.run(version.versionId).catch((error: unknown) => error)
    expect(String(error)).toContain("Missing required property 'serial'")
    expect(changed.lake.fullReads).toBe(2)
    expect(await changed.active()).toEqual(head)
  } finally {
    await original.host.closeBroker()
    await changed.host.closeBroker()
  }
})

// Red proof: omit updated_at from incremental comparison columns; the action remains the winner.
test("a timestamp-only delta re-evaluates mostRecent against a runtime edit", async () => {
  const timedDataset = defineDataset(dataset.id, {
    schema: [col("id", "string"), col("name", "string"), col("updated_at", "timestamp")],
  })
  const definition = defineProjection(projection.id, Device)
    .fromDataset(timedDataset)
    .properties({ id: "id", name: "name" })
    .resolveConflicts({ strategy: "mostRecent", sourceTimestamp: "updated_at" })
  const f = fixture(definition, undefined, timedDataset)
  try {
    await f.run(
      (await f.write([{ id: "a", name: "Source", updated_at: "2020-01-01T00:00:00.000Z" }]))
        .versionId
    )
    await createTestSixb(f.host)
      .objects(Device)
      .upsert({ properties: { id: "a", name: "Action" } })
    expect(await f.object("a")).toMatchObject({ properties: { name: "Action" } })
    await f.run(
      (await f.write([{ id: "a", name: "Source", updated_at: "2100-01-01T00:00:00.000Z" }]))
        .versionId
    )
    expect(await f.object("a")).toMatchObject({ properties: { name: "Source" } })
    expect(f.lake.fullReads).toBe(1)
  } finally {
    await f.host.closeBroker()
  }
})

// Red proof: restore the "dataset-mismatch" conflict in comparePinnedDatasetWatermarks; the
// rebound run fails with "does not match the active source dataset" and the old source stays.
test("rebinding a projection to a new dataset replaces its source and keeps edits", async () => {
  const original = fixture()
  await original.run(
    (
      await original.write([
        { id: "a", name: "A" },
        { id: "b", name: "B" },
      ])
    ).versionId
  )
  await createTestSixb(original.host)
    .objects(Device)
    .upsert({ properties: { id: "a", name: "Edited" } })

  const reboundDataset = defineDataset(`${dataset.id}.v2`, {
    schema: [col("id", "string"), col("name", "string"), col("updated_at", "timestamp")],
  })
  const rebound = fixture(
    defineProjection(projection.id, Device)
      .fromDataset(reboundDataset)
      .properties({ id: "id", name: "name" }),
    original,
    reboundDataset
  )
  try {
    const version = await rebound.write([
      { id: "a", name: "A2", updated_at: "2026-01-01T00:00:00.000Z" },
      { id: "c", name: "C", updated_at: "2026-01-01T00:00:00.000Z" },
    ])
    await rebound.run(version.versionId)
    expect(await rebound.active()).toMatchObject({
      datasetVersion: { datasetId: reboundDataset.id, versionId: version.versionId },
    })
    expect(await rebound.object("a")).toMatchObject({ properties: { name: "Edited" } })
    expect(await rebound.object("b")).toBeNull()
    expect(await rebound.object("c")).toMatchObject({ properties: { name: "C" } })
    expect(rebound.lake.deltaReads).toBe(0)
  } finally {
    await original.host.closeBroker()
    await rebound.host.closeBroker()
  }
})

/** More devices than one commit applies, every name ending with `suffix`. */
function manyDevices(suffix: string): DatasetRow[] {
  return Array.from({ length: 1_200 }, (_, i) => ({ id: `d${i}`, name: `${i}-${suffix}` }))
}

// Red proof: in AttemptCommits, record nothing; the second attempt, which reads no further than
// the first, then looks stuck although it committed.
test("an interrupted run keeps what it applied, and its next attempt finishes it", async () => {
  const f = fixture()
  const version = await f.write(manyDevices("first"))

  f.lake.failsAfter = 1_150
  await expect(f.run(version.versionId)).rejects.toThrow("synthetic interruption")
  const partial = await f.active()
  expect(partial).toMatchObject({ applying: { first: true } })
  const applied = await f.object("d0")
  expect(applied).toMatchObject({ properties: { name: "0-first" } })
  expect(await f.object("d1199")).toBeNull()

  f.lake.failsAfter = Number.POSITIVE_INFINITY
  const { run } = await f.run(version.versionId)
  expect(run).toMatchObject({ status: "succeeded", attempt: 2, lastProgress: { attempt: 2 } })
  expect(await f.active()).toMatchObject({ applying: null })
  expect(await f.object("d0")).toEqual(applied)
  expect(await f.object("d1199")).not.toBeNull()
})

// Red proof: in mayReadChanges, return false while a run is applying; the retry then reads the
// whole version.
test("a retry reads the dataset's changes again when the run started from a whole version", async () => {
  const f = fixture()
  await f.run((await f.write(manyDevices("first"))).versionId)
  const second = await f.write(manyDevices("second"))

  f.lake.failsAfter = 1_150
  await expect(f.run(second.versionId)).rejects.toThrow("synthetic interruption")
  expect(await f.active()).toMatchObject({ applying: { first: false, changesSuffice: true } })

  f.lake.failsAfter = Number.POSITIVE_INFINITY
  const { run } = await f.run(second.versionId)
  expect(run).toMatchObject({ status: "succeeded", lastProgress: { attempt: 2 } })
  expect(f.lake.fullReads).toBe(1)
  expect(f.lake.deltaReads).toBe(2)
  for (const id of ["d0", "d1199"]) {
    expect((await f.object(id))?.properties.name).toEndWith("-second")
  }
})

// Red proof: in mayReadChanges, ignore `applying`; the third version's changes then come without
// the objects it has in common with the first.
test("a version after a partly applied one reads the whole dataset", async () => {
  const f = fixture()
  await f.run((await f.write(manyDevices("first"))).versionId)
  const second = await f.write(manyDevices("second"))
  f.lake.failsAfter = 1_150
  await expect(f.run(second.versionId)).rejects.toThrow("synthetic interruption")

  await f.cancelLast()

  f.lake.failsAfter = Number.POSITIVE_INFINITY
  await f.run((await f.write(manyDevices("first"))).versionId)
  expect(f.lake.fullReads).toBe(2)
  for (const id of ["d0", "d999", "d1199"]) {
    expect((await f.object(id))?.properties.name).toEndWith("-first")
  }
  expect(await f.active()).toMatchObject({ applying: null })
})
