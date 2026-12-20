import type { ObjectTypeSearchMetadata } from "../src"
import {
  col,
  type DatasetDefinition,
  defineDataset,
  defineObjectType,
  defineProjection,
  InMemoryStorage,
  link,
  OntologyRegistry,
  prop,
} from "../src"
import { restoreTrustedPrimitiveExecutionScope } from "../src/execution/durable"
import { createTestingScope } from "../src/execution/scopes"
import type { ExecutionScope } from "../src/execution/types"
import type { OntologyEditOperation } from "../src/materializer"
import {
  createOntologyMaterializer,
  type OntologyMaterializerDependencies,
  type PinnedDatasetVersion,
  type ProjectionExecution,
  ProjectionRegistry,
  type ProjectionSourceEntry,
  type ProjectionSourceReplacement,
  type TelemetryAppend,
} from "../src/materializer"
import {
  reclaimTestProjectionRun,
  startTestProjectionRun,
  takeTestProjectionRun,
} from "../src/testing"

export const Device = defineObjectType({
  id: "Device",
  name: "Device",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("name", "string", { required: true }),
    prop("note", "string", { nullable: true }),
    prop("temperature", "double", { mode: "telemetry" }),
    prop("humidity", "double", { mode: "telemetry" }),
  ],
  links: [link.self("parent", { cardinality: "one" }), link.self("peers", { cardinality: "many" })],
})

const devices = defineDataset("devices", {
  schema: [
    col("id", "string"),
    col("name", "string"),
    col("note", "string", { nullable: true }),
    col("parent_id", "string", { nullable: true }),
    col("updated_at", "timestamp"),
  ],
})
const readings = defineDataset("readings", {
  schema: [
    col("device_id", "string"),
    col("at", "timestamp"),
    col("value", "float64"),
    col("humidity", "float64"),
  ],
})
const deviceProjection = defineProjection("devices", Device)
  .fromDataset(devices)
  .properties({ id: "id", name: "name", note: "note" })
  .withLinks({
    parent: {
      link: Device.l.parent,
      sourceField: "parent_id",
      target: Device,
    },
  })
const mostRecentDeviceProjection = defineProjection("devices", Device)
  .fromDataset(devices)
  .properties({ id: "id", name: "name", note: "note" })
  .withLinks({
    parent: {
      link: Device.l.parent,
      sourceField: "parent_id",
      target: Device,
    },
  })
  .resolveConflicts({ strategy: "mostRecent", sourceTimestamp: "updated_at" })
const temperatureProjection = defineProjection("temperatures", Device)
  .fromDataset(readings)
  .points({
    objectId: "device_id",
    at: "at",
    properties: { temperature: "value", humidity: "humidity" },
  })

