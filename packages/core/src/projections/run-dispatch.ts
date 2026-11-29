import { randomUUID } from "node:crypto"
import type { RunDispatcher } from "../execution/dispatch"
import { createPrimitiveExecutionRecord } from "../execution/durable"
import type { DatasetProducer, LakeStorage } from "../lake-storage"
import type { Queues } from "../queues"
import type { SixbDefinitions } from "../runtime/definitions"
import type { ExecutionRecord, ProjectionRunRecord, Storage } from "../storage"
import { ProjectionRunError } from "../storage"
import { findPrimitiveRunExecution } from "../storage/executions/run-link"
import {
  assertProjectionRunDurableExecution,
  assertProjectionRunIdentityMatches,
} from "../storage/projection-runs/provider"
import { runAdmissionTransaction } from "../workers/queued-run-dispatch"
import { getProjectionRegistry } from "./capability"
import { ProjectionValidationError } from "./errors"
import { createProjectionRunId } from "./run-id"
import type { ProjectionDefinition } from "./types"

/** Target maximum mapped points per telemetry commit; a single-property projection reads 500 rows. */
export const PROJECTION_TELEMETRY_BATCH_SIZE = 500

export interface ProjectionRunDispatchInput {
  readonly projectionId: string
  readonly datasetVersion: {
    readonly datasetId: string
    readonly versionId: string
    readonly createdAt: string
  }
  readonly metadata?: Readonly<Record<string, string>>
}

export interface ProjectionRunDispatchResult {
  readonly projectionId: string
  readonly runId: string
  readonly queuedAt: string
  readonly jobId?: string
  readonly created: boolean
}

export type ProjectionRunDispatchPort = RunDispatcher<
  ProjectionRunDispatchInput,
  ProjectionRunDispatchResult
>

export interface ProjectionRunDispatcherDependencies {
  readonly id: string
  readonly definitions: Pick<SixbDefinitions, "projections">
  readonly lakeStorage: Pick<LakeStorage, "getVersion">
  readonly storage: Storage
  readonly queues: Pick<Queues, "projections">
}

type PersistedProjectionRun =
  | { readonly publish: false; readonly run: ProjectionRunRecord }
  | {
      readonly publish: true
      readonly run: ProjectionRunRecord
      readonly queuedAt: Date
      readonly created: boolean
    }

/** Core-owned durable dispatch boundary for immutable dataset-version materialization. */
export class ProjectionRunDispatcher implements ProjectionRunDispatchPort {
  constructor(private readonly dependencies: ProjectionRunDispatcherDependencies) {}

  async dispatch(input: ProjectionRunDispatchInput): Promise<ProjectionRunDispatchResult> {
    assertDispatchInput(input)
    const registry = getProjectionRegistry(this.dependencies)
    const descriptor = registry.resolveDispatch(input.projectionId)
    if (descriptor.datasetId !== input.datasetVersion.datasetId) {
      throw new ProjectionValidationError(
        `[Sixb] Projection '${input.projectionId}' consumes dataset '${descriptor.datasetId}', not '${input.datasetVersion.datasetId}'.`
      )
    }
    const projection = this.dependencies.definitions.projections.getById(input.projectionId)
    if (!projection) {
      throw new ProjectionValidationError(`[Sixb] Unknown projection '${input.projectionId}'.`)
    }

    const { datasetId: _datasetId, ...semanticIdentity } = descriptor
    const identity = {
      ...semanticIdentity,
      datasetVersion: structuredClone(input.datasetVersion),
    }
    const runId = createProjectionRunId(this.dependencies.id, identity)

    // The objects already hold what this run would apply. A branch's storage is a copy of
    // production's, its applied sources included, and the run that applied them may not be.
    const applied = await this.dependencies.storage.ontology.sources.getActive({
      projectId: this.dependencies.id,
      source: { projectionId: input.projectionId },
    })
    if (applied?.projectionRunId === runId) {
      return {
        projectionId: input.projectionId,
        runId,
        queuedAt: applied.createdAt,
        created: false,
      }
    }

    const projectionRuns = requireProjectionRunStorage(this.dependencies.storage)
    // Most dispatches repeat an admitted one: the live commit event and the reconciler both
    // dispatch each version. Only admitProjectionRun creates a run, once the lake confirms its
    // version, and the run id hashes that version's dataset, id and creation time. An existing run
    // therefore needs no lake read.
    const existing = await projectionRuns.getById({ projectId: this.dependencies.id, id: runId })
    let persisted = existing
      ? await reuseProjectionRun(this.dependencies, existing, identity)
      : await admitProjectionRun(this.dependencies, input, { runId, identity, projection })

    if (!persisted.publish && persisted.run.status === "queued") {
      persisted = await reuseProjectionRun(this.dependencies, persisted.run, identity)
    }
    if (!persisted.publish) return existingResult(persisted.run)
    return publishProjectionRun(this.dependencies, input.metadata, persisted)
  }
}

