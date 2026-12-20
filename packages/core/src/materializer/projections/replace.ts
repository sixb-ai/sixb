import { assertPinnedDatasetWatermark } from "../../materialization/dataset-watermark"
import {
  MaterializationConflictError,
  MaterializationValidationError,
} from "../../materialization/errors"
import type {
  PinnedDatasetVersion,
  ProjectionCommitResult,
  ProjectionExecution,
  ProjectionMaterializationIdentity,
  ProjectionSourceBase,
  ProjectionSourceDeletion,
  ProjectionSourceEntry,
  ProjectionSourceRef,
  ProjectionSourceReplacement,
} from "../../materialization/model"
import type { ProjectionRegistry } from "../../projections/registry"
import { mayReadChanges } from "../../projections/revision"
import type { OntologyCommitRecord, OntologySourceRecord } from "../../storage/ontology"
import type { MaterializerContext, MaterializerTransaction } from "../context"
import { withSerializationRetry } from "../execution/commit-lifecycle"
import { lockProjectionRunForMaterialization } from "../execution/run-correlation"
import {
  assertMaterializerRunExecution,
  assertTrustedPrimitiveMutationExecution,
  ensureMaterializerExecution,
  type MaterializerExecution,
  prepareMaterializerExecution,
} from "../execution/scope"
import type { MaterializerCommand } from "../materializer"
import {
  type CommitIdentity,
  createCommitIdentity,
  createProjectionIdempotencyKey,
} from "../shared/identity"
import {
  normalizePinnedDatasetVersion,
  normalizeProjectionExecution,
  normalizeProjectionSourceRef,
  normalizeSourceReadAt,
} from "../shared/normalize"
import { createProjectionRunMaterializationIdentity } from "../shared/projection-run"
import { SourceReading } from "./source-entries"
import { ProjectionSourceRun } from "./source-run"

type ResolvedSourceProjection = ReturnType<ProjectionRegistry["resolveSource"]>

export interface PreparedProjectionReplacement {
  readonly source: ProjectionSourceRef
  readonly datasetVersion: PinnedDatasetVersion
  readonly execution: ProjectionExecution
  readonly entries: AsyncIterable<ProjectionSourceEntry | ProjectionSourceDeletion>
  readonly base?: ProjectionSourceBase
  /**
   * Set when the projection removes what its dataset misses and its source read time is known:
   * an object an edit created before it, which the dataset does not hold, is withdrawn.
   */
  readonly withdrawCreatesBefore?: string
  readonly signal?: AbortSignal
  readonly resolved: ResolvedSourceProjection
  readonly projectionKind: "object" | "link"
  readonly runIdentity: Extract<
    ProjectionMaterializationIdentity,
    { readonly protocol: "replacement" }
  >
  readonly identity: CommitIdentity
  readonly scopeExecution: MaterializerExecution
  readonly onCommit?: (commit: ProjectionCommitResult) => void
}

/**
 * Brings a source to one dataset version, in as many commits as its changes ask for.
 *
 * Each commit applies a chunk of roots whole: their objects, links and events. Others see the
 * version come in chunk by chunk, and a run that stops leaves what it applied. Nothing says where
 * it stopped, because nothing needs to: the next attempt reads the version again and skips every
 * root that already is what the version says. See README.md.
 */
export async function replaceProjection(
  context: MaterializerContext,
  raw: MaterializerCommand<ProjectionSourceReplacement>
): Promise<ProjectionCommitResult> {
  const command = prepareProjectionReplacement(context, raw)
  const replay = await admitProjectionExecution(context, command)
  if (replay) return replay

  const { sources, commits } = context.storage.ontology
  const { source, execution } = command
  const active = await sources.getActive({ projectId: context.projectId, source })
  validateProjectionWatermark(active, command.datasetVersion)
  validateBase(active, command)

  const earlier = await commits.list({
    projectId: context.projectId,
    run: { kind: "projection", id: execution.projectionRunId },
    order: "desc",
    limit: 1,
  })
  const reading = await SourceReading.open(context, command, {
    changesOnly: command.base !== undefined,
    sourceExists: active !== null,
  })
  try {
    const run = new ProjectionSourceRun(context, command, {
      reading,
      active,
      nextOrdinal: nextBatchOrdinal(earlier.commits[0]),
      fence: (storage) => assertProjectionExecution(storage, context.projectId, command),
    })
    return await run.apply()
  } finally {
    reading.close()
  }
}

function nextBatchOrdinal(last: OntologyCommitRecord | undefined): number {
  return last?.origin.kind === "projection" ? (last.origin.batchOrdinal ?? -1) + 1 : 0
}