export function createMaterializerFixture(
  input: {
    readonly search?: ObjectTypeSearchMetadata
    readonly dependencies?: OntologyMaterializerDependencies
    readonly storage?: InMemoryStorage
    readonly scope?: ExecutionScope
    readonly conflictResolution?: "editsWin" | "mostRecent"
    /** Builds the device projection with `.whenMissing("remove")`. */
    readonly removeMissing?: boolean
    /** Two devices may not share a name. */
    readonly uniqueNames?: boolean
  } = {}
) {
  const devicesProjection =
    input.conflictResolution === "mostRecent" ? mostRecentDeviceProjection : deviceProjection
  const ontology = new OntologyRegistry({
    sources: [
      defineObjectType({
        ...Device,
        ...(input.search ? { search: input.search } : {}),
        ...(input.uniqueNames ? { properties: Device.properties.map(uniqueName) } : {}),
      }),
    ],
  })
  const projections = new ProjectionRegistry({
    projections: [
      input.removeMissing ? devicesProjection.whenMissing("remove") : devicesProjection,
      temperatureProjection,
    ],
    ontology,
    datasetsById: new Map<string, DatasetDefinition>([
      [devices.id, devices],
      [readings.id, readings],
    ]),
  })
  const storage = input.storage ?? new InMemoryStorage()
  const baseMaterializer = createOntologyMaterializer({
    projectId: "project",
    ontology,
    projections,
    storage,
    dependencies: {
      clock: () => new Date("2026-01-02T03:04:05.000Z"),
      ...input.dependencies,
    },
  })
  const runtimeMaterializer = baseMaterializer.withScope(
    input.scope ??
      createTestingScope({
        projectId: "project",
        executionId: "materializer-fixture-runtime-execution",
        requestId: "materializer-fixture-runtime-request",
        correlationId: "materializer-fixture-runtime-correlation",
      })
  )
  const materializer = {
    edits: {
      async commit(request: Parameters<typeof runtimeMaterializer.edits.commit>[0]) {
        if (!("run" in request)) return runtimeMaterializer.edits.commit(request)
        const scope = await actionScope(storage, request.source, request.run.executionId)
        return baseMaterializer.withScope(scope).edits.commit(request)
      },
    },
    projections: {
      async replace(request: ProjectionSourceReplacement) {
        const execution = await resolveFixtureExecution(storage, projections, request.execution, {
          projectionId: request.source.projectionId,
          protocol: "replacement",
          datasetVersion: request.datasetVersion,
        })
        const scope = await projectionScope(storage, {
          projectId: "project",
          projectionId: request.source.projectionId,
          runId: execution.projectionRunId,
        })
        return baseMaterializer.withScope(scope).projections.replace({ ...request, execution })
      },
      async finishRun(request: Parameters<typeof runtimeMaterializer.projections.finishRun>[0]) {
        const scope = await projectionScope(storage, {
          projectId: "project",
          projectionId: request.source.projectionId,
          runId: request.execution.projectionRunId,
        })
        return baseMaterializer.withScope(scope).projections.finishRun(request)
      },
    },
    telemetry: {
      async append(request: TelemetryAppend) {
        if (request.source.kind !== "projection") {
          return runtimeMaterializer.telemetry.append(request)
        }
        if (request.source.execution.executionToken !== FIXTURE_EXECUTION_TOKEN) {
          const scope = await projectionScope(storage, {
            projectId: "project",
            projectionId: request.source.projection.projectionId,
            runId: request.source.execution.projectionRunId,
          })
          return baseMaterializer.withScope(scope).telemetry.append(request)
        }
        const execution = await claimProjectionExecution(storage, projections, {
          runId: request.source.execution.projectionRunId,
          projectionId: request.source.projection.projectionId,
          protocol: "telemetry",
          datasetVersion: request.source.datasetVersion,
          fixedBatchSize: request.source.sourceRowCount,
        })
        const scope = await projectionScope(storage, {
          projectId: "project",
          projectionId: request.source.projection.projectionId,
          runId: execution.projectionRunId,
        })
        return baseMaterializer.withScope(scope).telemetry.append({
          ...request,
          source: { ...request.source, execution },
        })
      },
    },
  }
  return { materializer, storage, ontology, projections }
}

function uniqueName(property: (typeof Device.properties)[number]) {
  return property.id === "name" ? { ...property, unique: true as const } : property
}

/** The scope of the execution an Action commit's run record names. */
async function actionScope(
  storage: InMemoryStorage,
  source: { readonly actionId: string; readonly runId: string },
  executionId: string
): Promise<ExecutionScope> {
  const execution = await storage.executions.getById({ projectId: "project", id: executionId })
  if (!execution) throw new Error(`Action execution '${executionId}' is missing.`)
  return restoreTrustedPrimitiveExecutionScope({
    execution,
    primitive: { kind: "action", id: source.actionId, runId: source.runId },
  })
}

export async function projectionScope(
  storage: InMemoryStorage,
  input: {
    readonly projectId: string
    readonly projectionId: string
    readonly runId: string
  }
): Promise<ExecutionScope> {
  const run = await storage.projectionRuns?.getById({
    projectId: input.projectId,
    id: input.runId,
  })
  if (!run) throw new Error(`Projection run '${input.runId}' is not available in the fixture.`)
  const execution = await storage.executions.getById({
    projectId: input.projectId,
    id: run.executionId,
  })
  if (!execution) throw new Error(`Projection execution '${run.executionId}' is missing.`)
  return restoreTrustedPrimitiveExecutionScope({
    execution,
    primitive: { kind: "projection", id: input.projectionId, runId: input.runId },
  })
}