/** Persists a new run once the lake confirms the dispatched version is one it can materialize. */
async function admitProjectionRun(
  dependencies: ProjectionRunDispatcherDependencies,
  input: ProjectionRunDispatchInput,
  run: {
    readonly runId: string
    readonly identity: ProjectionRunRecord["identity"]
    readonly projection: ProjectionDefinition
  }
): Promise<PersistedProjectionRun> {
  const { datasetId, versionId, createdAt } = input.datasetVersion
  const version = await dependencies.lakeStorage.getVersion(datasetId, versionId)
  if (!version || version.createdAt.toISOString() !== createdAt) {
    throw new ProjectionValidationError(
      `[Sixb] Dataset '${datasetId}' version '${versionId}' does not match its immutable metadata.`
    )
  }
  if (version.mode === "schema") {
    throw new ProjectionValidationError(
      `[Sixb] Projection '${input.projectionId}' cannot materialize a schema-only dataset version.`
    )
  }
  return persistProjectionRun({
    dependencies,
    ...run,
    producerExecution: await resolveProducerExecution(
      dependencies.storage,
      dependencies.id,
      version.producer
    ),
  })
}

async function persistProjectionRun(input: {
  readonly dependencies: ProjectionRunDispatcherDependencies
  readonly runId: string
  readonly identity: ProjectionRunRecord["identity"]
  readonly projection: ProjectionDefinition
  readonly producerExecution: ExecutionRecord | null
}): Promise<PersistedProjectionRun> {
  const execution = createPrimitiveExecutionRecord({
    id: `exec_${randomUUID()}`,
    primitive: { kind: "projection", id: input.identity.projectionId, runId: input.runId },
    origin: {
      type: "automatic",
      projectId: input.dependencies.id,
      source: {
        type: "datasetVersion",
        datasetId: input.identity.datasetVersion.datasetId,
        versionId: input.identity.datasetVersion.versionId,
      },
      correlationId: input.producerExecution?.correlationId ?? input.runId,
      requesterGroupIds: input.producerExecution?.requesterGroupIds,
      ...(input.producerExecution?.requestedBy === undefined
        ? {}
        : { requestedBy: input.producerExecution.requestedBy }),
    },
  })
  const queuedAt = new Date()

  try {
    // Locks, not the isolation, decide between concurrent dispatches. Queueing locks the run and
    // its dataset version before it reads either: a second dispatch of one version waits, finds the
    // run by its primary key and rolls back with its execution, and the read that keeps a version
    // immutable sees every run queued before it. Do not raise it to SERIALIZABLE: dispatches for
    // neighbouring versions, whose index entries share a page, would abort each other.
    return await runAdmissionTransaction(
      input.dependencies.storage,
      { joinsQueuedRun: false },
      async (tx): Promise<PersistedProjectionRun> => {
        const projectionRuns = requireProjectionRunStorage(tx)
        const raced = await projectionRuns.getById({
          projectId: input.dependencies.id,
          id: input.runId,
        })
        if (raced) {
          await assertExistingRun(tx, raced, input.identity)
          return { publish: false, run: raced }
        }
        await tx.executions.create(execution)
        const run = await queueProjectionRun(projectionRuns, {
          id: input.runId,
          projectId: input.dependencies.id,
          executionId: execution.id,
          identity: input.identity,
          projection: input.projection,
          queuedAt,
        })
        return { publish: true, run, queuedAt, created: true }
      }
    )
  } catch (error) {
    if (!(error instanceof ProjectionRunError)) throw error
    const raced = await requireProjectionRunStorage(input.dependencies.storage).getById({
      projectId: input.dependencies.id,
      id: input.runId,
    })
    if (!raced) throw error
    await assertExistingRun(input.dependencies.storage, raced, input.identity)
    return { publish: false, run: raced }
  }
}

