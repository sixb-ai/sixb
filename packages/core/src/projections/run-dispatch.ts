import { randomUUID } from "node:crypto"
import type { RunDispatcher } from "../execution/dispatch"
import { createPrimitiveExecutionRecord } from "../execution/durable"
import type { DatasetProducer, LakeStorage } from "../lake-storage"
import { wasCancelledByRequest } from "../runs/cancel"
import type { SixbDefinitions } from "../runtime/definitions"
import type { ExecutionRecord, ProjectionRunRecord, Storage } from "../storage"
import { ProjectionRunError } from "../storage"
import { findPrimitiveRunExecution } from "../storage/executions/run-link"
import type { OntologySourceRecord } from "../storage/ontology"
import {
  assertProjectionRunDurableExecution,
  assertProjectionRunIdentityMatches,
} from "../storage/projection-runs/provider"
import { runAdmissionTransaction } from "../workers/run-admission"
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
  /**
   * Runs the version again when its run ended and the projection's source does not hold it: the run
   * failed, or a run of another definition came after it. For a start of the project, which asks
   * once. A repeated notice of a version leaves it out, so that a run that fails for a lasting
   * reason does not start over again and again.
   */
  readonly restart?: boolean
  /**
   * Runs the version again because someone asked, whether its run failed or was cancelled, by a
   * person included.
   */
  readonly retry?: boolean
}

export interface ProjectionRunDispatchResult {
  readonly projectionId: string
  readonly runId: string
  readonly queuedAt: string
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
}

interface PersistedProjectionRun {
  readonly run: ProjectionRunRecord
  readonly created: boolean
}

/**
 * Core-owned durable dispatch boundary for immutable dataset-version materialization. It only
 * persists the run: a projection worker claims it from the run table.
 */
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

    // Most dispatches repeat an admitted one: the live commit event and the reconciler both
    // dispatch each version. Only admitProjectionRun creates a run, once the lake confirms its
    // version, and the run id hashes that version's dataset, id and creation time. An existing run
    // therefore needs no lake read.
    const again = input.restart || input.retry
    const { existing, nextRunId } = await this.findRun(identity, again ?? false)
    if (existing) await assertExistingRun(this.dependencies.storage, existing, identity)
    if (existing && !(again && hasEnded(existing))) {
      return dispatchResult({ run: existing, created: false })
    }

    // Read after the run: what it left when it ended is there.
    const source = await this.dependencies.storage.ontology.sources.getActive({
      projectId: this.dependencies.id,
      source: { projectionId: input.projectionId },
    })
    if (existing && !(input.retry ? mayRetry(existing) : mayRunAgain(existing, source))) {
      return dispatchResult({ run: existing, created: false })
    }

    // The objects already hold what this run would apply. A branch's storage is a copy of
    // production's, its applied sources included, and the run that applied them may not be.
    if (source && holdsWhole(source, identity)) {
      return {
        projectionId: input.projectionId,
        runId: source.projectionRunId,
        queuedAt: source.createdAt,
        created: false,
      }
    }

    return dispatchResult(
      await admitProjectionRun(this.dependencies, input, { runId: nextRunId, identity, projection })
    )
  }

  /** The run of this identity: its first, or with `last` its latest, and the id of the next one. */
  private async findRun(
    identity: ProjectionRunRecord["identity"],
    last: boolean
  ): Promise<{ readonly existing: ProjectionRunRecord | null; readonly nextRunId: string }> {
    const projectId = this.dependencies.id
    const projectionRuns = requireProjectionRunStorage(this.dependencies.storage)
    let existing: ProjectionRunRecord | null = null

    for (let number = 1; ; number++) {
      const id = createProjectionRunId(projectId, identity, number)
      const run = await projectionRuns.getById({ projectId, id })
      if (!run) {
        if (await this.isSpent(id)) continue
        return { existing, nextRunId: id }
      }
      if (!last || !hasEnded(run)) return { existing: run, nextRunId: id }
      existing = run
    }
  }

  /**
   * Whether a run that is not here ended under this id. A branch's copy holds the commits of
   * production's runs, not the runs: another one under the same id would find its work done, by an
   * execution that isn't its own. One production had not finished is not spent, and goes on.
   */
  private async isSpent(projectionRunId: string): Promise<boolean> {
    const last = await this.dependencies.storage.ontology.commits.getByOrigin({
      projectId: this.dependencies.id,
      origin: { kind: "projection", projectionRunId },
    })
    return last !== null
  }
}

function hasEnded(run: ProjectionRunRecord): boolean {
  return run.status !== "queued" && run.status !== "running"
}