export function sourceEntry(id: string, name: string, note?: string | null): ProjectionSourceEntry {
  return {
    root: { kind: "object", ref: { objectTypeId: "Device", primaryId: id } },
    assertions: [
      {
        kind: "object",
        ref: { objectTypeId: "Device", primaryId: id },
        properties: { name, ...(note !== undefined ? { note } : {}) },
      },
    ],
  }
}

export function sourceEntryAt(
  id: string,
  name: string,
  sourceUpdatedAt: string,
  note?: string | null
): ProjectionSourceEntry {
  const entry = sourceEntry(id, name, note)
  return {
    ...entry,
    assertions: entry.assertions.map((assertion) =>
      assertion.kind === "object" ? { ...assertion, sourceUpdatedAt } : assertion
    ),
  }
}

export function sourceEntryWithParent(
  id: string,
  name: string,
  parentId: string
): ProjectionSourceEntry {
  const object = sourceEntry(id, name)
  return {
    ...object,
    assertions: [
      ...object.assertions,
      {
        kind: "link",
        ref: {
          source: { objectTypeId: "Device", primaryId: id },
          linkId: "parent",
          target: { objectTypeId: "Device", primaryId: parentId },
        },
      },
    ],
  }
}

export async function* entries(
  values: readonly ProjectionSourceEntry[]
): AsyncIterable<ProjectionSourceEntry> {
  for (const value of values) yield value
}

export function replacement(
  versionId: string,
  createdAt: string,
  values: readonly ProjectionSourceEntry[],
  runId = `run-${versionId}`
) {
  return {
    source: { projectionId: "devices" },
    datasetVersion: { datasetId: "devices", versionId, createdAt },
    execution: pendingProjectionExecution(runId),
    entries: entries(values),
  } as const
}

const FIXTURE_EXECUTION_TOKEN = "__fixture_claim__"

export function pendingProjectionExecution(projectionRunId: string): ProjectionExecution {
  return { projectionRunId, executionToken: FIXTURE_EXECUTION_TOKEN }
}

export async function claimProjectionExecution(
  storage: InMemoryStorage,
  projections: ProjectionRegistry,
  input: {
    readonly runId: string
    readonly projectionId: string
    readonly protocol: "replacement" | "telemetry"
    readonly datasetVersion: PinnedDatasetVersion
    readonly fixedBatchSize?: number
  }
): Promise<ProjectionExecution> {
  const resolved =
    input.protocol === "replacement"
      ? projections.resolveSource(input.projectionId)
      : projections.resolveTelemetry(input.projectionId)
  const definition = resolved.definition
  const identityBase = {
    projectionId: resolved.projectionId,
    datasetVersion: {
      ...input.datasetVersion,
      createdAt: new Date(input.datasetVersion.createdAt).toISOString(),
    },
    ontologyRevision: resolved.ontologyRevision,
    projectionRevision: resolved.projectionRevision,
    ownershipHash: resolved.ownershipHash,
  }
  const common = { id: input.runId, projectId: "project" } as const
  if (definition._tag === "TelemetryProjectionDefinition") {
    const claim = await claimFixtureRun(storage, {
      ...common,
      identity: { ...identityBase, projectionKind: "telemetry", protocol: "telemetry" },
      target: { objectTypeId: definition.objectTypeId },
      fixedBatchSize: input.fixedBatchSize ?? 1,
    })
    return claim.execution
  }
  if (input.protocol !== "replacement") {
    throw new Error("Telemetry execution requires a telemetry projection")
  }
  if (definition._tag === "LinkProjectionDefinition") {
    const claim = await claimFixtureRun(storage, {
      ...common,
      identity: { ...identityBase, projectionKind: "link", protocol: "replacement" },
      target: {
        sourceObjectTypeId: definition.sourceObjectTypeId,
        targetObjectTypeId: definition.targetObjectTypeId,
      },
    })
    return claim.execution
  }
  const claim = await claimFixtureRun(storage, {
    ...common,
    identity: { ...identityBase, projectionKind: "object", protocol: "replacement" },
    target: { objectTypeId: definition.objectTypeId },
  })
  return claim.execution
}