async function reuseProjectionRun(
  dependencies: ProjectionRunDispatcherDependencies,
  existing: ProjectionRunRecord,
  identity: ProjectionRunRecord["identity"]
): Promise<PersistedProjectionRun> {
  await assertExistingRun(dependencies.storage, existing, identity)
  if (existing.status === "queued") {
    return { publish: true, run: existing, queuedAt: existing.queuedAt, created: false }
  }
  if (
    existing.status !== "failed" ||
    existing.error?.code !== "queue.enqueue_failed" ||
    !existing.error.retryable
  ) {
    return { publish: false, run: existing }
  }
  const queuedAt = new Date()
  const projectionRuns = requireProjectionRunStorage(dependencies.storage)
  try {
    const run = await requeueProjectionRun(projectionRuns, existing, queuedAt)
    return { publish: true, run, queuedAt, created: false }
  } catch (error) {
    if (!(error instanceof ProjectionRunError)) throw error
    const raced = await projectionRuns.getById({ projectId: existing.projectId, id: existing.id })
    if (
      !raced ||
      (raced.status === "failed" &&
        raced.error?.code === "queue.enqueue_failed" &&
        raced.error.retryable)
    ) {
      throw error
    }
    await assertExistingRun(dependencies.storage, raced, identity)
    return { publish: false, run: raced }
  }
}

async function publishProjectionRun(
  dependencies: ProjectionRunDispatcherDependencies,
  metadata: Readonly<Record<string, string>> | undefined,
  persisted: Extract<PersistedProjectionRun, { readonly publish: true }>
): Promise<ProjectionRunDispatchResult> {
  // Keep the run queued on uncertain publication; the caller retries the same identity.
  const [job] = await dependencies.queues.projections.enqueue({
    projectId: dependencies.id,
    jobs: [
      {
        id: persisted.run.id,
        type: "projection.run.requested",
        payload: { runId: persisted.run.id },
        ...(metadata === undefined ? {} : { metadata }),
      },
    ],
  })
  if (!job || job.id !== persisted.run.id) {
    throw new ProjectionRunError(
      `[Sixb] Queue did not acknowledge Projection run '${persisted.run.id}'.`
    )
  }
  return {
    projectionId: persisted.run.identity.projectionId,
    runId: persisted.run.id,
    queuedAt: persisted.queuedAt.toISOString(),
    ...(job?.id ? { jobId: job.id } : {}),
    created: persisted.created,
  }
}

async function assertExistingRun(
  storage: Storage,
  run: ProjectionRunRecord,
  identity: ProjectionRunRecord["identity"]
): Promise<void> {
  assertProjectionRunIdentityMatches(run, identity)
  await assertProjectionRunDurableExecution({
    executions: storage.executions,
    projectId: run.projectId,
    executionId: run.executionId,
    runId: run.id,
    projectionId: run.identity.projectionId,
    datasetId: run.identity.datasetVersion.datasetId,
    datasetVersionId: run.identity.datasetVersion.versionId,
  })
}

async function resolveProducerExecution(
  storage: Storage,
  projectId: string,
  producer: DatasetProducer | undefined
): Promise<ExecutionRecord | null> {
  if (producer?.kind === "ingest") {
    return producer.id ? storage.executions.getById({ projectId, id: producer.id }) : null
  }
  if (!producer?.runId) return null
  if (producer.kind === "sync") {
    const run = await storage.syncRuns?.getById({ projectId, id: producer.runId })
    if (!run) return null
    assertProducerId(producer, run.syncId)
    return requireProducerExecution({
      executions: storage.executions,
      projectId,
      executionId: run.executionId,
      primitive: { kind: "sync", id: run.syncId, runId: run.id },
    })
  }

  const run = await storage.pipelineRuns?.getById({ projectId, id: producer.runId })
  if (!run) return null
  assertProducerId(producer, run.pipelineId)
  return requireProducerExecution({
    executions: storage.executions,
    projectId,
    executionId: run.executionId,
    primitive: { kind: "pipeline", id: run.pipelineId, runId: run.id },
  })
}

async function requireProducerExecution(input: {
  readonly executions: Storage["executions"]
  readonly projectId: string
  readonly executionId: string
  readonly primitive:
    | { readonly kind: "sync"; readonly id: string; readonly runId: string }
    | { readonly kind: "pipeline"; readonly id: string; readonly runId: string }
}): Promise<ExecutionRecord> {
  const execution = await findPrimitiveRunExecution({
    executions: input.executions,
    projectId: input.projectId,
    executionId: input.executionId,
    primitive: input.primitive,
    sourceTypes: ["execution", "schedule", "event", "datasetVersion"],
  })
  if (execution) return execution
  throw new ProjectionValidationError(
    `[Sixb] Dataset producer run '${input.primitive.runId}' references an invalid execution.`
  )
}

function assertProducerId(producer: DatasetProducer, runOwnerId: string): void {
  if (producer.id === undefined || producer.id === runOwnerId) return
  throw new ProjectionValidationError(
    `[Sixb] Dataset producer '${producer.kind}:${producer.id}' does not match run '${producer.runId}'.`
  )
}

