import { expect, test } from "bun:test"
import {
  col,
  type DatasetDefinition,
  defineDataset,
  defineObjectType,
  defineProjection,
  link,
  OntologyRegistry,
  prop,
  type Storage,
} from ".."
import type { TrustedPrimitiveRef } from "../execution"
import { restoreTrustedPrimitiveExecutionScope } from "../execution/durable"
import { createTestingScope } from "../execution/scopes"
import {
  MaterializationConflictError,
  MaterializationValidationError,
} from "../materialization/errors"
import { linkRefKey, projectionEntityKey } from "../materialization/refs"
import type {
  ExpectedLinkRevision,
  ExpectedObjectRevision,
  OntologyLinkRef,
  OntologyMaterializer,
} from "../materializer"
import {
  createLinkScopeFingerprint,
  createOntologyMaterializer,
  type OntologyEditOperation,
  ProjectionRegistry,
  type ProjectionSourceBase,
  type ProjectionSourceDeletion,
  type ProjectionSourceEntry,
} from "../materializer"
import type {
  ActionRunStorage,
  OntologyCommitWrite,
  OntologyReplacementPlanStorage,
  PlannedReplacementIdentity,
  ProjectionExecution,
  ProjectionRunClaim,
  ProjectionRunStorage,
  RecordActionRunInput,
} from "../storage"
import {
  createTestActionExecution,
  createTestActionRunRecord,
  recordTestActionRun,
} from "./action-execution"
import { pauseBefore } from "./paused-storage"
import {
  createTestProjectionExecution,
  endTestProjectionRun,
  queueTestProjectionRun,
  startTestProjectionRun,
} from "./projection-execution"

export interface MaterializerStorageContractProvider<TStorage extends Storage> {
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
  /**
   * Write transactions run side by side instead of one after another. Resolves once `competing`
   * waits on a lock another transaction holds, or once it settles without waiting.
   */
  readonly waitForLockWait?: (storage: TStorage, competing: Promise<unknown>) => Promise<void>
  /**
   * Moves the transaction ids that commits and plans recorded far ahead of the store's own, as a
   * logical restore from a cluster further along leaves them.
   */
  readonly restoreFromClusterAhead?: (storage: TStorage) => Promise<void>
  /** How many entity touches of commits the store still records. */
  readonly countCommitTouches: (storage: TStorage) => Promise<number>
  /**
   * Deletes every commit touch as a purge that has not seen a plan opening yet would, leaving the
   * record that they are gone. Only a store whose purge can race a plan's opening provides it.
   */
  readonly losePlanTouchesToPurge?: (storage: TStorage) => Promise<void>
  /**
   * Takes a queued replacement run while another run of its projection runs, as a worker of a
   * version before one run at a time did. The materializer still has to fence the two.
   */
  readonly claimBesideRunning: (
    storage: TStorage,
    run: { readonly projectId: string; readonly id: string }
  ) => Promise<ProjectionRunClaim>
}

type ContractStorage = Storage & {
  readonly actionRuns: ActionRunStorage
  readonly projectionRuns: ProjectionRunStorage
}

const Device = defineObjectType({
  id: "StorageContractDevice",
  name: "Device",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("name", "string", { required: true }),
    prop("temperature", "double", { mode: "telemetry" }),
  ],
  links: [link.self("parent", { cardinality: "one" }), link.self("peers", { cardinality: "many" })],
})

const devices = defineDataset("storage_contract_devices", {
  schema: [
    col("id", "string"),
    col("name", "string"),
    col("parent_id", "string", { nullable: true }),
  ],
})
const readings = defineDataset("storage_contract_readings", {
  schema: [col("device_id", "string"), col("at", "timestamp"), col("value", "float64")],
})
const devicePeers = defineDataset("storage_contract_device_peers", {
  schema: [col("source_id", "string"), col("target_id", "string")],
})
const ConflictDevice = defineObjectType({
  id: "StorageContractConflictDevice",
  name: "Conflict device",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("name", "string", { required: true }),
    prop("state", "string", { required: true }),
  ],
})
const conflictDevices = defineDataset("storage_contract_conflict_devices", {
  schema: [
    col("id", "string"),
    col("name", "string"),
    col("state", "string"),
    col("updated_at", "timestamp"),
  ],
})
const deviceProjection = defineProjection("storage_contract_devices", Device)
  .fromDataset(devices)
  .properties({ id: "id", name: "name" })
  .withLinks({
    parent: {
      link: Device.l.parent,
      sourceField: "parent_id",
      target: Device,
    },
  })
const temperatureProjection = defineProjection(
  "storage_contract_temperatures",
  Device.p.temperature
)
  .fromDataset(readings)
  .points({ objectId: "device_id", at: "at", value: "value" })
const devicePeersProjection = defineProjection("storage_contract_device_peers", Device.l.peers)
  .fromDataset(devicePeers)
  .sourceField("source_id")
  .targetField("target_id")
const conflictDeviceProjection = defineProjection(
  "storage_contract_conflict_devices",
  ConflictDevice
)
  .fromDataset(conflictDevices)
  .properties({ id: "id", name: "name", state: "state" })
  .resolveConflicts({ strategy: "mostRecent", sourceTimestamp: "updated_at" })

const Customer = defineObjectType({
  id: "StorageContractCustomer",
  name: "Customer",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("name", "string", { required: true }),
  ],
})
const customers = defineDataset("storage_contract_customers", {
  schema: [col("id", "string"), col("name", "string")],
})
const customerProjection = defineProjection("storage_contract_customers", Customer)
  .fromDataset(customers)
  .properties({ id: "id", name: "name" })
  .whenMissing("remove")

const ontology = new OntologyRegistry({ sources: [Device, ConflictDevice, Customer] })
const projections = new ProjectionRegistry({
  projections: [
    deviceProjection,
    temperatureProjection,
    devicePeersProjection,
    conflictDeviceProjection,
    customerProjection,
  ],
  ontology,
  datasetsById: new Map<string, DatasetDefinition>([
    [devices.id, devices],
    [readings.id, readings],
    [devicePeers.id, devicePeers],
    [conflictDevices.id, conflictDevices],
    [customers.id, customers],
  ]),
})

