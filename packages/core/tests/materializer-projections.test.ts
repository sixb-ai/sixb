import { describe, expect, test } from "bun:test"
import {
  col,
  defineDataset,
  defineObjectType,
  defineProjection,
  InMemoryStorage,
  OntologyRegistry,
  prop,
} from "../src"
import { createTestingScope } from "../src/execution/scopes"
import { createEventId, createOntologyMaterializer, ProjectionRegistry } from "../src/materializer"
import {
  type Storage,
  StorageTransactionError,
  type StorageTransactionOptions,
} from "../src/storage"
import { getInMemoryOntologyStorageTestingAdapter } from "../src/storage/ontology/in-memory/testing"
import { queueTestProjectionRun, startTestProjectionRun } from "../src/testing"
import {
  atomic,
  claimProjectionExecution,
  createMaterializerFixture,
  Device,
  entries,
  projectionScope,
  replacement,
  sourceEntry,
  sourceEntryWithParent,
} from "./materializer-fixture"

const ref = (primaryId: string) => ({ objectTypeId: "Device", primaryId })

describe("ontology materializer projection replacement", () => {
  test("lets the ontology commit decide how a replacement run ends", async () => {
    // Removal proof: in `replacementDecision` (finish-run.ts), return the caller's decision when the
    // commit exists; the run ends `failed` although its version is applied.
    const { materializer, storage, projections } = createMaterializerFixture()
    const datasetVersion = {
      datasetId: "devices",
      versionId: "guarded-finish",
      createdAt: "2026-01-01T00:00:00.000Z",
    }
    const execution = await claimProjectionExecution(storage, projections, {
      runId: "guarded-finish-run",
      projectionId: "devices",
      protocol: "replacement",
      datasetVersion,
    })
    const finish = (status: "succeeded" | "failed") =>
      materializer.projections.finishRun({
        protocol: "replacement",
        source: { projectionId: "devices" },
        datasetVersion,
        execution,
        status,
      })

    await expect(finish("succeeded")).rejects.toThrow("before its ontology commit exists")
    await materializer.projections.replace({
      source: { projectionId: "devices" },
      datasetVersion,
      execution,
      entries: entries([sourceEntry("one", "one")]),
    })
    await expect(finish("failed")).resolves.toMatchObject({ status: "succeeded" })
    expect(
      await storage.projectionRuns.getById({ projectId: "project", id: execution.projectionRunId })
    ).toMatchObject({ status: "succeeded", error: undefined })
  })

  test("rejects a run whose durable target types do not match the projection", async () => {
    const { materializer, storage, projections } = createMaterializerFixture()
    const resolved = projections.resolveSource("devices")
    const datasetVersion = {
      datasetId: "devices",
      versionId: "wrong-target",
      createdAt: "2026-01-01T00:00:00.000Z",
    }
    const run = await startTestProjectionRun(storage, {
      id: "wrong-target-run",
      projectId: "project",
      identity: {
        projectionId: resolved.projectionId,
        projectionKind: "object",
        protocol: "replacement",
        datasetVersion,
        ontologyRevision: resolved.ontologyRevision,
        projectionRevision: resolved.projectionRevision,
        ownershipHash: resolved.ownershipHash,
      },
      target: { objectTypeId: "Secret" },
    })
    let consumed = false
    async function* shouldNotBeConsumed() {
      consumed = true
      yield sourceEntry("one", "one")
    }

    await expect(
      materializer.projections.replace({
        source: { projectionId: "devices" },
        datasetVersion,
        execution: run.execution,
        entries: shouldNotBeConsumed(),
      })
    ).rejects.toMatchObject({ kind: "run-correlation" })
    expect(consumed).toBe(false)
  })

  test("deletes links before objects, and writes events last", async () => {
    const { materializer, storage } = createMaterializerFixture({
      dependencies: { batching: { statePageRows: 1, planChunkRows: 50 } },
    })
    await materializer.projections.replace(
      replacement("physical-v1", "2026-01-01T00:00:00Z", [
        sourceEntryWithParent("one", "one", "two"),
        sourceEntry("two", "two"),
      ])
    )
    const writes: string[] = []
    getInMemoryOntologyStorageTestingAdapter(storage.ontology).setTestHooks({
      beforeWrite(boundary) {
        writes.push(boundary)
      },
    })
    await materializer.projections.replace(replacement("physical-v2", "2026-01-02T00:00:00Z", []))
    const linkDelete = writes.indexOf("effective.link.delete")
    const objectDelete = writes.indexOf("effective.object.delete")
    const outbox = writes.indexOf("outbox.insert")
    expect(linkDelete).toBeGreaterThanOrEqual(0)
    expect(linkDelete).toBeLessThan(objectDelete)
    expect(objectDelete).toBeLessThan(outbox)
  })

  test("withdraws missing source, and preserves dormant edits", async () => {
    const { materializer, storage } = createMaterializerFixture()
    const first = await materializer.projections.replace(
      replacement("v1", "2026-01-01T00:00:00Z", [
        sourceEntry("0", "device-0"),
        sourceEntry("1", "device-1"),
      ])
    )
    expect(first.eventCount).toBe(2)

    await materializer.edits.commit(
      atomic("edit", [
        {
          id: "patch",
          kind: "object.patch",
          ref: ref("0"),
          set: { name: "edited" },
          unset: [],
          reset: [],
        },
      ])
    )
    const second = await materializer.projections.replace(
      replacement("v2", "2026-01-02T00:00:00Z", [])
    )
    expect(second.eventCount).toBe(2)
    expect(
      await storage.objects.getByPrimaryId({
        projectId: "project",
        objectTypeId: "Device",
        primaryId: "0",
      })
    ).toBeNull()

    await materializer.projections.replace(
      replacement("v3", "2026-01-03T00:00:00Z", [sourceEntry("0", "source-returned")])
    )
    expect(
      (
        await storage.objects.getByPrimaryId({
          projectId: "project",
          objectTypeId: "Device",
          primaryId: "0",
        })
      )?.properties.name
    ).toBe("edited")
  })

  test("fast replay does not consume entries and stale/ambiguous watermarks fail before reading", async () => {
    const { materializer } = createMaterializerFixture()
    const first = await materializer.projections.replace(
      replacement("v1", "2026-01-02T00:00:00Z", [sourceEntry("one", "one")])
    )
    let consumed = false
    async function* shouldNotRun() {
      consumed = true
      yield sourceEntry("bad", "bad")
    }
    const replay = await materializer.projections.replace({
      ...replacement("v1", "2026-01-02T00:00:00Z", [], "run-v1"),
      entries: shouldNotRun(),
    })
    expect(first.created).toBe(true)
    expect(replay.created).toBe(false)
    expect(consumed).toBe(false)

    await expect(
      materializer.projections.replace(replacement("older", "2026-01-01T00:00:00Z", []))
    ).rejects.toMatchObject({ kind: "projection-fence" })
    await expect(
      materializer.projections.replace(replacement("ambiguous", "2026-01-02T00:00:00Z", []))
    ).rejects.toMatchObject({ kind: "projection-fence" })
    await expect(
      materializer.projections.replace(
        replacement("v1", "2026-01-03T00:00:00Z", [], "run-v1-metadata")
      )
    ).rejects.toThrow("immutable dataset version id with different metadata")
  })

  test("ends a run pinned to a definition that is no longer deployed", async () => {
    const { materializer, storage, projections } = createMaterializerFixture()
    const resolved = projections.resolveSource("devices")
    const identity = {
      projectionId: resolved.projectionId,
      projectionKind: "object" as const,
      protocol: "replacement" as const,
      datasetVersion: {
        datasetId: "devices",
        versionId: "before-deploy",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      ontologyRevision: resolved.ontologyRevision,
      projectionRevision: "revision-before-deploy",
      ownershipHash: resolved.ownershipHash,
    }
    const run = await startTestProjectionRun(storage, {
      id: "before-deploy-run",
      projectId: "project",
      identity,
      target: { objectTypeId: "Device" },
    })

    await materializer.projections.finishRun({
      protocol: "replacement",
      source: { projectionId: "devices" },
      datasetVersion: identity.datasetVersion,
      execution: run.execution,
      status: "failed",
    })

    await expect(
      storage.projectionRuns.getById({ projectId: "project", id: run.run.id })
    ).resolves.toMatchObject({ status: "failed" })
    // Success still needs the run's commit, and only the deployed definition can commit.
    const other = await startTestProjectionRun(storage, {
      id: "before-deploy-success",
      projectId: "project",
      identity: {
        ...identity,
        datasetVersion: { ...identity.datasetVersion, versionId: "before-deploy-success" },
      },
      target: { objectTypeId: "Device" },
    })
    await expect(
      materializer.projections.finishRun({
        protocol: "replacement",
        source: { projectionId: "devices" },
        datasetVersion: { ...identity.datasetVersion, versionId: "before-deploy-success" },
        execution: other.execution,
        status: "succeeded",
      })
    ).rejects.toThrow("cannot succeed before its ontology commit exists")
  })

  test("supersedes a run only while a later version still stands to replace it", async () => {
    // Removal proof: skip `assertRunSuperseded`; the run below is superseded by a failed run.
    const { materializer, storage, projections } = createMaterializerFixture()
    const resolved = projections.resolveSource("devices")
    const identity = (versionId: string, createdAt: string) => ({
      projectionId: resolved.projectionId,
      projectionKind: "object" as const,
      protocol: "replacement" as const,
      datasetVersion: { datasetId: "devices", versionId, createdAt },
      ontologyRevision: resolved.ontologyRevision,
      projectionRevision: resolved.projectionRevision,
      ownershipHash: resolved.ownershipHash,
    })
    // A run of a later version failed before this one started: it replaces nothing.
    const newer = await startTestProjectionRun(storage, {
      id: "newer-run",
      projectId: "project",
      identity: identity("newer", "2026-01-03T00:00:00.000Z"),
      target: { objectTypeId: "Device" },
    })
    await storage.projectionRuns.finish({
      id: newer.run.id,
      projectId: "project",
      executionToken: newer.execution.executionToken,
      identity: newer.run.identity,
      protocol: "replacement",
      status: "failed",
    })

    const stale = identity("stale", "2026-01-01T00:00:00.000Z")
    const run = await startTestProjectionRun(storage, {
      id: "stale-run",
      projectId: "project",
      identity: stale,
      target: { objectTypeId: "Device" },
    })
    const supersede = () =>
      materializer.projections.finishRun({
        protocol: "replacement",
        source: { projectionId: "devices" },
        datasetVersion: stale.datasetVersion,
        execution: run.execution,
        status: "superseded",
      })

    await expect(supersede()).rejects.toThrow("cannot be superseded")

    await queueTestProjectionRun(storage, {
      id: "newest-run",
      projectId: "project",
      identity: identity("newest", "2026-01-04T00:00:00.000Z"),
      target: { objectTypeId: "Device" },
    })
    await supersede()

    await expect(
      storage.projectionRuns.getById({ projectId: "project", id: run.run.id })
    ).resolves.toMatchObject({ status: "superseded", error: undefined })
  })

  test("rechecks a same-run fast replay in one fenced transaction", async () => {
    class ReplayStorage extends InMemoryStorage {
      transactions = 0

      override async transaction<T>(
        run: (tx: Storage) => Promise<T> | T,
        options?: StorageTransactionOptions
      ): Promise<T> {
        this.transactions += 1
        return super.transaction(run, options)
      }
    }

    const storage = new ReplayStorage()
    const { materializer } = createMaterializerFixture({ storage })
    await materializer.projections.replace(
      replacement("replay-retry", "2026-01-01T00:00:00Z", [sourceEntry("one", "one")])
    )
    storage.transactions = 0

    const replay = await materializer.projections.replace(
      replacement("replay-retry", "2026-01-01T00:00:00Z", [], "run-replay-retry")
    )

    expect(replay.created).toBe(false)
    expect(storage.transactions).toBe(1)
  })

  test("fences a replacement replay reclaimed after its fast preflight", async () => {
    class ReplayFenceStorage extends InMemoryStorage {
      beforeNextTransaction?: () => Promise<void>

      override async transaction<T>(
        run: (tx: Storage) => Promise<T> | T,
        options?: StorageTransactionOptions
      ): Promise<T> {
        const before = this.beforeNextTransaction
        this.beforeNextTransaction = undefined
        await before?.()
        return super.transaction(run, options)
      }
    }

    const storage = new ReplayFenceStorage()
    const { materializer, projections } = createMaterializerFixture({ storage })
    const base = replacement("replay-fence", "2026-01-01T00:00:00Z", [], "replay-fence-run")
    const execution = await claimProjectionExecution(storage, projections, {
      runId: base.execution.projectionRunId,
      projectionId: base.source.projectionId,
      protocol: "replacement",
      datasetVersion: base.datasetVersion,
    })
    const command = { ...base, execution }
    await materializer.projections.replace(command)

    storage.beforeNextTransaction = async () => {
      await claimProjectionExecution(storage, projections, {
        runId: execution.projectionRunId,
        projectionId: base.source.projectionId,
        protocol: "replacement",
        datasetVersion: base.datasetVersion,
      })
    }

    await expect(
      materializer.projections.replace({ ...command, entries: entries([]) })
    ).rejects.toThrow("execution token is stale")
  })

  test("refuses a run whose version another run applied meanwhile", async () => {
    const { materializer, storage, projections } = createMaterializerFixture()
    const datasetVersion = {
      datasetId: "devices",
      versionId: "same-semantic-version",
      createdAt: "2026-01-01T00:00:00.000Z",
    }
    const losingExecution = await claimProjectionExecution(storage, projections, {
      runId: "semantic-loser",
      projectionId: "devices",
      protocol: "replacement",
      datasetVersion,
    })
    const winningExecution = await claimProjectionExecution(storage, projections, {
      runId: "semantic-winner",
      projectionId: "devices",
      protocol: "replacement",
      datasetVersion,
    })

    const reading = Promise.withResolvers<void>()
    const resumed = Promise.withResolvers<void>()
    async function* losingEntries() {
      yield sourceEntry("one", "one")
      reading.resolve()
      await resumed.promise
    }

    const losing = materializer.projections.replace({
      source: { projectionId: "devices" },
      datasetVersion,
      execution: losingExecution,
      entries: losingEntries(),
    })
    await reading.promise
    await materializer.projections.replace({
      source: { projectionId: "devices" },
      datasetVersion,
      execution: winningExecution,
      entries: entries([sourceEntry("one", "one")]),
    })
    resumed.resolve()

    await expect(losing).rejects.toMatchObject({ kind: "idempotency" })
    await materializer.projections.finishRun({
      protocol: "replacement",
      source: { projectionId: "devices" },
      datasetVersion,
      execution: losingExecution,
      status: "failed",
    })
  })

  test("writes nothing of a single chunk after late malformed and cancelled ingress", async () => {
    const { materializer, storage } = createMaterializerFixture()
    await materializer.projections.replace(
      replacement("stable-v1", "2026-01-01T00:00:00Z", [sourceEntry("one", "stable")])
    )
    const activeBefore = await storage.ontology.sources.getActive({
      projectId: "project",
      source: { projectionId: "devices" },
    })

    async function* malformedLate() {
      yield sourceEntry("one", "candidate")
      const invalidRef = { source: ref("one"), linkId: "parent", target: ref("one") }
      yield {
        root: { kind: "link" as const, ref: invalidRef },
        assertions: [{ kind: "link" as const, ref: invalidRef }],
      }
    }
    await expect(
      materializer.projections.replace({
        ...replacement("malformed-v2", "2026-01-02T00:00:00Z", []),
        entries: malformedLate(),
      })
    ).rejects.toThrow("requires an object root")

    const controller = new AbortController()
    async function* cancelledLate() {
      yield sourceEntry("one", "cancelled")
      controller.abort(new DOMException("late cancellation", "AbortError"))
      yield sourceEntry("two", "two")
    }
    await expect(
      materializer.projections.replace({
        ...replacement("cancelled-v3", "2026-01-03T00:00:00Z", []),
        entries: cancelledLate(),
        signal: controller.signal,
      })
    ).rejects.toThrow("late cancellation")

    const activeAfter = await storage.ontology.sources.getActive({
      projectId: "project",
      source: { projectionId: "devices" },
    })
    expect(activeAfter?.materializationId).toBe(activeBefore?.materializationId)
    expect(activeAfter?.datasetVersion.versionId).toBe("stable-v1")
    expect(
      await storage.objects.getByPrimaryId({
        projectId: "project",
        objectTypeId: "Device",
        primaryId: "one",
      })
    ).toMatchObject({ properties: { name: "stable" } })
  })

  test("rejects multiple replacement links in one cardinality-one scope", async () => {
    const conflictingRoot = {
      root: { kind: "object" as const, ref: ref("one") },
      assertions: [
        { kind: "object" as const, ref: ref("one"), properties: { name: "one" } },
        {
          kind: "link" as const,
          ref: { source: ref("one"), linkId: "parent", target: ref("two") },
        },
        {
          kind: "link" as const,
          ref: { source: ref("one"), linkId: "parent", target: ref("three") },
        },
      ],
    }
    for (const statePageRows of [1, 1_000]) {
      const { materializer } = createMaterializerFixture({
        dependencies: { batching: { statePageRows } },
      })
      await expect(
        materializer.projections.replace(
          replacement(`cardinality-${statePageRows}`, "2026-01-01T00:00:00Z", [
            conflictingRoot,
            sourceEntry("two", "two"),
            sourceEntry("three", "three"),
          ])
        )
      ).rejects.toThrow("cardinality one")
    }
  })

  test("keeps a scope override authoritative when the projected cardinality-one target changes", async () => {
    const { materializer, storage } = createMaterializerFixture({
      dependencies: { batching: { statePageRows: 1 } },
    })
    await materializer.projections.replace(
      replacement("competitor-v1", "2026-01-01T00:00:00Z", [
        sourceEntry("one", "one"),
        sourceEntry("two", "two"),
        sourceEntry("three", "three"),
      ])
    )
    await materializer.edits.commit(
      atomic("competitor-edit", [
        {
          id: "link",
          kind: "link.upsert",
          ref: { source: ref("one"), linkId: "parent", target: ref("two") },
        },
      ])
    )
    await materializer.projections.replace(
      replacement("competitor-v2", "2026-01-02T00:00:00Z", [
        sourceEntryWithParent("one", "one", "three"),
        sourceEntry("two", "two"),
        sourceEntry("three", "three"),
      ])
    )
    expect(
      (
        await storage.objects.listLinks({
          projectId: "project",
          objectTypeId: "Device",
          objectId: "one",
        })
      ).map((link) => link.targetId)
    ).toEqual(["two"])

    await expect(
      materializer.projections.replace(
        replacement("competitor-v3", "2026-01-03T00:00:00Z", [
          {
            ...sourceEntry("one", "one"),
            assertions: [
              ...sourceEntry("one", "one").assertions,
              { kind: "link", ref: { source: ref("one"), linkId: "parent", target: ref("three") } },
              { kind: "link", ref: { source: ref("one"), linkId: "parent", target: ref("four") } },
            ],
          },
          sourceEntry("two", "two"),
          sourceEntry("three", "three"),
          sourceEntry("four", "four"),
        ])
      )
    ).rejects.toThrow("cardinality one")

    await materializer.edits.commit(
      atomic("competitor-reset", [
        {
          id: "reset",
          kind: "link.reset",
          ref: { source: ref("one"), linkId: "parent", target: ref("two") },
        },
      ])
    )
    expect(
      (
        await storage.objects.listLinks({
          projectId: "project",
          objectTypeId: "Device",
          objectId: "one",
        })
      ).map((link) => link.targetId)
    ).toEqual(["three"])
  })

  test("leaves nothing of a chunk that is cancelled before it commits", async () => {
    const controller = new AbortController()
    const { materializer, storage } = createMaterializerFixture()
    getInMemoryOntologyStorageTestingAdapter(storage.ontology).setTestHooks({
      beforeWrite(boundary) {
        if (boundary === "outbox.insert") controller.abort()
      },
    })

    await expect(
      materializer.projections.replace({
        ...replacement("aborted", "2026-01-01T00:00:00Z", [sourceEntry("one", "one")]),
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(await storage.objects.getByPrimaryId({ projectId: "project", ...ref("one") })).toBeNull()
    expect(
      await storage.ontology.sources.getActive({
        projectId: "project",
        source: { projectionId: "devices" },
      })
    ).toBeNull()
  })

  test("runs a chunk again when another commit got in its way, as the same commit", async () => {
    let ticks = 0
    let attempts = 0
    const { materializer, storage } = createMaterializerFixture({
      dependencies: { clock: () => new Date(Date.UTC(2026, 0, 2) + ticks++) },
    })
    getInMemoryOntologyStorageTestingAdapter(storage.ontology).setTestHooks({
      beforeWrite(boundary) {
        if (boundary !== "finalize") return
        if (attempts++ === 0) {
          throw new StorageTransactionError("try again", { code: "serialization_failure" })
        }
      },
    })

    const result = await materializer.projections.replace(
      replacement("retried", "2026-01-01T00:00:00Z", [sourceEntry("one", "one")])
    )
    expect(attempts).toBe(2)

    // Its commit, its source and its events keep the time it was given, whatever the retries.
    const commit = await storage.ontology.commits.getById({
      projectId: "project",
      id: result.commitId,
    })
    const active = await storage.ontology.sources.getActive({
      projectId: "project",
      source: { projectionId: "devices" },
    })
    const [event] = await storage.ontology.outbox.claim({
      projectId: "project",
      now: "2027-01-01T00:00:00.000Z",
      limit: 10,
      leaseId: "retried-events",
      leaseExpiresAt: "2027-01-01T01:00:00.000Z",
    })
    expect(commit?.committedAt).toBe(result.committedAt)
    expect(active).toMatchObject({ lastCommitId: result.commitId, updatedAt: result.committedAt })
    expect(event?.envelope).toMatchObject({
      id: createEventId("project", result.commitId, 0),
      occurredAt: result.committedAt,
    })
  })

  test("executes a standalone link projection replacement", async () => {
    const joins = defineDataset("device-peers", {
      schema: [col("source_id", "string"), col("target_id", "string")],
    })
    const definition = defineProjection("device-peers", Device.l.peers)
      .fromDataset(joins)
      .sourceField("source_id")
      .targetField("target_id")
    const ontology = new OntologyRegistry({ sources: [Device] })
    const projections = new ProjectionRegistry({
      projections: [definition],
      ontology,
      datasetsById: new Map([[joins.id, joins]]),
    })
    const storage = new InMemoryStorage()
    const materializer = createOntologyMaterializer({
      projectId: "project",
      ontology,
      projections,
      storage,
      dependencies: {
        clock: () => new Date("2026-01-02T00:00:00Z"),
      },
    })
    await materializer
      .withScope(
        createTestingScope({
          projectId: "project",
          executionId: "standalone-link-request-execution",
          requestId: "standalone-link-request",
          correlationId: "standalone-link-correlation",
        })
      )
      .edits.commit(
        atomic("standalone-link-endpoints", [
          {
            id: "one",
            kind: "object.create",
            ref: ref("one"),
            properties: { name: "one" },
          },
          {
            id: "two",
            kind: "object.create",
            ref: ref("two"),
            properties: { name: "two" },
          },
        ])
      )
    const linkRef = { source: ref("one"), linkId: "peers", target: ref("two") }
    const datasetVersion = {
      datasetId: "device-peers",
      versionId: "links-v1",
      createdAt: "2026-01-01T00:00:00Z",
    }
    const execution = await claimProjectionExecution(storage, projections, {
      runId: "standalone-link-run",
      projectionId: "device-peers",
      protocol: "replacement",
      datasetVersion,
    })
    const result = await materializer
      .withScope(
        await projectionScope(storage, {
          projectId: "project",
          projectionId: "device-peers",
          runId: execution.projectionRunId,
        })
      )
      .projections.replace({
        source: { projectionId: "device-peers" },
        datasetVersion,
        execution,
        entries: entries([
          {
            root: { kind: "link", ref: linkRef },
            assertions: [{ kind: "link", ref: linkRef }],
          },
        ]),
      })
    expect(result.eventCount).toBe(1)
    expect(
      await storage.objects.listLinks({
        projectId: "project",
        objectTypeId: "Device",
        objectId: "one",
      })
    ).toEqual([expect.objectContaining({ linkId: "peers", sourceId: "one", targetId: "two" })])
  })

  test("enforces resolved projection roots, property ownership, and unsupported link properties", async () => {
    const Owned = defineObjectType({
      id: "Owned",
      name: "Owned",
      properties: [
        prop("id", "string", { primary: true, required: true }),
        prop("owned", "string", { required: true }),
        prop("unowned", "string"),
      ],
    })
    const dataset = defineDataset("owned", {
      schema: [col("id", "string"), col("owned", "string")],
    })
    const definition = defineProjection("owned", Owned)
      .fromDataset(dataset)
      .properties({ id: "id", owned: "owned" })
    const ontology = new OntologyRegistry({ sources: [Owned] })
    const projections = new ProjectionRegistry({
      projections: [definition],
      ontology,
      datasetsById: new Map([[dataset.id, dataset]]),
    })
    const storage = new InMemoryStorage()
    const materializer = createOntologyMaterializer({
      projectId: "project",
      ontology,
      projections,
      storage,
      dependencies: {
        clock: () => new Date("2026-01-01T00:00:00Z"),
        materializationId: () => "owned-materialization",
      },
    })
    const datasetVersion = {
      datasetId: "owned",
      versionId: "v1",
      createdAt: "2026-01-01T00:00:00Z",
    }
    const execution = await claimProjectionExecution(storage, projections, {
      runId: "owned-run",
      projectionId: "owned",
      protocol: "replacement",
      datasetVersion,
    })
    await expect(
      materializer
        .withScope(
          await projectionScope(storage, {
            projectId: "project",
            projectionId: "owned",
            runId: execution.projectionRunId,
          })
        )
        .projections.replace({
          source: { projectionId: "owned" },
          datasetVersion,
          execution,
          entries: entries([
            {
              root: { kind: "object", ref: { objectTypeId: "Owned", primaryId: "one" } },
              assertions: [
                {
                  kind: "object",
                  ref: { objectTypeId: "Owned", primaryId: "one" },
                  properties: { owned: "yes", unowned: "no" },
                },
              ],
            },
          ]),
        })
    ).rejects.toThrow("unowned property")

    const { materializer: fixtureMaterializer } = createMaterializerFixture()
    await expect(
      fixtureMaterializer.projections.replace({
        ...replacement("wrong-root", "2026-01-01T00:00:00Z", []),
        entries: entries([
          {
            root: {
              kind: "link",
              ref: { source: ref("one"), linkId: "parent", target: ref("two") },
            },
            assertions: [
              {
                kind: "link",
                ref: { source: ref("one"), linkId: "parent", target: ref("two") },
              },
            ],
          },
        ]),
      })
    ).rejects.toThrow("requires an object root")
    await expect(
      fixtureMaterializer.projections.replace({
        ...replacement("link-properties", "2026-01-01T00:00:00Z", []),
        entries: entries([
          {
            ...sourceEntryWithParent("one", "one", "two"),
            assertions: sourceEntryWithParent("one", "one", "two").assertions.map((assertion) =>
              assertion.kind === "link" ? { ...assertion, properties: {} } : assertion
            ),
          },
          sourceEntry("two", "two"),
        ]),
      })
    ).rejects.toThrow("does not map link assertion properties")
  })
})