/**
 * Whether a run that ended may be followed by another of the same identity, given what the source
 * holds since. One that succeeded is followed only where a run of another definition came after it,
 * finished or not: code rolled back asks for what it had applied before. One that someone cancelled
 * is not, or a restart would undo that, nor is a superseded one: a later version replaces either.
 */
function mayRunAgain(run: ProjectionRunRecord, source: OntologySourceRecord | null): boolean {
  if (run.identity.protocol !== "replacement") return false
  if (run.status === "failed") return true
  if (run.status === "cancelled") return !wasCancelledByRequest(run)
  if (run.status !== "succeeded" || !source) return false

  return (
    source.applying !== null ||
    source.datasetVersion.versionId === run.identity.datasetVersion.versionId
  )
}

/** Whether someone may ask for a run again: it ended without all it was for. */
export function mayRetry(run: ProjectionRunRecord): boolean {
  return run.status === "failed" || run.status === "cancelled"
}

/** Whether the source holds this very version, under this very definition, and nothing else. */
function holdsWhole(
  source: OntologySourceRecord,
  identity: ProjectionRunRecord["identity"]
): boolean {
  return (
    !source.applying &&
    source.datasetVersion.datasetId === identity.datasetVersion.datasetId &&
    source.datasetVersion.versionId === identity.datasetVersion.versionId &&
    source.ontologyRevision === identity.ontologyRevision &&
    source.projectionRevision === identity.projectionRevision &&
    source.ownershipHash === identity.ownershipHash
  )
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
          return { run: raced, created: false }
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
        return { run, created: true }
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
    return { run: raced, created: false }
  }
}

async function assertExistingRun(
  storage: Pick<Storage, "executions">,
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
  storage: Pick<Storage, "executions" | "syncRuns" | "pipelineRuns">,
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
    return findProducerExecution({
      executions: storage.executions,
      projectId,
      executionId: run.executionId,
      primitive: { kind: "sync", id: run.syncId, runId: run.id },
    })
  }

  const run = await storage.pipelineRuns?.getById({ projectId, id: producer.runId })
  if (!run) return null
  assertProducerId(producer, run.pipelineId)
  return findProducerExecution({
    executions: storage.executions,
    projectId,
    executionId: run.executionId,
    primitive: { kind: "pipeline", id: run.pipelineId, runId: run.id },
  })
}

/**
 * The execution behind the producer's run, or null for a run a branch's copy brought: it keeps a
 * sync's last run, for where it stopped reading, and what ran it stayed in production.
 */
async function findProducerExecution(input: {
  readonly executions: Storage["executions"]
  readonly projectId: string
  readonly executionId: string
  readonly primitive:
    | { readonly kind: "sync"; readonly id: string; readonly runId: string }
    | { readonly kind: "pipeline"; readonly id: string; readonly runId: string }
}): Promise<ExecutionRecord | null> {
  const { executions, projectId, executionId } = input
  const execution = await findPrimitiveRunExecution({
    executions,
    projectId,
    executionId,
    primitive: input.primitive,
    sourceTypes: ["execution", "schedule", "event", "datasetVersion"],
  })
  if (execution) return execution
  if (isCopied(await executions.getById({ projectId, id: executionId }))) return null

  throw new ProjectionValidationError(
    `[Sixb] Dataset producer run '${input.primitive.runId}' references an invalid execution.`
  )
}

/** The execution a branch's copy gives what it brings (`Storage.branches`). */
function isCopied(execution: ExecutionRecord | null): boolean {
  return (
    execution?.executor.type === "kernel" &&
    execution.executor.operation.type === "storage.createBranch"
  )
}

function assertProducerId(producer: DatasetProducer, runOwnerId: string): void {
  if (producer.id === undefined || producer.id === runOwnerId) return
  throw new ProjectionValidationError(
    `[Sixb] Dataset producer '${producer.kind}:${producer.id}' does not match run '${producer.runId}'.`
  )
}

function requireProjectionRunStorage(
  storage: Pick<Storage, "projectionRuns">
): NonNullable<Storage["projectionRuns"]> {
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

function invalidProjectionDefinition(runId: string): ProjectionValidationError {
  return new ProjectionValidationError(
    `[Sixb] Projection run '${runId}' has inconsistent definition metadata.`
  )
}

function dispatchResult({ run, created }: PersistedProjectionRun): ProjectionRunDispatchResult {
  return {
    projectionId: run.identity.projectionId,
    runId: run.id,
    queuedAt: run.queuedAt.toISOString(),
    created,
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