export function runMaterializerStorageContractSuite<TStorage extends Storage>(
  name: string,
  provider: MaterializerStorageContractProvider<TStorage>
): void {
  const { waitForLockWait } = provider

  // Regression: replacing previousSourceRows with only the latest manifest loses "a" at v3.
  // Removing root retirement checks from cleanup deletes "a" when v1 becomes terminal.
  test(`${name} retains current roots across deltas, cleanup, overrides and full replacement`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    let ordinal = 0
    const projectId = "materializer-storage-contract"
    const source = { projectionId: devices.id }
    const materializer = createOntologyMaterializer({
      projectId,
      ontology,
      projections,
      storage,
      dependencies: { batching: { sourceStageRows: 1, statePageRows: 1, planChunkRows: 1 } },
    })
    const active = async (): Promise<ProjectionSourceBase> => {
      const current = await materializer.projections.getActive(source)
      if (!current?.lastCommitId) throw new Error("Missing source head")
      return { materializationId: current.materializationId, lastCommitId: current.lastCommitId }
    }
    const replace = async (
      values: readonly (ProjectionSourceEntry | ProjectionSourceDeletion)[],
      base?: ProjectionSourceBase,
      interleave?: {
        readonly version: number
        readonly beforeSeal?: () => Promise<void>
        /** Starts beside the run still staging, as a worker of an older version did. */
        readonly beside?: true
      }
    ) => {
      const version = interleave?.version ?? ++ordinal
      const datasetVersion = {
        datasetId: devices.id,
        versionId: `delta-v${version}`,
        createdAt: `2026-01-${String(version).padStart(2, "0")}T00:00:00.000Z`,
      }
      const execution = await claim(storage, {
        runId: `delta-run-${version}`,
        projectionId: devices.id,
        protocol: "replacement",
        datasetVersion,
        ...(interleave?.beside
          ? { beside: (run) => provider.claimBesideRunning(createdStorage, run) }
          : {}),
      })
      const bound = await projectionMaterializer(
        materializer,
        storage,
        devices.id,
        execution.projectionRunId
      )
      return bound.projections.replace({
        source,
        datasetVersion,
        execution,
        entries: (async function* () {
          yield* entries(values)
          await interleave?.beforeSeal?.()
        })(),
        ...(base ? { base } : {}),
      })
    }
    const ref = (primaryId: string) => ({ objectTypeId: Device.id, primaryId })
    const object = (id: string) => storage.objects.getByPrimaryId({ projectId, ...ref(id) })
    const remove = (id: string): ProjectionSourceDeletion => ({
      root: { kind: "object", ref: ref(id) },
      deleted: true,
    })
    try {
      await replace([sourceEntry("a", "A"), sourceEntry("b", "B", "a"), sourceEntry("c", "C")])
      const stale = await active()
      const initialA = await object("a")
      const initialB = await object("b")
      const transact = storage.transaction.bind(storage)
      // Fail after finalize has moved the source pointers, written the commit and its outbox.
      // Removing the enclosing transaction rollback must fail these head/value assertions.
      storage.transaction = (run, options) =>
        transact(async (tx) => {
          const materializations = new Proxy(tx.ontology.materializations, {
            get(target, key) {
              if (key !== "finalize") return Reflect.get(target, key)
              return async (input: Parameters<typeof target.finalize>[0]) => {
                await target.finalize(input)
                throw new Error("injected after source activation")
              }
            },
          })
          const ontology = new Proxy(tx.ontology, {
            get(target, key) {
              return key === "materializations" ? materializations : Reflect.get(target, key)
            },
          })
          return run(
            new Proxy(tx, {
              get(target, key) {
                return key === "ontology" ? ontology : Reflect.get(target, key)
              },
            })
          )
        }, options)
      try {
        await expect(replace([remove("a"), sourceEntry("b", "Failed B")], stale)).rejects.toThrow(
          "injected after source activation"
        )
      } finally {
        storage.transaction = transact
      }
      expect(await active()).toEqual(stale)
      expect(await object("a")).toEqual(initialA)
      expect(await object("b")).toEqual(initialB)
      await replace([sourceEntry("b", "B2", "c")], await active())
      await replace([sourceEntry("c", "C2")], await active())
      expect(await object("a")).toEqual(initialA)
      expect(await object("b")).toMatchObject({ properties: { name: "B2" } })
      for (let pass = 0; pass < 20; pass++) {
        const result = await storage.ontology.sources.cleanupTerminal({
          projectId,
          terminalBefore: "2100-01-01T00:00:00.000Z",
          limit: 2,
        })
        if (result.rowsDeleted + result.materializationsDeleted === 0) break
      }
      const scoped = materializer.withScope(runtimeScope())
      const edit = (operations: readonly OntologyEditOperation[]) =>
        scoped.edits.commit({
          mode: "atomic",
          source: { kind: "runtime", requestId: `delta-edit-${++ordinal}` },
          operations,
          expectedObjects: [],
          expectedLinks: [],
          expectedLinkScopes: [],
        })
      await edit([
        { id: "edit-a", kind: "object.upsert", ref: ref("a"), properties: { name: "Edited A" } },
      ])
      await edit([
        { id: "reset-a", kind: "object.patch", ref: ref("a"), set: {}, unset: [], reset: ["name"] },
      ])
      expect(await object("a")).toMatchObject({ properties: { name: "A" } })
      await replace([], await active())
      expect(await object("a")).toMatchObject({ properties: { name: "A" } })
      await expect(replace([remove("a")], stale)).rejects.toMatchObject({
        kind: "source-materialization",
      })
      expect(await object("a")).not.toBeNull()
      await replace([remove("a")], await active())
      expect(await object("a")).toBeNull()
      expect(await object("b")).toMatchObject({ properties: { name: "B2" } })
      await replace([sourceEntry("b", "B3")])
      expect(await object("b")).toMatchObject({ properties: { name: "B3" } })
      expect(await object("c")).toBeNull()
      await replace([], await active())
      expect(await object("b")).toMatchObject({ properties: { name: "B3" } })
      await replace([])
      expect(await object("b")).toBeNull()

      // A different run commits after base validation but before this candidate is sealed.
      // Only checking the base before reading the delta would allow a stale publication here.
      const base = await active()
      const earlier = ++ordinal
      const later = ++ordinal
      await expect(
        replace([sourceEntry("a", "Stale delta")], base, {
          version: later,
          beforeSeal: async () => {
            await replace([sourceEntry("a", "Concurrent value")], base, {
              version: earlier,
              beside: true,
            })
          },
        })
      ).rejects.toMatchObject({ kind: "source-materialization" })
      expect(await object("a")).toMatchObject({ properties: { name: "Concurrent value" } })
      await replace([sourceEntry("a", "Fresh delta")], await active())
      expect(await object("a")).toMatchObject({ properties: { name: "Fresh delta" } })
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  test(`${name} persists replacement, Action, and telemetry commits atomically`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    let materializationOrdinal = 0
    const materializer = createOntologyMaterializer({
      projectId: "materializer-storage-contract",
      ontology,
      projections,
      storage,
      dependencies: {
        batching: { sourceStageRows: 1, statePageRows: 1, planChunkRows: 1 },
        clock: () => new Date("2026-02-01T12:00:00.000Z"),
        materializationId: () => `storage-contract-candidate-${++materializationOrdinal}`,
      },
    })
    try {
      const firstVersion = {
        datasetId: devices.id,
        versionId: "v1",
        createdAt: "2026-01-01T00:00:00.000Z",
      }
      const firstExecution = await claim(storage, {
        runId: "replacement-v1",
        projectionId: deviceProjection.id,
        protocol: "replacement",
        datasetVersion: firstVersion,
      })
      const firstMaterializer = await projectionMaterializer(
        materializer,
        storage,
        deviceProjection.id,
        "replacement-v1"
      )
      const first = await firstMaterializer.projections.replace({
        source: { projectionId: deviceProjection.id },
        datasetVersion: firstVersion,
        execution: firstExecution,
        entries: entries([sourceEntry("one", "One", "two"), sourceEntry("two", "Two")]),
      })
      expect(first.counts).toMatchObject({ objectsCreated: 2, linksCreated: 1 })
      expect(
        await storage.objects.getByPrimaryId({
          projectId: "materializer-storage-contract",
          objectTypeId: Device.id,
          primaryId: "one",
        })
      ).toMatchObject({ properties: { id: "one", name: "One" }, lastCommitId: first.commitId })

      const secondVersion = {
        datasetId: devices.id,
        versionId: "v2",
        createdAt: "2026-01-02T00:00:00.000Z",
      }
      const secondExecution = await claim(storage, {
        runId: "replacement-v2",
        projectionId: deviceProjection.id,
        protocol: "replacement",
        datasetVersion: secondVersion,
      })
      const secondMaterializer = await projectionMaterializer(
        materializer,
        storage,
        deviceProjection.id,
        "replacement-v2"
      )
      const second = await secondMaterializer.projections.replace({
        source: { projectionId: deviceProjection.id },
        datasetVersion: secondVersion,
        execution: secondExecution,
        entries: entries([sourceEntry("one", "One updated")]),
      })
      expect(second.counts).toMatchObject({
        objectsUpdated: 1,
        objectsDeleted: 1,
        linksDeleted: 1,
      })
      expect(
        await storage.objects.getByPrimaryId({
          projectId: "materializer-storage-contract",
          objectTypeId: Device.id,
          primaryId: "two",
        })
      ).toBeNull()

      // A run id is recorded once, so a commit for a run that is already recorded commits nothing.
      const recordedRun = {
        id: "recorded-action-run",
        projectId: "materializer-storage-contract",
        actionId: "renameDevice",
        subject: { kind: "object", objectTypeId: Device.id, primaryId: "one" },
        params: {},
        idempotencyKey: "recorded-action-run",
      } as const
      await recordTestActionRun(storage, { ...recordedRun, phase: "validation" })
      const recordedActionMaterializer = await primitiveMaterializer(materializer, storage, {
        kind: "action",
        id: "renameDevice",
        runId: recordedRun.id,
      })
      await expect(
        recordedActionMaterializer.edits.commit({
          mode: "atomic",
          source: { kind: "action", actionId: "renameDevice", runId: recordedRun.id },
          run: await createTestActionRunRecord(storage.executions, recordedRun),
          operations: [
            {
              id: "recorded-run-rename",
              kind: "object.patch",
              ref: { objectTypeId: Device.id, primaryId: "one" },
              set: { name: "Must not persist" },
              unset: [],
              reset: [],
            },
          ],
          expectedObjects: [],
          expectedLinks: [],
          expectedLinkScopes: [],
        })
      ).rejects.toThrow("recorded-action-run")
      expect(
        await storage.actionRuns.getById({
          projectId: "materializer-storage-contract",
          id: recordedRun.id,
        })
      ).toMatchObject({ phase: "validation" })

      const actionRun = await createTestActionRunRecord(storage.executions, {
        id: "action-run",
        projectId: "materializer-storage-contract",
        actionId: "renameDevice",
        subject: { kind: "object", objectTypeId: Device.id, primaryId: "one" },
        params: {},
        idempotencyKey: "action-run",
      })
      const actionMaterializer = await primitiveMaterializer(materializer, storage, {
        kind: "action",
        id: "renameDevice",
        runId: "action-run",
      })
      const actionCommit = await actionMaterializer.edits.commit({
        mode: "atomic",
        source: { kind: "action", actionId: "renameDevice", runId: "action-run" },
        run: actionRun,
        operations: [
          {
            id: "rename",
            kind: "object.patch",
            ref: { objectTypeId: Device.id, primaryId: "one" },
            set: { name: "Managed name" },
            unset: [],
            reset: [],
          },
        ],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
      // The commit recorded the run it carried, with its edits.
      expect(
        await storage.actionRuns.getById({
          projectId: "materializer-storage-contract",
          id: "action-run",
        })
      ).toMatchObject({ status: "succeeded", phase: "commit", executionId: actionRun.executionId })
      expect(
        await storage.ontology.commits.getByOrigin({
          projectId: "materializer-storage-contract",
          origin: { kind: "action", actionRunId: "action-run" },
        })
      ).toMatchObject({ id: actionCommit.commitId })

      const telemetryVersion = {
        datasetId: readings.id,
        versionId: "readings-v1",
        createdAt: "2026-01-03T00:00:00.000Z",
      }
      await createTestProjectionExecution(storage.executions, {
        projectId: "materializer-storage-contract",
        projectionId: temperatureProjection.id,
        runId: "missing-telemetry-run",
        datasetId: readings.id,
        datasetVersionId: "missing-readings-run",
      })
      const missingTelemetryMaterializer = await primitiveMaterializer(materializer, storage, {
        kind: "projection",
        id: temperatureProjection.id,
        runId: "missing-telemetry-run",
      })
      await expect(
        missingTelemetryMaterializer.telemetry.append({
          source: {
            kind: "projection",
            projection: { projectionId: temperatureProjection.id },
            datasetVersion: {
              datasetId: readings.id,
              versionId: "missing-readings-run",
              createdAt: "2026-01-02T12:00:00.000Z",
            },
            execution: {
              projectionRunId: "missing-telemetry-run",
              executionToken: "missing-execution-token",
            },
            batchOrdinal: 0,
            sourceRowCount: 1,
            sourceRowsSkipped: 0,
            inputExhausted: true,
          },
          points: [
            {
              series: {
                object: { objectTypeId: Device.id, primaryId: "one" },
                propertyId: "temperature",
              },
              value: 20,
              at: "2026-01-02T13:00:00.000Z",
            },
          ],
        })
      ).rejects.toThrow("missing-telemetry-run")

      const telemetryExecution = await claim(storage, {
        runId: "telemetry-v1",
        projectionId: temperatureProjection.id,
        protocol: "telemetry",
        datasetVersion: telemetryVersion,
        fixedBatchSize: 1,
      })
      const telemetryMaterializer = await projectionMaterializer(
        materializer,
        storage,
        temperatureProjection.id,
        "telemetry-v1"
      )
      const telemetry = await telemetryMaterializer.telemetry.append({
        source: {
          kind: "projection",
          projection: { projectionId: temperatureProjection.id },
          datasetVersion: telemetryVersion,
          execution: telemetryExecution,
          batchOrdinal: 0,
          sourceRowCount: 1,
          sourceRowsSkipped: 0,
          inputExhausted: true,
        },
        points: [
          {
            series: {
              object: { objectTypeId: Device.id, primaryId: "one" },
              propertyId: "temperature",
            },
            value: 21.5,
            at: "2026-01-03T01:00:00.000Z",
          },
        ],
      })
      expect(telemetry).toMatchObject({ pointsCreated: 1, latestObjectsChanged: 1 })
      expect(
        await storage.timeseries.getLatest({
          projectId: "materializer-storage-contract",
          objectTypeId: Device.id,
          objectId: "one",
          propertyId: "temperature",
        })
      ).toMatchObject({ value: 21.5, lastCommitId: telemetry.commitId })
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  test(`${name} persists per-property Action edit times`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    let materializationOrdinal = 0
    let now = new Date("2026-02-01T00:00:10.000Z")
    const materializer = createOntologyMaterializer({
      projectId: "materializer-storage-contract",
      ontology,
      projections,
      storage,
      dependencies: {
        batching: { sourceStageRows: 1, statePageRows: 1, planChunkRows: 1 },
        clock: () => now,
        materializationId: () => `conflict-contract-candidate-${++materializationOrdinal}`,
      },
    })
    const runtimeMaterializer = materializer.withScope(runtimeScope())
    const ref = { objectTypeId: ConflictDevice.id, primaryId: "one" }
    const replace = async (
      versionId: string,
      sourceUpdatedAt: string,
      name: string,
      state: string
    ) => {
      const datasetVersion = {
        datasetId: conflictDevices.id,
        versionId,
        createdAt: sourceUpdatedAt,
      }
      const execution = await claim(storage, {
        runId: `conflict-${versionId}`,
        projectionId: conflictDeviceProjection.id,
        protocol: "replacement",
        datasetVersion,
      })
      const projectionMaterializerForRun = await projectionMaterializer(
        materializer,
        storage,
        conflictDeviceProjection.id,
        `conflict-${versionId}`
      )
      await projectionMaterializerForRun.projections.replace({
        source: { projectionId: conflictDeviceProjection.id },
        datasetVersion,
        execution,
        entries: entries([
          {
            root: { kind: "object", ref },
            assertions: [{ kind: "object", ref, properties: { name, state }, sourceUpdatedAt }],
          },
        ]),
      })
    }
    const edit = (requestId: string, propertyId: "name" | "state", value: string) =>
      runtimeMaterializer.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId },
        operations: [
          {
            id: requestId,
            kind: "object.patch",
            ref,
            set: { [propertyId]: value },
            unset: [],
            reset: [],
          },
        ],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })

    try {
      await replace("v1", "2026-02-01T00:00:10.000Z", "Source A", "source-open")

      now = new Date("2026-02-01T00:00:11.000Z")
      const nameEdit = await edit("conflict-name", "name", "Action B")
      now = new Date("2026-02-01T00:00:13.000Z")
      const stateEdit = await edit("conflict-state", "state", "action-closed")

      // Lineage finds the commit behind an edited property by its edit time, so each time is its
      // commit's `committedAt`, exactly. Removal proof: in `applyObjectEditTimes`
      // (`materializer/edits/apply.ts`), record `new Date().toISOString()` instead of
      // `input.committedAt`; the edit times no longer match the commits.
      const [state] = (
        await storage.ontology.materializations.readState({
          projectId: "materializer-storage-contract",
          objects: [ref],
          links: [],
          linkScopes: [],
        })
      ).objects
      const editedAt = state?.override?.editedAt ?? {}
      expect(editedAt).toEqual({ name: nameEdit.committedAt, state: stateEdit.committedAt })
      const atNameEdit = await storage.ontology.commits.list({
        projectId: "materializer-storage-contract",
        committedAt: editedAt.name!,
      })
      expect(atNameEdit.commits.map((commit) => commit.id)).toEqual([nameEdit.commitId])

      await replace("v2", "2026-02-01T00:00:12.000Z", "Source C", "source-changed")
      expect(
        await storage.objects.getByPrimaryId({
          projectId: "materializer-storage-contract",
          objectTypeId: ConflictDevice.id,
          primaryId: "one",
        })
      ).toMatchObject({ properties: { id: "one", name: "Source C", state: "action-closed" } })
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  test(`${name} persists cardinality-one edit authority by scope`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    let materializationOrdinal = 0
    const materializer = createOntologyMaterializer({
      projectId: "materializer-storage-contract",
      ontology,
      projections,
      storage,
      dependencies: {
        batching: { sourceStageRows: 1, statePageRows: 1, planChunkRows: 1 },
        clock: () => new Date("2026-02-01T12:00:00.000Z"),
        materializationId: () => `scope-contract-candidate-${++materializationOrdinal}`,
      },
    })
    const runtimeMaterializer = materializer.withScope(runtimeScope())
    const linkRef = (targetId: string) => ({
      source: { objectTypeId: Device.id, primaryId: "document" },
      linkId: "parent",
      target: { objectTypeId: Device.id, primaryId: targetId },
    })
    const replace = async (versionId: string, parentId: string) => {
      const datasetVersion = {
        datasetId: devices.id,
        versionId,
        createdAt: `2026-01-0${versionId.slice(1)}T00:00:00.000Z`,
      }
      const execution = await claim(storage, {
        runId: `scope-${versionId}`,
        projectionId: deviceProjection.id,
        protocol: "replacement",
        datasetVersion,
      })
      const projectionMaterializerForRun = await projectionMaterializer(
        materializer,
        storage,
        deviceProjection.id,
        `scope-${versionId}`
      )
      await projectionMaterializerForRun.projections.replace({
        source: { projectionId: deviceProjection.id },
        datasetVersion,
        execution,
        entries: entries([
          sourceEntry("document", "Document", parentId),
          sourceEntry("rockland", "Rockland"),
          sourceEntry("haverstraw", "Haverstraw"),
        ]),
      })
    }
    const edit = (requestId: string, operation: OntologyEditOperation) =>
      runtimeMaterializer.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId },
        operations: [operation],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
    const targets = async () =>
      (
        await storage.objects.listLinks({
          projectId: "materializer-storage-contract",
          objectTypeId: Device.id,
          objectId: "document",
        })
      ).map((row) => row.targetId)

    try {
      await replace("v1", "rockland")
      await edit("scope-set", {
        id: "set",
        kind: "link.upsert",
        ref: linkRef("rockland"),
      })

      await replace("v2", "haverstraw")
      expect(await targets()).toEqual(["rockland"])

      await edit("scope-reset", {
        id: "reset",
        kind: "link.reset",
        ref: linkRef("rockland"),
      })
      expect(await targets()).toEqual(["haverstraw"])

      await edit("scope-clear", {
        id: "clear",
        kind: "link.delete",
        ref: linkRef("haverstraw"),
      })
      await replace("v3", "rockland")
      expect(await targets()).toEqual([])

      await edit("scope-clear-reset", {
        id: "reset",
        kind: "link.reset",
        ref: linkRef("haverstraw"),
      })
      expect(await targets()).toEqual(["rockland"])
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  test(`${name} reads committed object, link and slot state without a session`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    let now = new Date("2026-03-01T00:00:00.000Z")
    const materializer = contractMaterializer(storage, { clock: () => now })
    const runtime = materializer.withScope(runtimeScope())
    const parent = (targetId: string) => ({
      source: deviceRef("one"),
      linkId: "parent",
      target: deviceRef(targetId),
    })
    const peer = (targetId: string) => ({
      source: deviceRef("one"),
      linkId: "peers",
      target: deviceRef(targetId),
    })

    const publish = (version: number, parentId: string) =>
      publishDevices(materializer, storage, version, [
        sourceEntry("one", "One", parentId),
        sourceEntry("two", "Two"),
        sourceEntry("three", "Three"),
      ])

    try {
      await publish(1, "three")

      now = new Date("2026-03-01T00:00:01.000Z")
      const rename = await renameDevice(runtime, "one", "Edited")

      now = new Date("2026-03-01T00:00:02.000Z")
      const relink = await runtime.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: "relink" },
        operations: [
          { id: "parent", kind: "link.upsert", ref: parent("three") },
          { id: "peer", kind: "link.upsert", ref: peer("two") },
        ],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })

      // The source moves the parent; the slot override keeps it.
      await publish(2, "two")

      now = new Date("2026-03-01T00:00:03.000Z")
      const temperature = { object: deviceRef("one"), propertyId: "temperature" }
      const reading = await runtime.telemetry.append({
        source: { kind: "runtime", requestId: "reading" },
        points: [{ series: temperature, value: 21.5, at: "2026-03-01T00:00:00.500Z" }],
      })

      // Outside any transaction: no session, only committed state.
      const state = await storage.ontology.materializations.readState({
        projectId: CONTRACT_PROJECT,
        objects: [deviceRef("one"), deviceRef("one")],
        links: [peer("two"), parent("three"), parent("two")],
        linkScopes: [{ source: deviceRef("one"), linkId: "parent" }],
      })

      expect(state.objects).toMatchObject([
        {
          ref: deviceRef("one"),
          source: {
            source: { projectionId: devices.id },
            assertion: { kind: "object", properties: { name: "One" } },
          },
          override: {
            value: { kind: "patch", set: { name: "Edited" }, unset: [] },
            editedAt: { name: rename.committedAt },
            lastCommitId: rename.commitId,
          },
          effective: { properties: { id: "one", name: "Edited", temperature: 21.5 } },
          latestTelemetry: [
            {
              series: temperature,
              value: 21.5,
              at: "2026-03-01T00:00:00.500Z",
              lastCommitId: reading.commitId,
            },
          ],
        },
      ])

      const slotOverride = {
        value: { kind: "set", target: deviceRef("three") },
        lastCommitId: relink.commitId,
      }
      const link = (ref: OntologyLinkRef) =>
        state.links.find((candidate) => linkRefKey(candidate.ref) === linkRefKey(ref))
      expect(state.links).toHaveLength(3)
      expect(link(parent("two"))).toMatchObject({
        source: { assertion: { kind: "link", ref: parent("two") } },
        override: null,
        slotOverride,
        effective: null,
      })
      expect(link(parent("three"))).toMatchObject({
        source: null,
        override: null,
        slotOverride,
        effective: { ref: parent("three") },
      })
      expect(link(peer("two"))).toMatchObject({
        source: null,
        override: { value: { kind: "upsert" }, lastCommitId: relink.commitId },
        slotOverride: null,
        effective: { ref: peer("two"), lastCommitId: relink.commitId },
      })

      expect(state.linkScopes).toMatchObject([
        {
          source: deviceRef("one"),
          linkId: "parent",
          effectiveCount: 1,
          sourceAssertion: { assertion: { kind: "link", ref: parent("two") } },
          override: slotOverride,
          effective: { ref: parent("three") },
        },
      ])

      const oversized = await storage.ontology.materializations
        .readState({
          projectId: CONTRACT_PROJECT,
          objects: Array.from({ length: 1_001 }, (_, index) => deviceRef(`device-${index}`)),
          links: [],
          linkScopes: [],
        })
        .catch((error: unknown) => error)
      expect(oversized).toBeInstanceOf(MaterializationValidationError)
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // A store whose transactions run one after another cannot read beside one in flight.
  if (waitForLockWait) {
    test(`${name} reads state without what a commit in flight applied`, async () => {
      const createdStorage = await provider.createStorage()
      const storage = requireContractStorage(createdStorage)
      const materializer = contractMaterializer(storage)
      const read = () =>
        storage.ontology.materializations.readState({
          projectId: CONTRACT_PROJECT,
          objects: [deviceRef("one")],
          links: [],
          linkScopes: [],
        })

      try {
        await publishDevices(materializer, storage, 1, [sourceEntry("one", "One")])

        const paused = pauseBefore(storage, "finalize")
        const rename = renameDevice(
          contractMaterializer(paused.storage).withScope(runtimeScope()),
          "one",
          "In flight"
        )
        // Its override and effective row are applied, its transaction still open.
        await paused.reached

        expect((await read()).objects).toMatchObject([
          { override: null, effective: { properties: { name: "One" } } },
        ])

        paused.release()
        const committed = await rename
        expect((await read()).objects).toMatchObject([
          {
            override: { lastCommitId: committed.commitId },
            effective: { properties: { name: "In flight" } },
          },
        ])
      } finally {
        await provider.cleanup?.(createdStorage)
      }
    })
  }

  test(`${name} rejects stale object and link expectations as expectation conflicts`, async () => {
    // Action runs report exactly this conflict kind as `action.read_conflict`. Throw a stale
    // expectation as another kind from any provider and this fails for that provider.
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const runtimeMaterializer = createOntologyMaterializer({
      projectId: "materializer-storage-contract",
      ontology,
      projections,
      storage,
      dependencies: { clock: () => new Date("2026-02-01T12:00:00.000Z") },
    }).withScope(runtimeScope())
    const device = { objectTypeId: Device.id, primaryId: "device" }
    const peerLink = {
      source: device,
      linkId: "peers",
      target: { objectTypeId: Device.id, primaryId: "peer" },
    }
    const commitExpecting = (
      requestId: string,
      expected: {
        readonly expectedObjects: readonly ExpectedObjectRevision[]
        readonly expectedLinks: readonly ExpectedLinkRevision[]
      }
    ) =>
      runtimeMaterializer.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId },
        operations: [
          {
            id: "rename",
            kind: "object.patch",
            ref: device,
            set: { name: requestId },
            unset: [],
            reset: [],
          },
        ],
        ...expected,
        expectedLinkScopes: [],
      })

    try {
      await runtimeMaterializer.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: "expectation-setup" },
        operations: [
          { id: "device", kind: "object.create", ref: device, properties: { name: "device" } },
          {
            id: "peer",
            kind: "object.create",
            ref: peerLink.target,
            properties: { name: "peer" },
          },
          { id: "link", kind: "link.upsert", ref: peerLink },
        ],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })

      await expect(
        commitExpecting("stale-object", {
          expectedObjects: [{ ref: device, exists: false }],
          expectedLinks: [],
        })
      ).rejects.toMatchObject({ kind: "expectation" })
      // Same version, different commit: the object was deleted and recreated since it was read.
      const current = await storage.objects.getByPrimaryId({
        projectId: "materializer-storage-contract",
        ...device,
      })
      if (!current) throw new Error("Expected the setup commit to create the device.")
      await expect(
        commitExpecting("recreated-object", {
          expectedObjects: [
            { ref: device, exists: true, version: current.version, lastCommitId: "stale-commit" },
          ],
          expectedLinks: [],
        })
      ).rejects.toMatchObject({ kind: "expectation" })
      await expect(
        commitExpecting("stale-link", {
          expectedObjects: [],
          expectedLinks: [{ ref: peerLink, exists: false }],
        })
      ).rejects.toMatchObject({ kind: "expectation" })
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  test(`${name} fences projected cardinality-many link scopes by fingerprint`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    let materializationOrdinal = 0
    const materializer = createOntologyMaterializer({
      projectId: "materializer-storage-contract",
      ontology,
      projections,
      storage,
      dependencies: {
        batching: { sourceStageRows: 1, statePageRows: 1, planChunkRows: 1 },
        clock: () => new Date("2026-02-01T12:00:00.000Z"),
        materializationId: () => `many-scope-contract-candidate-${++materializationOrdinal}`,
      },
    })
    const runtimeMaterializer = materializer.withScope(runtimeScope())
    const source = { objectTypeId: Device.id, primaryId: "source" }
    const peer = (primaryId: string) => ({ objectTypeId: Device.id, primaryId })
    const linkRef = (targetId: string) => ({
      source,
      linkId: "peers",
      target: peer(targetId),
    })

    try {
      await runtimeMaterializer.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: "many-scope-endpoints" },
        operations: ["source", "peer-a", "peer-b", "peer-c"].map((primaryId) => ({
          id: `create-${primaryId}`,
          kind: "object.create" as const,
          ref: peer(primaryId),
          properties: { name: primaryId },
        })),
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })

      const datasetVersion = {
        datasetId: devicePeers.id,
        versionId: "many-links-v1",
        createdAt: "2026-02-01T00:00:00.000Z",
      }
      const execution = await claim(storage, {
        runId: "many-links-v1",
        projectionId: devicePeersProjection.id,
        protocol: "replacement",
        datasetVersion,
      })
      const projectedLinks = [linkRef("peer-a"), linkRef("peer-b")]
      await (
        await projectionMaterializer(
          materializer,
          storage,
          devicePeersProjection.id,
          "many-links-v1"
        )
      ).projections.replace({
        source: { projectionId: devicePeersProjection.id },
        datasetVersion,
        execution,
        entries: entries(
          projectedLinks.map((ref) => ({
            root: { kind: "link", ref },
            assertions: [{ kind: "link", ref }],
          }))
        ),
      })

      const observedLinks = await storage.objects.listLinks({
        projectId: "materializer-storage-contract",
        objectTypeId: Device.id,
        objectId: source.primaryId,
        linkId: "peers",
      })
      const fingerprint = createLinkScopeFingerprint(
        observedLinks.map((row) => {
          if (row.lastCommitId === undefined) {
            throw new Error("Projected contract link is missing materializer provenance.")
          }
          return {
            ref: linkRef(row.targetId),
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
            lastCommitId: row.lastCommitId,
          }
        })
      )
      const commitObservation = async (runId: string, name: string) => {
        const run = await createTestActionRunRecord(storage.executions, {
          id: runId,
          projectId: "materializer-storage-contract",
          actionId: "observePeers",
          subject: { kind: "object", objectTypeId: Device.id, primaryId: source.primaryId },
          params: {},
          idempotencyKey: runId,
        })
        const actionMaterializer = await primitiveMaterializer(materializer, storage, {
          kind: "action",
          id: "observePeers",
          runId,
        })
        return actionMaterializer.edits.commit({
          mode: "atomic",
          source: { kind: "action", actionId: "observePeers", runId },
          run,
          operations: [
            {
              id: `record-${runId}`,
              kind: "object.patch",
              ref: source,
              set: { name },
              unset: [],
              reset: [],
            },
          ],
          expectedObjects: [],
          expectedLinks: [],
          expectedLinkScopes: [{ source, linkId: "peers", fingerprint }],
        })
      }

      // Regression guard for G-021: make begin() hydrate the expected scope through the
      // cardinality-one slot reader again and this otherwise unrelated Action commit fails before
      // its already-stable fingerprint can be compared.
      await expect(commitObservation("many-scope-action", "observed peers")).resolves.toMatchObject(
        { kind: "edit", created: true }
      )

      await runtimeMaterializer.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: "many-scope-change" },
        operations: [{ id: "add-peer", kind: "link.upsert", ref: linkRef("peer-c") }],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })

      const stale = commitObservation("stale-many-scope-action", "must not commit")
      await expect(stale).rejects.toThrow("Expected link scope changed")
      await expect(stale).rejects.toMatchObject({ kind: "expectation" })
      expect(
        await storage.objects.getByPrimaryId({
          projectId: "materializer-storage-contract",
          objectTypeId: Device.id,
          primaryId: source.primaryId,
        })
      ).toMatchObject({ properties: { name: "observed peers" } })
      // The conflict fails the commit after it inserted the run's record, which rolls back with it.
      expect(
        await storage.actionRuns.getById({
          projectId: "materializer-storage-contract",
          id: "stale-many-scope-action",
        })
      ).toBeNull()
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: make every provider's `refresh` answer fresh; the edited object's planned
  // upsert then fails its revision check and the publication rejects. Drop the round inside the
  // commit transaction from `refreshProjectionPlan`: a is then planned again outside it.
  test(`${name} plans again only the identity an edit changed while it planned`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const runtime = contractMaterializer(storage).withScope(runtimeScope())
    let armed = false
    let edited = false
    const staged: string[] = []
    const observed = observePlanning(storage, async (planned, _commit, inTransaction) => {
      if (!armed) return
      staged.push(...planned.map((value) => `${plannedId(value)}${inTransaction ? "@commit" : ""}`))
      if (edited || !planned.some((value) => plannedId(value) === "a")) return
      edited = true
      await runtime.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: "edit-while-planned" },
        operations: [
          {
            id: "rename",
            kind: "object.patch",
            ref: deviceRef("a"),
            set: { name: "edited" },
            unset: [],
            reset: [],
          },
        ],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
    })
    const materializer = contractMaterializer(observed)
    try {
      await publishDevices(materializer, storage, 1, [sourceEntry("a", "A"), sourceEntry("b", "B")])
      armed = true
      await publishDevices(materializer, storage, 2, [
        sourceEntry("a", "A2"),
        sourceEntry("b", "B2"),
      ])
      // The commit plans the one identity the edit made stale itself.
      expect(staged.filter((id) => id.startsWith("a"))).toEqual(["a", "a@commit"])
      expect(staged.filter((id) => id.startsWith("b"))).toEqual(["b"])
      expect(await device(storage, "a")).toMatchObject({ properties: { name: "edited" } })
      expect(await device(storage, "b")).toMatchObject({ properties: { name: "B2" } })
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: drop the link expansion from every provider's `refresh`; the link the edit
  // added keeps pointing at the object the publication deleted.
  test(`${name} plans the links an edit adds to an object the projection deletes`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const runtime = contractMaterializer(storage).withScope(runtimeScope())
    let armed = false
    const observed = observePlanning(storage, async (planned) => {
      if (!armed || !planned.some(({ identity }) => identity.kind === "link")) return
      armed = false
      await runtime.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: "link-while-planned" },
        operations: [
          {
            id: "peer",
            kind: "link.upsert",
            ref: { source: deviceRef("c"), linkId: "peers", target: deviceRef("a") },
          },
        ],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
    })
    const materializer = contractMaterializer(observed)
    try {
      await publishDevices(materializer, storage, 1, [
        sourceEntry("a", "A"),
        sourceEntry("b", "B", "a"),
        sourceEntry("c", "C"),
      ])
      armed = true
      await publishDevices(materializer, storage, 2, [sourceEntry("b", "B"), sourceEntry("c", "C")])
      expect(await device(storage, "a")).toBeNull()
      for (const id of ["b", "c"]) {
        expect(
          await storage.objects.listLinks({
            projectId: CONTRACT_PROJECT,
            objectTypeId: Device.id,
            objectId: id,
          })
        ).toEqual([])
      }
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: drop `createdObjects` from this provider's `open`; "draft" then stays, since
  // nothing plans it. Plan every created object whatever the live roots: the first delta then
  // withdraws "kept", which a root it never read still asserts.
  test(`${name} plans the objects edits created that no live root of the source asserts`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const writtenAt = "2026-03-01T12:00:00.000Z"
    const readBefore = "2026-03-01T11:00:00.000Z"
    const readAfter = "2026-03-01T13:00:00.000Z"
    const materializer = contractMaterializer(storage, { clock: () => new Date(writtenAt) })
    const source = { projectionId: customerProjection.id }
    let version = 0

    const publish = async (
      values: readonly (ProjectionSourceEntry | ProjectionSourceDeletion)[],
      options: { readonly sourceReadAt: string; readonly delta?: boolean }
    ) => {
      version += 1
      const datasetVersion = {
        datasetId: customers.id,
        versionId: `customers-v${version}`,
        createdAt: `2026-03-${String(version + 1).padStart(2, "0")}T00:00:00.000Z`,
      }
      const base = options.delta ? await materializer.projections.getActive(source) : null
      const execution = await claim(storage, {
        runId: `customers-run-${version}`,
        projectionId: customerProjection.id,
        protocol: "replacement",
        datasetVersion,
      })
      const bound = await projectionMaterializer(
        materializer,
        storage,
        customerProjection.id,
        execution.projectionRunId
      )
      return bound.projections.replace({
        source,
        datasetVersion,
        execution,
        entries: entries(values),
        sourceReadAt: options.sourceReadAt,
        ...(base?.lastCommitId
          ? { base: { materializationId: base.materializationId, lastCommitId: base.lastCommitId } }
          : {}),
      })
    }
    const customer = (primaryId: string) =>
      storage.objects.getByPrimaryId({
        projectId: CONTRACT_PROJECT,
        objectTypeId: Customer.id,
        primaryId,
      })
    const names = async (...ids: readonly string[]) =>
      Promise.all(ids.map(async (id) => (await customer(id))?.properties.name ?? null))

    try {
      await materializer.withScope(runtimeScope()).edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: "create-customers" },
        operations: ["kept", "gone", "draft"].map((id) => ({
          id,
          kind: "object.create" as const,
          ref: { objectTypeId: Customer.id, primaryId: id },
          properties: { name: `${id} by an Action` },
        })),
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })

      // Read before the Action wrote them: nothing goes, and kept and gone get live roots.
      await publish([customerEntry("kept"), customerEntry("gone")], { sourceReadAt: readBefore })
      expect(await names("kept", "gone", "draft")).toEqual([
        "kept by an Action",
        "gone by an Action",
        "draft by an Action",
      ])

      // A delta read after them: draft, which no live root asserts, goes. The roots of kept and
      // gone, which the delta did not read, still assert them.
      await publish([], { sourceReadAt: readAfter, delta: true })
      expect(await names("kept", "gone", "draft")).toEqual([
        "kept by an Action",
        "gone by an Action",
        null,
      ])

      // A delta that deletes gone's root decides gone.
      await publish(
        [
          {
            root: { kind: "object", ref: { objectTypeId: Customer.id, primaryId: "gone" } },
            deleted: true,
          },
        ],
        { sourceReadAt: readAfter, delta: true }
      )
      expect(await names("kept", "gone")).toEqual(["kept by an Action", null])

      // The withdrawn create was kept as a patch: back in the dataset, gone has its Action's name.
      await publish([customerEntry("kept"), customerEntry("gone")], { sourceReadAt: readAfter })
      expect(await names("kept", "gone", "draft")).toEqual([
        "kept by an Action",
        "gone by an Action",
        null,
      ])
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: stage every entry of a whole-version read, and the unchanged one stages three
  // roots; skip the unseen roots, and c stays. Drop the check for repeated live roots, and a repeat
  // whose first copy is unchanged publishes. Keep the hash on a staged row, and SQLite and
  // Postgres refuse the resumed stage as a repeat. Let a retry never adopt a whole-version
  // candidate (`sameSourceBase`), and the source published is another.
  test(`${name} stages from a whole-version read only the roots it changes or no longer holds`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const projectId = CONTRACT_PROJECT
    const source = { projectionId: devices.id }
    const materializer = contractMaterializer(storage)
    const replace = async (
      version: number,
      values: readonly ProjectionSourceEntry[],
      options: { readonly execution?: ProjectionExecution } = {}
    ) => {
      const execution = options.execution ?? (await claimDevices(storage, version))
      const bound = await projectionMaterializer(
        materializer,
        storage,
        devices.id,
        execution.projectionRunId
      )
      return bound.projections.replace({
        source,
        datasetVersion: deviceVersion(version),
        execution,
        entries: entries(values),
      })
    }
    const active = () => storage.ontology.sources.getActive({ projectId, source })

    // Fails the first stage of a deletion once armed, after the roots before it are staged.
    const sources = storage.ontology.sources
    const stageRows = sources.stageRows.bind(sources)
    let interrupt = false
    let interrupted: string | undefined
    sources.stageRows = async (input) => {
      if (interrupt && (input.deletions?.length ?? 0) > 0) {
        interrupt = false
        interrupted = input.materializationId
        throw new Error("interrupted while deleting")
      }
      return stageRows(input)
    }
    const names = (...ids: readonly string[]) =>
      Promise.all(
        ids.map(
          async (id) =>
            (await storage.objects.getByPrimaryId({ projectId, ...deviceRef(id) }))?.properties
              .name ?? null
        )
      )
    const parentOf = async (id: string) =>
      (
        await storage.objects.listLinks({
          projectId,
          objectTypeId: Device.id,
          objectId: id,
          linkId: "parent",
        })
      ).map((link) => link.targetId)

    try {
      await replace(1, [sourceEntry("a", "A"), sourceEntry("b", "B", "a"), sourceEntry("c", "C")])
      expect(await active()).toMatchObject({ rootCount: 3, wholeVersion: false })

      // b changes its name, c is gone and d is new; a's root stays as it was.
      const second = [sourceEntry("a", "A"), sourceEntry("b", "B2", "a"), sourceEntry("d", "D")]
      const execution = await claimDevices(storage, 2)
      interrupt = true
      const failure = await replace(2, second, { execution }).catch((error: unknown) => error)
      expect(failure).toMatchObject({ message: "interrupted while deleting" })
      expect(await names("b", "c")).toEqual(["B", "C"])

      // The next delivery of the same run resumes the candidate the first one staged, at c.
      await replace(2, second, { execution })
      expect(await active()).toMatchObject({
        materializationId: interrupted,
        rootCount: 3,
        wholeVersion: true,
      })
      expect(await names("a", "b", "c", "d")).toEqual(["A", "B2", null, "D"])
      expect(await parentOf("b")).toEqual(["a"])

      // a's root lives on in the first version; c's are retired and deleted. In key order, paged,
      // and only the source's, of the type named.
      const liveRoots = async (
        after?: string,
        projectionId: string = devices.id,
        objectTypeId: string = Device.id
      ) =>
        storage.ontology.sources.listLiveRoots({
          projectId,
          source: { projectionId },
          roots: { kind: "object", objectTypeId },
          limit: 2,
          ...(after === undefined ? {} : { after }),
        })
      const key = (id: string) => projectionEntityKey({ kind: "object", ref: deviceRef(id) })
      const first = await liveRoots()
      expect(first.map((root) => root.rootKey)).toEqual([key("a"), key("b")])
      expect((await liveRoots(key("b"))).map((root) => root.rootKey)).toEqual([key("d")])
      expect(first.every((root) => typeof root.assertionsHash === "string")).toBe(true)
      expect(await liveRoots(undefined, customerProjection.id, Customer.id)).toEqual([])
      expect(await liveRoots(undefined, devices.id, Customer.id)).toEqual([])

      // An unchanged version stages nothing and keeps every object.
      await replace(3, second)
      expect(await active()).toMatchObject({ rootCount: 0, wholeVersion: true })
      expect(await names("a", "b", "d")).toEqual(["A", "B2", "D"])
      expect(await parentOf("b")).toEqual(["a"])

      // A version may hold a root once, changed, unchanged or new.
      const repeats = [
        [sourceEntry("a", "A"), sourceEntry("a", "A")],
        [sourceEntry("a", "A"), sourceEntry("a", "A2")],
        [sourceEntry("e", "E"), sourceEntry("e", "E")],
      ]
      for (const [index, values] of repeats.entries()) {
        const error = await replace(4 + index, [...second.slice(1), ...values]).catch(
          (failure: unknown) => failure
        )
        expect(error).toMatchObject({ message: expect.stringContaining("repeats root") })
      }
      expect(await names("a", "e")).toEqual(["A", null])
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: compare a link's edge override by an unqualified `identity_key` in the SQLite
  // revision; it then reads another link's override, and the untouched link is planned again.
  // Drop the touches of slot overrides from every provider: b is then not planned again.
  test(`${name} plans again only the link whose override an edit changed while it planned`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const runtime = contractMaterializer(storage).withScope(runtimeScope())
    let armed = false
    let edited = false
    const staged: string[] = []
    const observed = observePlanning(storage, async (planned, _commit, inTransaction) => {
      if (!armed) return
      const links = planned.flatMap(({ identity }) =>
        identity.kind === "link" ? [identity.ref.source.primaryId] : []
      )
      staged.push(...links.map((id) => `${id}${inTransaction ? "@commit" : ""}`))
      if (edited || !links.includes("c")) return
      edited = true
      // Once both links are planned, keeps the one of b the publication retracts; its effective
      // row stays as it was.
      await runtime.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: "override-while-planned" },
        operations: [
          {
            id: "keep",
            kind: "link.upsert",
            ref: { source: deviceRef("b"), linkId: "parent", target: deviceRef("a") },
          },
        ],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
    })
    const materializer = contractMaterializer(observed)
    const parent = (id: string) =>
      storage.objects.listLinks({
        projectId: CONTRACT_PROJECT,
        objectTypeId: Device.id,
        objectId: id,
      })
    try {
      await publishDevices(materializer, storage, 1, [
        sourceEntry("a", "A"),
        sourceEntry("b", "B", "a"),
        sourceEntry("c", "C", "a"),
      ])
      armed = true
      await publishDevices(materializer, storage, 2, [
        sourceEntry("a", "A"),
        sourceEntry("b", "B"),
        sourceEntry("c", "C"),
      ])
      expect(staged.filter((id) => id.startsWith("b"))).toEqual(["b", "b@commit"])
      expect(staged.filter((id) => id.startsWith("c"))).toEqual(["c"])
      expect(await parent("b")).toHaveLength(1)
      expect(await parent("c")).toEqual([])
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: drop the touches source activation records from every provider; the
  // publication then creates the link from the assertion the other source retracted.
  test(`${name} plans again a link whose live assertion another source retracts`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const peer = { source: deviceRef("b"), linkId: "peers", target: deviceRef("a") }
    let armed = false
    const observed = observePlanning(storage, async (planned, _commit, inTransaction) => {
      if (!armed || inTransaction || !planned.some(({ identity }) => identity.kind === "link")) {
        return
      }
      armed = false
      // a is still missing: retracting the assertion changes no effective link.
      await publishPeers(contractMaterializer(storage), storage, 2, [])
    })
    const materializer = contractMaterializer(observed)
    try {
      await publishDevices(materializer, storage, 1, [sourceEntry("b", "B")])
      await publishPeers(materializer, storage, 1, [peer])
      armed = true
      // Creating a brings in the link the peers source asserts towards it.
      await publishDevices(materializer, storage, 2, [sourceEntry("a", "A"), sourceEntry("b", "B")])
      expect(armed).toBe(false)
      expect(
        await storage.objects.listLinks({
          projectId: CONTRACT_PROJECT,
          objectTypeId: Device.id,
          objectId: "b",
          linkId: "peers",
        })
      ).toEqual([])
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: drop the lookup of links by `target_key` from the PostgreSQL and SQLite refresh,
  // or the target from the in-memory `touchesIdentity`; the link then stays planned as dangling.
  test(`${name} plans again a link whose missing target an edit creates meanwhile`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const runtime = contractMaterializer(storage).withScope(runtimeScope())
    let armed = false
    const observed = observePlanning(storage, async (planned, _commit, inTransaction) => {
      if (!armed || inTransaction || !planned.some(({ identity }) => identity.kind === "link")) {
        return
      }
      armed = false
      await runtime.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: "target-while-planned" },
        operations: [
          { id: "create", kind: "object.create", ref: deviceRef("x"), properties: { name: "X" } },
        ],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
    })
    const materializer = contractMaterializer(observed)
    try {
      await publishDevices(materializer, storage, 1, [sourceEntry("b", "B")])
      armed = true
      await publishDevices(materializer, storage, 2, [sourceEntry("b", "B", "x")])
      expect(armed).toBe(false)
      expect(
        await storage.objects.listLinks({
          projectId: CONTRACT_PROJECT,
          objectTypeId: Device.id,
          objectId: "b",
          linkId: "parent",
        })
      ).toMatchObject([{ targetId: "x" }])
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: drop the lookup of the links a touched object starts from the PostgreSQL and
  // SQLite refresh, or the source from the in-memory `touchesIdentity`; the publication then
  // plans the link from an object that no longer exists.
  test(`${name} plans again a link whose source an edit deletes meanwhile`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const runtime = contractMaterializer(storage).withScope(runtimeScope())
    const edit = (requestId: string, operation: OntologyEditOperation) =>
      runtime.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId },
        operations: [operation],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
    let armed = false
    const observed = observePlanning(storage, async (planned, _commit, inTransaction) => {
      if (!armed || inTransaction || !planned.some(({ identity }) => identity.kind === "link")) {
        return
      }
      armed = false
      await edit("source-while-planned", {
        id: "delete",
        kind: "object.delete",
        ref: deviceRef("c"),
      })
    })
    const materializer = contractMaterializer(observed)
    try {
      await edit("create-source", {
        id: "create",
        kind: "object.create",
        ref: deviceRef("c"),
        properties: { name: "C" },
      })
      await publishDevices(materializer, storage, 1, [sourceEntry("b", "B")])
      await publishPeers(materializer, storage, 1, [
        { source: deviceRef("c"), linkId: "peers", target: deviceRef("a") },
      ])
      armed = true
      // Creating a brings in the link from c the peers source asserts towards it.
      await publishDevices(materializer, storage, 2, [sourceEntry("a", "A"), sourceEntry("b", "B")])
      expect(armed).toBe(false)
      expect(await device(storage, "c")).toBeNull()
      expect(
        await storage.objects.listLinks({
          projectId: CONTRACT_PROJECT,
          objectTypeId: Device.id,
          objectId: "c",
          linkId: "peers",
        })
      ).toEqual([])
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: make SQLite's plan-bound session compare its watermark with the last commit of
  // any project; the commit then rejects the plan its refresh just found fresh.
  test(`${name} commits a plan another project committed beside`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const other = createOntologyMaterializer({
      projectId: "other-project",
      ontology,
      projections,
      storage,
    }).withScope(
      createTestingScope({
        projectId: "other-project",
        executionId: "other-project-runtime-execution",
        requestId: "other-project-runtime-request",
        correlationId: "other-project-runtime-correlation",
      })
    )
    let armed = false
    let staged = 0
    const observed = observePlanning(storage, async (planned) => {
      if (!armed) return
      staged += planned.length
      if (staged !== 1) return
      await other.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: "other-project-edit" },
        operations: [
          { id: "create", kind: "object.create", ref: deviceRef("x"), properties: { name: "X" } },
        ],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
    })
    const materializer = contractMaterializer(observed)
    try {
      await publishDevices(materializer, storage, 1, [sourceEntry("a", "A")])
      armed = true
      await publishDevices(materializer, storage, 2, [
        sourceEntry("a", "A2"),
        sourceEntry("b", "B"),
      ])
      expect(staged).toBe(2)
      expect(await device(storage, "b")).toMatchObject({ properties: { name: "B" } })
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Two processes can execute one run id, each under an execution of its own, and commit its edits
  // at the same time: the second commit waits for the first before it reads anything, then replays
  // it and is refused. Removal proof: drop `recordActionRun` from `executeEditTransaction`
  // (`materializer/edits/commit.ts`), and no record holds the run that committed. Drop
  // `identityKeys` from PostgreSQL's `lockCommit`, and the second commit has to run again.
  if (waitForLockWait) {
    test(`${name} commits a run id once when two of its executions commit together`, async () => {
      const createdStorage = await provider.createStorage()
      const storage = requireContractStorage(createdStorage)
      const primitive = { kind: "action", id: "createDevice", runId: "shared-run" } as const
      const scopeOf = async (executionId: string) => {
        const execution = await storage.executions.getById({
          projectId: CONTRACT_PROJECT,
          id: executionId,
        })
        if (!execution) throw new Error(`Test execution '${executionId}' is missing.`)
        return restoreTrustedPrimitiveExecutionScope({ execution, primitive })
      }
      const commitOf = (run: RecordActionRunInput, primaryId: string) => ({
        mode: "atomic" as const,
        source: { kind: "action" as const, actionId: "createDevice", runId: "shared-run" },
        run,
        operations: [
          {
            id: "create",
            kind: "object.create" as const,
            ref: deviceRef(primaryId),
            properties: { id: primaryId, name: primaryId },
          },
        ],
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
      try {
        const firstRun = await createTestActionRunRecord(storage.executions, {
          id: "shared-run",
          projectId: CONTRACT_PROJECT,
          actionId: "createDevice",
          subject: { kind: "none" },
          params: {},
          idempotencyKey: "shared-run",
        })
        const secondRun = {
          ...firstRun,
          executionId: await createTestActionExecution(storage.executions, {
            projectId: CONTRACT_PROJECT,
            actionId: "createDevice",
            runId: "shared-run",
            executionId: "shared-run-second",
          }),
        }
        const paused = pauseBefore(storage, "finalize")
        const first = contractMaterializer(paused.storage)
          .withScope(await scopeOf(firstRun.executionId))
          .edits.commit(commitOf(firstRun, "first"))
        // It has recorded the run and holds its transaction open.
        await paused.reached

        let retries = 0
        const second = contractMaterializer(storage, {
          onSerializationRetry: () => {
            retries += 1
          },
        })
          .withScope(await scopeOf(secondRun.executionId))
          .edits.commit(commitOf(secondRun, "second"))
          .then(
            () => null,
            (error: unknown) => error
          )
        await waitForLockWait(createdStorage, second)
        paused.release()

        await expect(first).resolves.toMatchObject({ created: true })
        const refused = await second
        expect(refused).toBeInstanceOf(MaterializationConflictError)
        expect(refused instanceof MaterializationConflictError ? refused.kind : refused).toBe(
          "idempotency"
        )
        expect(retries).toBe(0)
        expect(
          await storage.actionRuns.getById({ projectId: CONTRACT_PROJECT, id: "shared-run" })
        ).toMatchObject({ executionId: firstRun.executionId })
        expect(await device(storage, "first")).not.toBeNull()
        expect(await device(storage, "second")).toBeNull()
      } finally {
        await provider.cleanup?.(createdStorage)
      }
    })
  }

  // Two commits fence the same read of one object, as an Action's commit fences its subject. The
  // second waits for the first before it reads the object, and reports the read conflict at once.
  // Removal proof: make PostgreSQL's `lockCommit` and `lockHeader` lock no object; the second then
  // reads the old revision, and only a retry finds that it changed.
  if (waitForLockWait) {
    test(`${name} refuses a commit whose fenced read a concurrent commit changed`, async () => {
      const createdStorage = await provider.createStorage()
      const storage = requireContractStorage(createdStorage)
      const ref = deviceRef("shared")
      let retries = 0
      const rename = (
        target: Storage,
        name: string,
        fence: ExpectedObjectRevision,
        onSerializationRetry?: () => void
      ) =>
        contractMaterializer(target, onSerializationRetry ? { onSerializationRetry } : {})
          .withScope(runtimeScope())
          .edits.commit({
            mode: "atomic",
            source: { kind: "runtime", requestId: `fenced-read-${name}` },
            operations: [{ id: "rename", kind: "object.upsert", ref, properties: { name } }],
            expectedObjects: [fence],
            expectedLinks: [],
            expectedLinkScopes: [],
          })

      try {
        await contractMaterializer(storage)
          .withScope(runtimeScope())
          .edits.commit({
            mode: "atomic",
            source: { kind: "runtime", requestId: "fenced-read-setup" },
            operations: [
              { id: "create", kind: "object.create", ref, properties: { name: "seed" } },
            ],
            expectedObjects: [],
            expectedLinks: [],
            expectedLinkScopes: [],
          })
        const read = await device(storage, "shared")
        if (!read) throw new Error("The fenced object was not created.")
        const fence: ExpectedObjectRevision = {
          ref,
          exists: true,
          version: read.version,
          lastCommitId: read.lastCommitId,
        }

        const first = pauseBefore(storage, "finalize")
        const committing = rename(first.storage, "first", fence)
        await first.reached

        const refused = rename(storage, "second", fence, () => {
          retries += 1
        }).then(
          () => null,
          (error: unknown) => error
        )
        await waitForLockWait(createdStorage, refused)
        first.release()
        await expect(committing).resolves.toMatchObject({ created: true })

        const error = await refused
        expect(error).toBeInstanceOf(MaterializationConflictError)
        expect(error instanceof MaterializationConflictError ? error.kind : error).toBe(
          "expectation"
        )
        expect(retries).toBe(0)
        expect(await device(storage, "shared")).toMatchObject({ properties: { name: "first" } })
      } finally {
        await provider.cleanup?.(createdStorage)
      }
    })
  }

  if (waitForLockWait) {
    // The replacement decided that `b` goes, with no link to take along. Removal proof: pass
    // `alone: false` in `executeProjectionTransaction` (`materializer/projections/replace.ts`), and
    // the link is committed to an object that is gone.
    test(`${name} holds back an edit of the types a replacement is applying`, async () => {
      const createdStorage = await provider.createStorage()
      const storage = requireContractStorage(createdStorage)
      const paused = pauseBefore(storage, "apply")
      try {
        await publishDevices(contractMaterializer(storage), storage, 1, [
          sourceEntry("a", "A"),
          sourceEntry("b", "B"),
        ])
        const replacing = publishDevices(contractMaterializer(paused.storage), storage, 2, [
          sourceEntry("a", "A2"),
        ])
        await paused.reached

        const linking = contractMaterializer(storage)
          .withScope(runtimeScope())
          .edits.commit({
            mode: "atomic",
            source: { kind: "runtime", requestId: "link-beside-replacement" },
            operations: [
              {
                id: "link",
                kind: "link.upsert",
                ref: { source: deviceRef("a"), linkId: "peers", target: deviceRef("b") },
              },
            ],
            expectedObjects: [],
            expectedLinks: [],
            expectedLinkScopes: [],
          })
          .then(
            () => null,
            (error: unknown) => error
          )
        await waitForLockWait(createdStorage, linking)
        paused.release()

        await expect(replacing).resolves.toMatchObject({ created: true })
        expect(await linking).toBeInstanceOf(MaterializationValidationError)
        expect(await device(storage, "a")).toMatchObject({ properties: { name: "A2" } })
        expect(await device(storage, "b")).toBeNull()
        expect(
          await storage.objects.listLinks({
            projectId: CONTRACT_PROJECT,
            objectTypeId: Device.id,
            objectId: "a",
          })
        ).toEqual([])
      } finally {
        paused.release()
        await provider.cleanup?.(createdStorage)
      }
    })

    // The plan was refreshed, and the edit is of a type it never read. Removal proof: in
    // PostgreSQL's `boundReplacementPlan`, refuse a plan whenever `committedSince` says so.
    test(`${name} applies a replacement beside an edit of another type`, async () => {
      const createdStorage = await provider.createStorage()
      const storage = requireContractStorage(createdStorage)
      const paused = pauseBefore(storage, "begin")
      const other = { objectTypeId: ConflictDevice.id, primaryId: "other" }
      try {
        const replacing = publishDevices(contractMaterializer(paused.storage), storage, 1, [
          sourceEntry("a", "A"),
        ])
        await paused.reached

        await contractMaterializer(storage)
          .withScope(runtimeScope())
          .edits.commit({
            mode: "atomic",
            source: { kind: "runtime", requestId: "edit-beside-replacement" },
            operations: [
              {
                id: "create",
                kind: "object.create",
                ref: other,
                properties: { id: "other", name: "Other", state: "on" },
              },
            ],
            expectedObjects: [],
            expectedLinks: [],
            expectedLinkScopes: [],
          })
        paused.release()

        await expect(replacing).resolves.toMatchObject({ created: true })
        expect(await device(storage, "a")).toMatchObject({ properties: { name: "A" } })
        expect(
          await storage.objects.getByPrimaryId({ projectId: CONTRACT_PROJECT, ...other })
        ).not.toBeNull()
      } finally {
        paused.release()
        await provider.cleanup?.(createdStorage)
      }
    })

    // A worker gives a run up while the commit it sent is still landing. Removal proof: run
    // `finishProjectionRun` under `isolation: "serializable"` without its retry; its snapshot
    // misses the commit it waited for, and the run cannot end.
    test(`${name} ends a run as succeeded when its commit lands meanwhile`, async () => {
      const createdStorage = await provider.createStorage()
      const storage = requireContractStorage(createdStorage)
      const paused = pauseBefore(storage, "finalize")
      try {
        const execution = await claimDevices(storage, 1)
        const replacing = publishDevices(
          contractMaterializer(paused.storage),
          storage,
          1,
          [sourceEntry("a", "A")],
          execution
        )
        await paused.reached

        const bound = await projectionMaterializer(
          contractMaterializer(storage),
          storage,
          devices.id,
          execution.projectionRunId
        )
        const ending = endTestProjectionRun(bound, {
          source: { projectionId: devices.id },
          datasetVersion: deviceVersion(1),
          execution,
        })
        await waitForLockWait(createdStorage, ending)
        paused.release()

        await expect(replacing).resolves.toMatchObject({ created: true })
        expect(await ending).toMatchObject({ status: "succeeded" })
      } finally {
        paused.release()
        await provider.cleanup?.(createdStorage)
      }
    })
  }

  // Removal proof: in PostgreSQL's `committedSince`, count only commits at or past the
  // watermark's xmax; the edit, in flight when the plan opened, is then taken as seen.
  if (waitForLockWait) {
    test(`${name} plans again what a commit in flight when the plan opened changed`, async () => {
      const createdStorage = await provider.createStorage()
      const storage = requireContractStorage(createdStorage)
      const paused = pauseBefore(storage, "finalize")
      const runtime = contractMaterializer(paused.storage).withScope(runtimeScope())
      let edit: Promise<unknown> | undefined
      let armed = false
      let staged = 0
      const observed = observePlanning(storage, async (planned) => {
        if (!armed) return
        staged += planned.length
        if (staged !== 1) return
        // The page read the object before the edit committed.
        paused.release()
        await edit
      })
      const materializer = contractMaterializer(observed)
      try {
        await publishDevices(materializer, storage, 1, [sourceEntry("a", "A")])
        edit = runtime.edits.commit({
          mode: "atomic",
          source: { kind: "runtime", requestId: "edit-in-flight" },
          operations: [
            {
              id: "rename",
              kind: "object.patch",
              ref: deviceRef("a"),
              set: { name: "edited" },
              unset: [],
              reset: [],
            },
          ],
          expectedObjects: [],
          expectedLinks: [],
          expectedLinkScopes: [],
        })
        // It has written the object and holds its transaction open.
        await paused.reached
        armed = true
        await publishDevices(materializer, storage, 2, [sourceEntry("a", "A2")])
        await edit
        expect(staged).toBe(2)
        expect(await device(storage, "a")).toMatchObject({ properties: { name: "edited" } })
      } finally {
        paused.release()
        await provider.cleanup?.(createdStorage)
      }
    })
  }

  // Removal proof: let the in-memory `streamState` keep the identities it listed instead of
  // looking each page's up again; the rollback restores the plan as copies, and the next page
  // marks as read identities the plan no longer holds.
  test(`${name} keeps planning across a transaction that rolls back meanwhile`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    let staged = 0
    const observed = observePlanning(storage, async (planned) => {
      staged += planned.length
      if (staged !== 1) return
      await expect(
        storage.transaction(async () => {
          throw new Error("rolled back")
        })
      ).rejects.toThrow("rolled back")
    })
    const materializer = contractMaterializer(observed)
    try {
      await publishDevices(materializer, storage, 1, [sourceEntry("a", "A"), sourceEntry("b", "B")])
      expect(staged).toBe(2)
      expect(await device(storage, "b")).toMatchObject({ properties: { name: "B" } })
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: in PostgreSQL's `committedSince`, drop the check of a watermark from beyond
  // this snapshot (the stale plan applies and conflicts with the edit), or the filter on commits
  // this snapshot sees (no plan reads as just refreshed again).
  const restoreFromClusterAhead = provider.restoreFromClusterAhead
  if (restoreFromClusterAhead) {
    test(`${name} plans again after a restore from a cluster further along`, async () => {
      const createdStorage = await provider.createStorage()
      const storage = requireContractStorage(createdStorage)
      const runtime = contractMaterializer(storage).withScope(runtimeScope())
      let failNextCommit = false
      let staged = 0
      const observed = observePlanning(
        storage,
        async (planned) => {
          staged += planned.length
        },
        async () => {
          if (!failNextCommit || staged === 0) return
          failNextCommit = false
          throw new Error("commit lost")
        }
      )
      const materializer = contractMaterializer(observed)
      try {
        await publishDevices(materializer, storage, 1, [sourceEntry("a", "A")])
        const execution = await claimDevices(storage, 2)
        failNextCommit = true
        staged = 0
        await expect(
          publishDevices(materializer, storage, 2, [sourceEntry("a", "A2")], execution)
        ).rejects.toThrow("commit lost")
        await runtime.edits.commit({
          mode: "atomic",
          source: { kind: "runtime", requestId: "edit-before-restore" },
          operations: [
            {
              id: "rename",
              kind: "object.patch",
              ref: deviceRef("a"),
              set: { name: "edited" },
              unset: [],
              reset: [],
            },
          ],
          expectedObjects: [],
          expectedLinks: [],
          expectedLinkScopes: [],
        })
        await restoreFromClusterAhead(createdStorage)
        await publishDevices(materializer, storage, 2, [sourceEntry("a", "A2")], execution)
        expect(await device(storage, "a")).toMatchObject({ properties: { name: "edited" } })
      } finally {
        await provider.cleanup?.(createdStorage)
      }
    })
  }

  // Removal proof: let `open` reset an existing plan; the redelivery stages all three identities
  // again. Let it keep the plan but answer the time it was given: the redelivery cannot commit.
  test(`${name} resumes the plan a failed commit left to the next delivery`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    let failNextCommit = true
    let stagedIdentities = 0
    let plannedAt: string | undefined
    let now = new Date("2026-03-01T00:00:00.000Z")
    const observed = observePlanning(
      storage,
      async (planned, commit) => {
        stagedIdentities += planned.length
        plannedAt ??= commit.committedAt
      },
      async () => {
        // Admission opens a transaction before anything is planned: fail the commit's.
        if (!failNextCommit || stagedIdentities === 0) return
        failNextCommit = false
        throw new Error("commit lost")
      }
    )
    const materializer = contractMaterializer(observed, { clock: () => now })
    try {
      const execution = await claimDevices(storage, 1)
      const values = [sourceEntry("a", "A"), sourceEntry("b", "B", "a")]
      await expect(publishDevices(materializer, storage, 1, values, execution)).rejects.toThrow(
        "commit lost"
      )
      expect(stagedIdentities).toBe(3)
      // The redelivery's clock has moved on; its commit keeps the time its events were planned at.
      now = new Date("2026-03-01T00:00:01.000Z")
      const result = await publishDevices(materializer, storage, 1, values, execution)
      expect(stagedIdentities).toBe(3)
      expect(result.committedAt).toBe(plannedAt!)
      expect(await device(storage, "b")).toMatchObject({ properties: { name: "B" } })
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: let `open` resume a plan whatever source it replaces; the redelivery then
  // keeps an entity only the newer active source asserted, or rejects its own activation.
  test(`${name} plans again from scratch when the source a plan replaces moved`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    let failNextCommit = false
    let staged = 0
    const observed = observePlanning(
      storage,
      async (planned) => {
        staged += planned.length
      },
      async () => {
        if (!failNextCommit || staged === 0) return
        failNextCommit = false
        throw new Error("commit lost")
      }
    )
    const materializer = contractMaterializer(observed)
    try {
      await publishDevices(materializer, storage, 1, [sourceEntry("a", "A")])
      const execution = await claimDevices(storage, 3)
      failNextCommit = true
      staged = 0
      await expect(
        publishDevices(materializer, storage, 3, [sourceEntry("a", "A3")], execution)
      ).rejects.toThrow("commit lost")
      const beside = await claimDevices(storage, 2, (run) =>
        provider.claimBesideRunning(createdStorage, run)
      )
      await publishDevices(
        materializer,
        storage,
        2,
        [sourceEntry("a", "A2"), sourceEntry("z", "Z")],
        beside
      )
      staged = 0
      await publishDevices(materializer, storage, 3, [sourceEntry("a", "A3")], execution)
      expect(staged).toBe(2)
      expect(await device(storage, "a")).toMatchObject({ properties: { name: "A3" } })
      expect(await device(storage, "z")).toBeNull()
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: drop the round bound in `commitProjectionCandidate`; the delivery plans again
  // after every edit and never returns. Drop the `transactionReplanRows` bound from
  // `refreshProjectionPlan`: the commit then plans both edits itself and the publication lands.
  test(`${name} gives the delivery back when identities keep changing while planned`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const runtime = contractMaterializer(storage).withScope(runtimeScope())
    let armed = false
    let edits = 0
    const observed = observePlanning(storage, async (planned, _commit, inTransaction) => {
      // Once both are read: each round finds them both stale.
      if (!armed || inTransaction || !planned.some((value) => plannedId(value) === "b")) return
      edits += 1
      await runtime.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: `keeps-changing-${edits}` },
        operations: ["a", "b"].map((id) => ({
          id: `rename-${id}`,
          kind: "object.patch" as const,
          ref: deviceRef(id),
          set: { name: `${id}${edits}` },
          unset: [],
          reset: [],
        })),
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
    })
    // Two stale identities are more than its commit plans itself.
    const materializer = contractMaterializer(observed, { transactionReplanRows: 1 })
    try {
      await publishDevices(materializer, storage, 1, [sourceEntry("a", "A"), sourceEntry("b", "B")])
      armed = true
      await expect(
        publishDevices(materializer, storage, 2, [sourceEntry("a", "A2"), sourceEntry("b", "B2")])
      ).rejects.toMatchObject({
        kind: "effective-state",
        message: expect.stringContaining("(2 changed during the last of 3 rounds)"),
      })
      expect(edits).toBe(3)
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: drop the purge of touches from every provider's `purge`; touches outlive
  // every plan. Let it ignore the watermark of ready plans: it then keeps none of the touches the
  // resumed plan needs.
  test(`${name} purges only the touches no ready plan still needs`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    const runtime = contractMaterializer(storage).withScope(runtimeScope())
    let failNextCommit = false
    let staged = 0
    const observed = observePlanning(
      storage,
      async (planned) => {
        staged += planned.length
      },
      async () => {
        if (!failNextCommit || staged === 0) return
        failNextCommit = false
        throw new Error("commit lost")
      }
    )
    const materializer = contractMaterializer(observed)
    try {
      await publishDevices(materializer, storage, 1, [sourceEntry("a", "A"), sourceEntry("b", "B")])
      const execution = await claimDevices(storage, 2)
      failNextCommit = true
      staged = 0
      const values = [sourceEntry("a", "A2"), sourceEntry("b", "B2")]
      await expect(publishDevices(materializer, storage, 2, values, execution)).rejects.toThrow(
        "commit lost"
      )
      await renameDevice(runtime, "a", "edited")
      const recorded = await provider.countCommitTouches(createdStorage)
      await purgeEverything(storage)
      // The edit committed after the plan last read a: the plan still needs what it touched.
      const kept = await provider.countCommitTouches(createdStorage)
      expect(kept).toBeGreaterThan(0)
      expect(kept).toBeLessThan(recorded)

      await publishDevices(materializer, storage, 2, values, execution)
      expect(await device(storage, "a")).toMatchObject({ properties: { name: "edited" } })
      await purgeEverything(storage)
      expect(await provider.countCommitTouches(createdStorage)).toBe(0)
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })

  // Removal proof: drop the horizon from PostgreSQL's `touchesIncomplete`; the refresh then finds
  // no touch for the edit, and the stale upsert of a conflicts with it.
  const losePlanTouchesToPurge = provider.losePlanTouchesToPurge
  if (losePlanTouchesToPurge) {
    test(`${name} checks every identity of a plan whose touches a racing purge took`, async () => {
      const createdStorage = await provider.createStorage()
      const storage = requireContractStorage(createdStorage)
      const runtime = contractMaterializer(storage).withScope(runtimeScope())
      let failNextCommit = false
      let staged = 0
      const observed = observePlanning(
        storage,
        async (planned) => {
          staged += planned.length
        },
        async () => {
          if (!failNextCommit || staged === 0) return
          failNextCommit = false
          throw new Error("commit lost")
        }
      )
      const materializer = contractMaterializer(observed)
      try {
        await publishDevices(materializer, storage, 1, [sourceEntry("a", "A")])
        const execution = await claimDevices(storage, 2)
        failNextCommit = true
        staged = 0
        const values = [sourceEntry("a", "A2")]
        await expect(publishDevices(materializer, storage, 2, values, execution)).rejects.toThrow(
          "commit lost"
        )
        await renameDevice(runtime, "a", "edited")
        await losePlanTouchesToPurge(createdStorage)
        await publishDevices(materializer, storage, 2, values, execution)
        expect(await device(storage, "a")).toMatchObject({ properties: { name: "edited" } })
      } finally {
        await provider.cleanup?.(createdStorage)
      }
    })
  }

  // Removal proof: let `purge` take plans whose candidate is still ready; the second delivery
  // then plans every identity again instead of resuming. Let it stop after one plan: a second
  // call still finds the other.
  test(`${name} purges only the plans of candidates that moved on`, async () => {
    const createdStorage = await provider.createStorage()
    const storage = requireContractStorage(createdStorage)
    let interrupt = false
    let staged = 0
    const observed = observePlanning(storage, async (planned) => {
      staged += planned.length
      if (interrupt && staged === 1) throw new Error("delivery lost")
    })
    const materializer = contractMaterializer(observed)
    const purgeAll = async () => {
      let rounds = 0
      while (
        (await storage.ontology.replacementPlans.purge({ projectId: CONTRACT_PROJECT, limit: 2 })) >
        0
      ) {
        rounds += 1
        if (rounds > 100) throw new Error("Plan purge never ran out.")
      }
    }
    try {
      await publishDevices(materializer, storage, 1, [sourceEntry("a", "A"), sourceEntry("b", "B")])
      await purgeAll()
      const execution = await claimDevices(storage, 2)
      const values = [sourceEntry("a", "A2"), sourceEntry("c", "C")]
      interrupt = true
      staged = 0
      await expect(publishDevices(materializer, storage, 2, values, execution)).rejects.toThrow(
        "delivery lost"
      )
      interrupt = false
      await purgeAll()
      staged = 0
      await publishDevices(materializer, storage, 2, values, execution)
      expect(staged).toBe(2)
      // Two spent plans: one call within its budget purges both.
      await publishDevices(materializer, storage, 3, values)
      await storage.ontology.replacementPlans.purge({ projectId: CONTRACT_PROJECT, limit: 1_000 })
      expect(
        await storage.ontology.replacementPlans.purge({ projectId: CONTRACT_PROJECT, limit: 1_000 })
      ).toBe(0)
      expect(await device(storage, "a")).toMatchObject({ properties: { name: "A2" } })
      expect(await device(storage, "b")).toBeNull()
      expect(await device(storage, "c")).toMatchObject({ properties: { name: "C" } })
    } finally {
      await provider.cleanup?.(createdStorage)
    }
  })
}

function runtimeScope() {
  return createTestingScope({
    projectId: "materializer-storage-contract",
    executionId: "materializer-storage-contract-runtime-execution",
    requestId: "materializer-storage-contract-runtime-request",
    correlationId: "materializer-storage-contract-runtime-correlation",
  })
}

async function projectionMaterializer(
  materializer: OntologyMaterializer,
  storage: ContractStorage,
  projectionId: string,
  runId: string
) {
  return primitiveMaterializer(materializer, storage, {
    kind: "projection",
    id: projectionId,
    runId,
  })
}

async function primitiveMaterializer(
  materializer: OntologyMaterializer,
  storage: ContractStorage,
  primitive: TrustedPrimitiveRef
) {
  const run =
    primitive.kind === "action"
      ? await storage.actionRuns.getById({
          projectId: "materializer-storage-contract",
          id: primitive.runId,
        })
      : await storage.projectionRuns.getById({
          projectId: "materializer-storage-contract",
          id: primitive.runId,
        })
  const executionId = run?.executionId ?? `test_${primitive.kind}_execution:${primitive.runId}`
  const execution = await storage.executions.getById({
    projectId: "materializer-storage-contract",
    id: executionId,
  })
  if (!execution) throw new Error(`Test execution '${executionId}' is missing.`)
  return materializer.withScope(restoreTrustedPrimitiveExecutionScope({ execution, primitive }))
}

function requireContractStorage(storage: Storage): ContractStorage {
  if (!storage.actionRuns) {
    throw new Error("[Sixb] Materializer storage contract requires Action materialization runs.")
  }
  if (!storage.projectionRuns) {
    throw new Error(
      "[Sixb] Materializer storage contract requires projection materialization runs."
    )
  }
  return storage as ContractStorage
}

function sourceEntry(id: string, name: string, parentId?: string): ProjectionSourceEntry {
  const ref = { objectTypeId: Device.id, primaryId: id }
  return {
    root: { kind: "object", ref },
    assertions: [
      { kind: "object", ref, properties: { name } },
      ...(parentId
        ? [
            {
              kind: "link" as const,
              ref: {
                source: ref,
                linkId: "parent",
                target: { objectTypeId: Device.id, primaryId: parentId },
              },
            },
          ]
        : []),
    ],
  }
}

function customerEntry(id: string): ProjectionSourceEntry {
  const ref = { objectTypeId: Customer.id, primaryId: id }
  return {
    root: { kind: "object", ref },
    assertions: [{ kind: "object", ref, properties: { name: `${id} in the source` } }],
  }
}

async function* entries(values: readonly (ProjectionSourceEntry | ProjectionSourceDeletion)[]) {
  for (const value of values) yield value
}

async function claim(
  storage: ContractStorage,
  input: {
    readonly runId: string
    readonly projectionId: string
    readonly protocol: "replacement" | "telemetry"
    readonly datasetVersion: {
      readonly datasetId: string
      readonly versionId: string
      readonly createdAt: string
    }
    readonly fixedBatchSize?: number
    /** Takes the run while another of its projection runs (`claimBesideRunning`). */
    readonly beside?: (run: {
      readonly projectId: string
      readonly id: string
    }) => Promise<ProjectionRunClaim>
  }
) {
  const resolved =
    input.protocol === "replacement"
      ? projections.resolveSource(input.projectionId)
      : projections.resolveTelemetry(input.projectionId)
  const definition = resolved.definition
  const identityBase = {
    projectionId: input.projectionId,
    datasetVersion: input.datasetVersion,
    ontologyRevision: resolved.ontologyRevision,
    projectionRevision: resolved.projectionRevision,
    ownershipHash: resolved.ownershipHash,
  }
  const common = {
    id: input.runId,
    projectId: "materializer-storage-contract",
  } as const

  if (definition._tag === "TelemetryProjectionDefinition") {
    const claim = await startTestProjectionRun(storage, {
      ...common,
      identity: { ...identityBase, projectionKind: "telemetry", protocol: "telemetry" },
      target: { objectTypeId: definition.objectTypeId },
      fixedBatchSize: input.fixedBatchSize ?? 1,
    })
    return claim.execution
  }

  const run =
    definition._tag === "LinkProjectionDefinition"
      ? ({
          ...common,
          identity: { ...identityBase, projectionKind: "link", protocol: "replacement" },
          target: {
            sourceObjectTypeId: definition.sourceObjectTypeId,
            targetObjectTypeId: definition.targetObjectTypeId,
          },
        } as const)
      : ({
          ...common,
          identity: { ...identityBase, projectionKind: "object", protocol: "replacement" },
          target: { objectTypeId: definition.objectTypeId },
        } as const)

  let claim: ProjectionRunClaim
  if (input.beside) {
    await queueTestProjectionRun(storage, run)
    claim = await input.beside(run)
  } else {
    await endEarlierRuns(storage, input.projectionId)
    claim = await startTestProjectionRun(storage, run)
  }

  const started = startedRuns.get(storage) ?? new Map()
  startedRuns.set(storage, started)
  started.set(input.projectionId, [
    ...(started.get(input.projectionId) ?? []),
    { execution: claim.execution, datasetVersion: input.datasetVersion },
  ])
  return claim.execution
}

/** The replacement runs `claim` started for each projection, by store. */
const startedRuns = new WeakMap<
  ContractStorage,
  Map<
    string,
    readonly {
      readonly execution: ProjectionExecution
      readonly datasetVersion: Parameters<typeof claim>[1]["datasetVersion"]
    }[]
  >
>()

/**
 * One replacement run of a projection runs at a time, as a worker's does: the runs `claim` started
 * before for this projection end before the next one starts, their commit deciding how.
 */
async function endEarlierRuns(storage: ContractStorage, projectionId: string): Promise<void> {
  const earlier = startedRuns.get(storage)?.get(projectionId) ?? []
  startedRuns.get(storage)?.delete(projectionId)

  for (const started of earlier) {
    const run = await storage.projectionRuns.getById({
      projectId: CONTRACT_PROJECT,
      id: started.execution.projectionRunId,
    })
    if (run?.status !== "running") continue

    const bound = await projectionMaterializer(
      contractMaterializer(storage),
      storage,
      projectionId,
      started.execution.projectionRunId
    )
    await endTestProjectionRun(bound, { source: { projectionId }, ...started })
  }
}

const CONTRACT_PROJECT = "materializer-storage-contract"

function contractMaterializer(
  storage: Storage,
  options: {
    readonly transactionReplanRows?: number
    readonly onSerializationRetry?: () => void
    readonly clock?: () => Date
  } = {}
): OntologyMaterializer {
  const { transactionReplanRows, onSerializationRetry, clock } = options
  return createOntologyMaterializer({
    projectId: CONTRACT_PROJECT,
    ontology,
    projections,
    storage,
    dependencies: {
      batching: {
        sourceStageRows: 1,
        statePageRows: 1,
        planChunkRows: 1,
        ...(transactionReplanRows === undefined ? {} : { transactionReplanRows }),
      },
      ...(onSerializationRetry === undefined ? {} : { onSerializationRetry }),
      ...(clock === undefined ? {} : { clock }),
    },
  })
}

function deviceRef(primaryId: string) {
  return { objectTypeId: Device.id, primaryId }
}

function device(storage: ContractStorage, primaryId: string) {
  return storage.objects.getByPrimaryId({ projectId: CONTRACT_PROJECT, ...deviceRef(primaryId) })
}

function plannedId({ identity }: PlannedReplacementIdentity): string {
  return identity.kind === "object" ? identity.ref.primaryId : "link"
}

/**
 * The same storage, whose plan staging runs `afterStage` once a page is staged, inside or outside a
 * commit transaction, and whose transactions run `beforeTransaction` first: a way to interleave
 * writes with a projection's plan. A write from `afterStage` must stay outside the transaction.
 */
function observePlanning(
  storage: ContractStorage,
  afterStage: (
    planned: readonly PlannedReplacementIdentity[],
    commit: OntologyCommitWrite,
    inTransaction: boolean
  ) => Promise<void>,
  beforeTransaction?: () => Promise<void>
): ContractStorage {
  const observe = <T extends Storage>(scoped: T, inTransaction: boolean): T => {
    const plans = scoped.ontology.replacementPlans
    const observed: OntologyReplacementPlanStorage = {
      open: (input) => plans.open(input),
      streamState: (input) => plans.streamState(input),
      async stage(input) {
        await plans.stage(input)
        await afterStage(input.planned, input.commit, inTransaction)
      },
      refresh: (input) => plans.refresh(input),
      purge: (input) => plans.purge(input),
    }
    const ontologyFacade = new Proxy(scoped.ontology, {
      get(target, property) {
        if (property === "replacementPlans") return observed
        const value = Reflect.get(target, property, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
    return new Proxy(scoped, {
      get(target, property) {
        if (property === "ontology") return ontologyFacade
        if (property === "transaction") {
          return async (
            run: (tx: Storage) => unknown,
            options?: Parameters<Storage["transaction"]>[1]
          ) => {
            await beforeTransaction?.()
            return target.transaction((tx) => run(observe(tx, true)), options)
          }
        }
        const value = Reflect.get(target, property, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  }
  return observe(storage, false)
}

function deviceVersion(version: number) {
  return {
    datasetId: devices.id,
    versionId: `plan-v${version}`,
    createdAt: `2026-02-${String(version).padStart(2, "0")}T00:00:00.000Z`,
  }
}

function claimDevices(
  storage: ContractStorage,
  version: number,
  beside?: Parameters<typeof claim>[1]["beside"]
): Promise<ProjectionExecution> {
  return claim(storage, {
    runId: `plan-run-${version}`,
    projectionId: devices.id,
    protocol: "replacement",
    datasetVersion: deviceVersion(version),
    ...(beside ? { beside } : {}),
  })
}

function renameDevice(
  runtime: ReturnType<OntologyMaterializer["withScope"]>,
  primaryId: string,
  name: string
) {
  return runtime.edits.commit({
    mode: "atomic",
    source: { kind: "runtime", requestId: `rename-${primaryId}-${name}` },
    operations: [
      {
        id: "rename",
        kind: "object.patch",
        ref: deviceRef(primaryId),
        set: { name },
        unset: [],
        reset: [],
      },
    ],
    expectedObjects: [],
    expectedLinks: [],
    expectedLinkScopes: [],
  })
}

async function purgeEverything(storage: ContractStorage): Promise<void> {
  for (let rounds = 0; ; rounds += 1) {
    if (rounds > 100) throw new Error("Plan purge never ran out.")
    const deleted = await storage.ontology.replacementPlans.purge({
      projectId: CONTRACT_PROJECT,
      limit: 2,
    })
    if (deleted === 0) return
  }
}

async function publishPeers(
  materializer: OntologyMaterializer,
  storage: ContractStorage,
  version: number,
  refs: readonly OntologyLinkRef[]
) {
  const datasetVersion = {
    datasetId: devicePeers.id,
    versionId: `peers-v${version}`,
    createdAt: `2026-02-${String(version).padStart(2, "0")}T00:00:00.000Z`,
  }
  const execution = await claim(storage, {
    runId: `peers-run-${version}`,
    projectionId: devicePeersProjection.id,
    protocol: "replacement",
    datasetVersion,
  })
  const bound = await projectionMaterializer(
    materializer,
    storage,
    devicePeersProjection.id,
    execution.projectionRunId
  )
  return bound.projections.replace({
    source: { projectionId: devicePeersProjection.id },
    datasetVersion,
    execution,
    entries: entries(
      refs.map((ref) => ({ root: { kind: "link", ref }, assertions: [{ kind: "link", ref }] }))
    ),
  })
}

async function publishDevices(
  materializer: OntologyMaterializer,
  storage: ContractStorage,
  version: number,
  values: readonly ProjectionSourceEntry[],
  execution?: ProjectionExecution
) {
  const claimed = execution ?? (await claimDevices(storage, version))
  const bound = await projectionMaterializer(
    materializer,
    storage,
    devices.id,
    claimed.projectionRunId
  )
  return bound.projections.replace({
    source: { projectionId: devices.id },
    datasetVersion: deviceVersion(version),
    execution: claimed,
    entries: entries(values),
  })
}