/**
 * Hold the fixture's run as a worker's claim would, under a fresh token. A claim takes the oldest
 * ready run, so the fixture queues its runs a day back, ahead of any the test's dispatch queued. A
 * run the fixture names again is taken over: handed back under the token it holds, then claimed.
 *
 * The fixture's runs of one projection may overlap, as when a worker of an older version, which
 * never promised one run of a projection at a time, claims beside one of this version: the
 * materializer still fences their commits against each other, and these tests prove it.
 */
async function claimFixtureRun(
  storage: InMemoryStorage,
  input: Parameters<typeof startTestProjectionRun>[1]
): ReturnType<typeof startTestProjectionRun> {
  const existing = await storage.projectionRuns.getById(input)
  const claim = await asAnOlderWorker(storage, input, () =>
    !existing
      ? startTestProjectionRun(storage, { ...input, queuedAt: new Date(Date.now() - DAY) })
      : existing.status === "queued"
        ? takeTestProjectionRun(storage.projectionRuns, input)
        : reclaimTestProjectionRun(storage.projectionRuns, {
            projectId: input.projectId,
            execution: { projectionRunId: input.id, executionToken: heldRow(storage, input).token },
          })
  )

  heldRow(storage, input).holdForTest()
  return claim
}

/**
 * Runs `claim` as a worker of an older version would: the other running runs of the projection
 * hide their lease meanwhile, as runs an older version started have none, so none holds it.
 */
async function asAnOlderWorker<T>(
  storage: InMemoryStorage,
  run: {
    readonly projectId: string
    readonly id: string
    readonly identity: { readonly projectionId: string }
  },
  claim: () => Promise<T>
): Promise<T> {
  const { rows } = storage.projectionRuns as unknown as {
    rows: Map<
      string,
      {
        readonly projectId: string
        readonly id: string
        readonly status: string
        readonly identity: { readonly projectionId: string }
        readonly leaseExpiresAt?: Date
      }
    >
  }
  const hidden = [...rows].filter(
    ([, other]) =>
      other.projectId === run.projectId &&
      other.id !== run.id &&
      other.identity.projectionId === run.identity.projectionId &&
      other.status === "running" &&
      other.leaseExpiresAt !== undefined
  )
  for (const [key, other] of hidden) rows.set(key, { ...other, leaseExpiresAt: undefined })

  try {
    return await claim()
  } finally {
    for (const [key, other] of hidden) {
      const current = rows.get(key)
      if (current) rows.set(key, { ...current, leaseExpiresAt: other.leaseExpiresAt })
    }
  }
}

const DAY = 24 * 60 * 60_000

/**
 * A fixture's run, in the in-memory store's rows: the token it is held under, which no execution
 * kept, and a lease that outlasts the test however far it moves the clock, so no claim resumes it.
 */
function heldRow(storage: InMemoryStorage, run: { projectId: string; id: string }) {
  const { rows } = storage.projectionRuns as unknown as {
    rows: Map<string, { executionToken?: string; leaseExpiresAt?: Date }>
  }
  const key = JSON.stringify([run.projectId, run.id])
  const row = rows.get(key)
  if (!row?.executionToken) {
    throw new Error(`[SixbTest] Projection run '${run.id}' is held by no execution.`)
  }

  return {
    token: row.executionToken,
    holdForTest: () => rows.set(key, { ...row, leaseExpiresAt: new Date("9999-01-01T00:00:00Z") }),
  }
}

async function resolveFixtureExecution(
  storage: InMemoryStorage,
  projections: ProjectionRegistry,
  execution: ProjectionExecution,
  input: {
    readonly projectionId: string
    readonly protocol: "replacement" | "telemetry"
    readonly datasetVersion: PinnedDatasetVersion
  }
): Promise<ProjectionExecution> {
  if (execution.executionToken !== FIXTURE_EXECUTION_TOKEN) return execution
  return claimProjectionExecution(storage, projections, {
    ...input,
    runId: execution.projectionRunId,
  })
}

export function atomic(requestId: string, operations: readonly OntologyEditOperation[]) {
  return {
    mode: "atomic",
    source: { kind: "runtime", requestId },
    operations,
    expectedObjects: [],
    expectedLinks: [],
    expectedLinkScopes: [],
  } as const
}