function prepareProjectionReplacement(
  context: Pick<MaterializerContext, "projectId" | "projectionRegistry">,
  raw: MaterializerCommand<ProjectionSourceReplacement>
): PreparedProjectionReplacement {
  const source = normalizeProjectionSourceRef(raw.input.source)
  const datasetVersion = normalizePinnedDatasetVersion(raw.input.datasetVersion)
  const execution = normalizeProjectionExecution(raw.input.execution)
  const resolved = context.projectionRegistry.resolveSource(source.projectionId)
  validateProjectionDataset(resolved, datasetVersion)

  const projectionKind = sourceProjectionKind(resolved)
  const runIdentity = createProjectionRunMaterializationIdentity({
    resolved,
    datasetVersion,
  })
  const identity = createCommitIdentity({
    projectId: context.projectId,
    idempotencyKey: createProjectionIdempotencyKey(execution.projectionRunId),
    normalizedCallerIntent: { source, datasetVersion },
  })
  const withdrawCreatesBefore = missingRemovalReadAt(resolved, raw.input.sourceReadAt)
  return {
    source,
    datasetVersion,
    execution,
    entries: raw.input.entries,
    ...(raw.input.base ? { base: Object.freeze({ ...raw.input.base }) } : {}),
    ...(withdrawCreatesBefore ? { withdrawCreatesBefore } : {}),
    resolved,
    projectionKind,
    runIdentity,
    identity,
    scopeExecution: prepareMaterializerExecution(context.projectId, raw.scope),
    ...(raw.input.onCommit ? { onCommit: raw.input.onCommit } : {}),
    ...(raw.input.signal ? { signal: raw.input.signal } : {}),
  }
}

/**
 * A read time matters only to a projection that removes what its dataset misses. An unknown one
 * withdraws nothing: the projection keeps what edits created, as it does without the policy.
 */
function missingRemovalReadAt(
  resolved: ResolvedSourceProjection,
  sourceReadAt: string | undefined
): string | undefined {
  if (sourceReadAt === undefined) return undefined
  if (resolved.definition._tag !== "ObjectProjectionDefinition") return undefined
  if (resolved.definition.missing !== "remove") return undefined

  return normalizeSourceReadAt(sourceReadAt)
}

function validateProjectionDataset(
  resolved: ResolvedSourceProjection,
  datasetVersion: PinnedDatasetVersion
): void {
  if (datasetVersion.datasetId === resolved.datasetId) return
  throw new MaterializationValidationError(
    `Projection '${resolved.projectionId}' requires dataset '${resolved.datasetId}'.`
  )
}

function sourceProjectionKind(resolved: ResolvedSourceProjection): "object" | "link" {
  if (resolved.definition._tag === "ObjectProjectionDefinition") return "object"
  return "link"
}

async function assertProjectionExecution(
  storage: MaterializerTransaction,
  projectId: string,
  command: PreparedProjectionReplacement,
  options: { readonly capabilityErrorMessage?: string } = {}
): Promise<void> {
  assertTrustedPrimitiveMutationExecution(command.scopeExecution, {
    kind: "projection",
    id: command.source.projectionId,
    runId: command.execution.projectionRunId,
  })
  const locked = await lockProjectionRunForMaterialization(storage, {
    projectId,
    projectionRunId: command.execution.projectionRunId,
    executionToken: command.execution.executionToken,
    identity: command.runIdentity,
    resolved: command.resolved,
    ...options,
  })
  assertMaterializerRunExecution(
    command.scopeExecution,
    locked.run.executionId,
    `Projection run '${locked.run.id}'`
  )
}

async function admitProjectionExecution(
  context: MaterializerContext,
  command: PreparedProjectionReplacement
): Promise<ProjectionCommitResult | null> {
  return withSerializationRetry(context, () =>
    context.storage.transaction(
      async (storage) => {
        await ensureMaterializerExecution(storage.executions, command.scopeExecution)
        await assertProjectionExecution(storage, context.projectId, command, {
          capabilityErrorMessage:
            "Storage does not provide projection run capabilities required by source replacement.",
        })
        const commit = await storage.ontology.commits.getByOrigin({
          projectId: context.projectId,
          origin: { kind: "projection", projectionRunId: command.execution.projectionRunId },
        })
        return commit ? projectionReplayResult(commit, command) : null
      },
      { isolation: "readCommitted" }
    )
  )
}

function projectionReplayResult(
  commit: OntologyCommitRecord,
  command: PreparedProjectionReplacement
): ProjectionCommitResult {
  if (
    commit.executionId !== command.scopeExecution.executionId ||
    commit.requestHash !== command.identity.requestHash ||
    commit.result.kind !== "projection"
  ) {
    throw new MaterializationConflictError(
      "run-correlation",
      `Projection commit '${commit.id}' belongs to a different logical run.`
    )
  }
  return { ...structuredClone(commit.result), created: false }
}

function validateProjectionWatermark(
  active: OntologySourceRecord | null,
  next: PinnedDatasetVersion
): void {
  // A source no run has finished holds no version to compare with.
  if (!active || active.applying?.first) return
  assertPinnedDatasetWatermark(active.datasetVersion, next, "Projection replacement")
}

/** Changes apply only on the source they were read against. */
function validateBase(
  active: OntologySourceRecord | null,
  command: PreparedProjectionReplacement
): void {
  if (!command.base) return
  if (
    active?.lastCommitId === command.base.lastCommitId &&
    mayReadChanges(active, {
      id: command.execution.projectionRunId,
      datasetId: command.datasetVersion.datasetId,
      resolved: command.resolved,
    })
  ) {
    return
  }

  throw new MaterializationConflictError(
    "source-materialization",
    "The source changed since the dataset's changes were read against it."
  )
}