function requireProjectionRunStorage(storage: Storage): NonNullable<Storage["projectionRuns"]> {
  if (storage.projectionRuns) return storage.projectionRuns
  throw new ProjectionValidationError("[Sixb] Projection run storage is not configured.")
}

function queueProjectionRun(
  storage: NonNullable<Storage["projectionRuns"]>,
  input: {
    readonly id: string
    readonly projectId: string
    readonly executionId: string
    readonly identity: ProjectionRunRecord["identity"]
    readonly projection: ProjectionDefinition
    readonly queuedAt: Date
  }
): Promise<ProjectionRunRecord> {
  const common = {
    id: input.id,
    projectId: input.projectId,
    executionId: input.executionId,
    queuedAt: input.queuedAt,
  }
  switch (input.projection._tag) {
    case "ObjectProjectionDefinition":
      if (input.identity.projectionKind !== "object") {
        throw invalidProjectionDefinition(input.id)
      }
      return storage.queue({
        ...common,
        identity: input.identity,
        target: { objectTypeId: input.projection.objectTypeId },
      })
    case "LinkProjectionDefinition":
      if (input.identity.projectionKind !== "link") {
        throw invalidProjectionDefinition(input.id)
      }
      return storage.queue({
        ...common,
        identity: input.identity,
        target: {
          sourceObjectTypeId: input.projection.sourceObjectTypeId,
          targetObjectTypeId: input.projection.targetObjectTypeId,
        },
      })
    case "TelemetryProjectionDefinition":
      if (input.identity.projectionKind !== "telemetry") {
        throw invalidProjectionDefinition(input.id)
      }
      return storage.queue({
        ...common,
        identity: input.identity,
        target: { objectTypeId: input.projection.objectTypeId },
        fixedBatchSize: telemetryProjectionBatchRowCount(input.projection),
      })
  }
}

function telemetryProjectionBatchRowCount(
  projection: Extract<ProjectionDefinition, { readonly _tag: "TelemetryProjectionDefinition" }>
): number {
  const mappedPropertyCount = Object.keys(projection.properties).length
  if (mappedPropertyCount === 0) throw invalidProjectionDefinition(projection.id)
  return Math.max(1, Math.floor(PROJECTION_TELEMETRY_BATCH_SIZE / mappedPropertyCount))
}

function requeueProjectionRun(
  storage: NonNullable<Storage["projectionRuns"]>,
  run: ProjectionRunRecord,
  queuedAt: Date
): Promise<ProjectionRunRecord> {
  const common = {
    id: run.id,
    projectId: run.projectId,
    executionId: run.executionId,
    queuedAt,
  }
  switch (run.identity.projectionKind) {
    case "object": {
      if (!("objectTypeId" in run.target)) throw invalidProjectionDefinition(run.id)
      return storage.queue({ ...common, identity: run.identity, target: run.target })
    }
    case "link": {
      if (!("sourceObjectTypeId" in run.target)) throw invalidProjectionDefinition(run.id)
      return storage.queue({ ...common, identity: run.identity, target: run.target })
    }
    case "telemetry": {
      if (!("objectTypeId" in run.target) || !run.telemetryCheckpoint) {
        throw invalidProjectionDefinition(run.id)
      }
      return storage.queue({
        ...common,
        identity: run.identity,
        target: run.target,
        fixedBatchSize: run.telemetryCheckpoint.fixedBatchSize,
      })
    }
  }
}

function invalidProjectionDefinition(runId: string): ProjectionValidationError {
  return new ProjectionValidationError(
    `[Sixb] Projection run '${runId}' has inconsistent definition metadata.`
  )
}

function existingResult(run: ProjectionRunRecord): ProjectionRunDispatchResult {
  return {
    projectionId: run.identity.projectionId,
    runId: run.id,
    queuedAt: run.queuedAt.toISOString(),
    created: false,
  }
}

function assertDispatchInput(input: ProjectionRunDispatchInput): void {
  for (const [field, value] of [
    ["projectionId", input.projectionId],
    ["datasetId", input.datasetVersion.datasetId],
    ["versionId", input.datasetVersion.versionId],
  ] as const) {
    if (!value.trim())
      throw new ProjectionValidationError(`[Sixb] Projection ${field} is required.`)
  }
  const timestamp = Date.parse(input.datasetVersion.createdAt)
  if (
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString() !== input.datasetVersion.createdAt
  ) {
    throw new ProjectionValidationError("[Sixb] Projection dataset version timestamp is invalid.")
  }
}
