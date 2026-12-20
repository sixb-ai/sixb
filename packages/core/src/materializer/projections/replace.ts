import { assertPinnedDatasetWatermark } from "../../materialization/dataset-watermark"
import {
  MaterializationConflictError,
  MaterializationValidationError,
} from "../../materialization/errors"
import type {
  OntologyMaterializationOrigin,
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
import { assertsLikeSource } from "../../projections/revision"
import type {
  AdoptedSourceMaterialization,
  MaterializationPlanHeader,
  OntologyCommitRecord,
  OntologyCommitWrite,
  OntologyMaterializationStorage,
  OntologySourceRecord,
  OntologyStorage,
  OpenReplacementPlanInput,
  ReplacementPlanRef,
  ReplacementPlanStatus,
} from "../../storage/ontology"
import type { MaterializerContext, MaterializerStorage } from "../context"
import { replayCommitRecord, withSerializationRetry } from "../execution/commit-lifecycle"
import { replacementTypeLocks } from "../execution/commit-locks"
import { lockProjectionRunForMaterialization } from "../execution/run-correlation"
import {
  assertMaterializerRunExecution,
  assertTrustedPrimitiveMutationExecution,
  ensureMaterializerExecution,
  type MaterializerExecution,
  prepareMaterializerExecution,
} from "../execution/scope"
import { applyStagedWork } from "../execution/work-executor"
import type { MaterializerCommand } from "../materializer"
import { throwIfAborted } from "../shared/abort"
import {
  type CommitIdentity,
  createCommitIdentity,
  createProjectionIdempotencyKey,
  type TimedCommitIdentity,
  timestampCommitIdentity,
} from "../shared/identity"
import {
  normalizePinnedDatasetVersion,
  normalizeProjectionExecution,
  normalizeProjectionSourceRef,
  normalizeSourceReadAt,
} from "../shared/normalize"
import { createProjectionRunMaterializationIdentity } from "../shared/projection-run"
import { createProjectionEntryValidator } from "./entry-validator"
import { type ProjectionReplacementPlanInput, planProjectionReplacement } from "./replacement-plan"
import {
  type StagedProjectionMaterialization,
  stageProjectionMaterialization,
} from "./source-materialization"

type ResolvedSourceProjection = ReturnType<ProjectionRegistry["resolveSource"]>

interface PreparedProjectionReplacement {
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
  readonly runIdentity: ProjectionMaterializationIdentity
  readonly identity: CommitIdentity
  readonly scopeExecution: MaterializerExecution
}

interface ProjectionCandidate {
  readonly materializationId: string
  readonly createdAt: string
  /** The source the candidate is a delta of. */
  readonly base?: ProjectionSourceBase
  /** The entries are a read of the whole version, compared with `base`; see `wholeVersionBase`. */
  readonly wholeVersion: boolean
  /** Set when a redelivery adopted the candidate a previous execution of this run staged. */
  readonly adopted?: AdoptedSourceMaterialization
  readonly expectedSource: {
    readonly source: ProjectionSourceRef
    readonly activeMaterializationId: string | null
    readonly lastCommitId: string | null
  }
}

interface ReadyProjectionReplacement extends ProjectionCandidate {
  readonly staged: StagedProjectionMaterialization
  readonly identity: TimedCommitIdentity
}

export async function replaceProjection(
  context: MaterializerContext,
  raw: MaterializerCommand<ProjectionSourceReplacement>
): Promise<ProjectionCommitResult> {
  const command = prepareProjectionReplacement(context, raw)
  const replay = await admitProjectionExecution(context, command)
  if (replay) return replay

  // A failed attempt leaves its candidate to the run: a redelivery adopts it, and the run's
  // terminal transition (`finishRun`) abandons it.
  const candidate = await prepareProjectionCandidate(context, command)
  const ready = await stageProjectionCandidate(context, command, candidate)
  return commitProjectionCandidate(context, command, ready)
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
    idempotencyKey: createProjectionIdempotencyKey(runIdentity),
    normalizedCallerIntent: { source, datasetVersion },
  })
  const withdrawCreatesBefore = missingRemovalReadAt(resolved, raw.input.sourceReadAt)
  const command = {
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
  }
  if (raw.input.signal === undefined) return command
  return { ...command, signal: raw.input.signal }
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
  storage: MaterializerStorage,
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
        const commit = await replayCommitRecord(
          context,
          command.identity,
          command.scopeExecution.executionId,
          storage
        )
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
    commit.origin.kind !== "projection" ||
    commit.origin.projectionRunId !== command.execution.projectionRunId ||
    commit.result.kind !== "projection"
  ) {
    throw new MaterializationConflictError(
      "run-correlation",
      `Projection commit '${commit.id}' belongs to a different logical run.`
    )
  }
  return { ...structuredClone(commit.result), created: false }
}

async function prepareProjectionCandidate(
  context: MaterializerContext,
  command: PreparedProjectionReplacement
): Promise<ProjectionCandidate> {
  const adopted = await context.storage.ontology.sources.adopt({
    projectId: context.projectId,
    source: command.source,
    execution: command.execution,
    adoptedAt: context.clock().toISOString(),
  })
  const active = await context.storage.ontology.sources.getActive({
    projectId: context.projectId,
    source: command.source,
  })
  validateProjectionWatermark(active, command.datasetVersion)
  const base = command.base ?? wholeVersionBase(active, command)
  const delta = { ...(base ? { base } : {}), wholeVersion: !command.base && base !== undefined }
  assertDeltaBase(active, command, delta)
  const expectedSource = {
    source: command.source,
    activeMaterializationId: active?.materializationId ?? null,
    lastCommitId: active?.lastCommitId ?? null,
  }
  if (adopted && sameSourceBase(adopted.record, delta)) {
    return {
      materializationId: adopted.record.materializationId,
      createdAt: adopted.record.createdAt,
      ...delta,
      adopted,
      expectedSource,
    }
  }
  if (adopted) {
    // Staged against another delta base (the active source moved), or from another kind of read
    // (its changes, or the whole version): its roots answer a different question.
    await context.storage.ontology.sources.abandon({
      kind: "candidate",
      projectId: context.projectId,
      source: command.source,
      materializationId: adopted.record.materializationId,
      execution: command.execution,
      abandonedAt: context.clock().toISOString(),
    })
  }
  return {
    materializationId: context.materializationId(),
    createdAt: context.clock().toISOString(),
    ...delta,
    expectedSource,
  }
}

/**
 * A read of the whole version is staged as a delta of the active source when both describe the
 * same roots: the same dataset, kind and ownership. Only the roots whose assertions changed are
 * written then, and the live roots the read did not see are deleted. Otherwise it replaces the
 * source whole.
 */
function wholeVersionBase(
  active: OntologySourceRecord | null,
  command: PreparedProjectionReplacement
): ProjectionSourceBase | undefined {
  if (
    !active?.lastCommitId ||
    active.datasetVersion.datasetId !== command.datasetVersion.datasetId ||
    active.projectionKind !== command.projectionKind ||
    active.ownershipHash !== command.resolved.ownershipHash
  )
    return undefined
  return { materializationId: active.materializationId, lastCommitId: active.lastCommitId }
}

async function stageProjectionCandidate(
  context: MaterializerContext,
  command: PreparedProjectionReplacement,
  candidate: ProjectionCandidate
): Promise<ReadyProjectionReplacement> {
  const staged = await stageOrReuseCandidate(context, command, candidate)
  return {
    ...candidate,
    staged,
    // Commit time starts only after the source candidate is sealed ready.
    identity: timestampCommitIdentity(command.identity, context.clock()),
  }
}

async function stageOrReuseCandidate(
  context: MaterializerContext,
  command: PreparedProjectionReplacement,
  candidate: ProjectionCandidate
): Promise<StagedProjectionMaterialization> {
  const adopted = candidate.adopted?.record
  if (adopted?.status === "ready" && adopted.rootCount !== null) {
    // The entries are left unread: the pinned version and definition that produced this candidate
    // are the ones this run is bound to.
    return { rootCount: adopted.rootCount, assertionCount: adopted.assertionCount ?? 0 }
  }
  const input = {
    source: command.source,
    materializationId: candidate.materializationId,
    execution: command.execution,
    projectionKind: command.projectionKind,
    datasetVersion: command.datasetVersion,
    ontologyRevision: command.resolved.ontologyRevision,
    projectionRevision: command.resolved.projectionRevision,
    ownershipHash: command.resolved.ownershipHash,
    assertionRevision: command.resolved.assertionRevision,
    createdAt: candidate.createdAt,
    entries: command.entries,
    ...(candidate.base ? { base: candidate.base } : {}),
    ...(candidate.wholeVersion ? { wholeVersion: true } : {}),
    resumeStagingOrdinal: candidate.adopted?.resumeStagingOrdinal ?? 0,
    validateEntry: createProjectionEntryValidator(context.ontology, command.resolved),
  }
  return stageCandidateEntries(context, input, command.signal)
}

async function stageCandidateEntries(
  context: MaterializerContext,
  input: Parameters<typeof stageProjectionMaterialization>[1],
  signal: AbortSignal | undefined
): Promise<StagedProjectionMaterialization> {
  if (signal === undefined) return stageProjectionMaterialization(context, input)
  return stageProjectionMaterialization(context, { ...input, signal })
}

/**
 * Rounds of planning a commit tolerates before it gives the delivery back: each round plans again
 * only what changed under the previous one, and the next delivery resumes the same plan. A commit
 * whose refresh finds few stale identities plans them in its own transaction instead, so a round
 * ends with a commit unless writes keep changing many of the plan's inputs.
 */
const MAX_PLAN_ROUNDS = 3

async function commitProjectionCandidate(
  context: MaterializerContext,
  command: PreparedProjectionReplacement,
  ready: ReadyProjectionReplacement
): Promise<ProjectionCommitResult> {
  const plans = context.storage.ontology.replacementPlans
  const plan: ReplacementPlanRef = {
    projectId: context.projectId,
    source: command.source,
    materializationId: ready.materializationId,
    execution: command.execution,
  }
  // A resumed plan keeps the commit time it was opened with, since its planned rows and events
  // carry that time; its session begins with the commit at exactly that time.
  const { committedAt } = await plans.open({
    ...plan,
    commit: projectionCommit(context.projectId, command, ready.identity),
    ...createdObjectsToPlan(command),
  })
  const commit = projectionCommit(context.projectId, command, { ...ready.identity, committedAt })
  for (let round = 1; ; round += 1) {
    await planProjectionReplacement(context, plans, plan, planInput(command, commit))
    const attempt = await withSerializationRetry(context, () =>
      context.storage.transaction(
        (storage) => executeProjectionTransaction(context, storage, command, ready, commit, plan),
        { isolation: "readCommitted" }
      )
    )
    if (attempt.kind === "committed") return attempt.result
    if (round === MAX_PLAN_ROUNDS) {
      throw new MaterializationConflictError(
        "effective-state",
        `Projection '${command.source.projectionId}' inputs kept changing while it was planned ` +
          `(${attempt.unplanned} changed during the last of ${MAX_PLAN_ROUNDS} rounds).`
      )
    }
  }
}

/**
 * One commit transaction. `stale` commits only the refresh: the identities whose inputs changed
 * since they were planned are unplanned, for the next round to plan again outside the transaction.
 */
type ProjectionCommitAttempt =
  | { readonly kind: "committed"; readonly result: ProjectionCommitResult }
  | { readonly kind: "stale"; readonly unplanned: number }

async function executeProjectionTransaction(
  context: MaterializerContext,
  storage: MaterializerStorage,
  command: PreparedProjectionReplacement,
  ready: ReadyProjectionReplacement,
  commit: OntologyCommitWrite,
  plan: ReplacementPlanRef
): Promise<ProjectionCommitAttempt> {
  await ensureMaterializerExecution(storage.executions, command.scopeExecution)
  await assertProjectionExecution(storage, context.projectId, command)

  const header = projectionHeader(command, ready, commit)
  await storage.ontology.materializations.lock({
    header,
    types: replacementTypeLocks(context.ontology, command.resolved.definition),
    alone: true,
  })

  const replay = await replayCommitRecord(
    context,
    command.identity,
    command.scopeExecution.executionId,
    storage
  )
  if (replay) return { kind: "committed", result: projectionReplayResult(replay, command) }

  if (ready.base) {
    const active = await storage.ontology.sources.getActive({
      projectId: context.projectId,
      source: command.source,
    })
    validateProjectionWatermark(active, command.datasetVersion)
    assertDeltaBase(active, command, ready)
  }
  throwIfAborted(command.signal)
  const status = await refreshProjectionPlan(context, storage, command, commit, plan)
  if (!status.fresh) return { kind: "stale", unplanned: status.unplanned }
  const session = await storage.ontology.materializations.begin(header)
  const eventCount = await applyStagedWork(context, storage, session, {
    projection: true,
    ...(command.signal ? { signal: command.signal } : {}),
  })
  const result: ProjectionCommitResult = {
    kind: "projection",
    commitId: commit.id,
    created: true,
    eventCount,
    committedAt: commit.committedAt,
    counts: status.counts,
  }
  throwIfAborted(command.signal)
  return {
    kind: "committed",
    result: await finalizeProjectionMaterialization(
      storage,
      session,
      command,
      ready,
      commit,
      result
    ),
  }
}

function projectionHeader(
  command: PreparedProjectionReplacement,
  ready: ReadyProjectionReplacement,
  commit: OntologyCommitWrite
): MaterializationPlanHeader {
  return {
    commit,
    expected: {
      sources: [ready.expectedSource],
      objects: [],
      links: [],
      linkScopes: [],
      points: [],
    },
    plan: { source: command.source, materializationId: ready.materializationId },
  }
}

/**
 * Refreshes the plan within the commit transaction. When it finds no more stale identities than
 * the transaction may plan itself, they are planned here: the transaction runs alone on the types
 * the plan reads, so nothing changes them again before the commit and the second refresh finds the
 * plan fresh.
 */
async function refreshProjectionPlan(
  context: MaterializerContext,
  storage: MaterializerStorage,
  command: PreparedProjectionReplacement,
  commit: OntologyCommitWrite,
  plan: ReplacementPlanRef
): Promise<ReplacementPlanStatus> {
  const plans = storage.ontology.replacementPlans
  const status = await plans.refresh(plan)
  if (status.fresh || status.unplanned > context.batching.transactionReplanRows) return status
  await planProjectionReplacement(context, plans, plan, planInput(command, commit))
  return plans.refresh(plan)
}

async function finalizeProjectionMaterialization(
  storage: MaterializerStorage,
  session: Parameters<OntologyMaterializationStorage["finalize"]>[0]["session"],
  command: PreparedProjectionReplacement,
  ready: ReadyProjectionReplacement,
  commit: OntologyCommitWrite,
  result: ProjectionCommitResult
): Promise<ProjectionCommitResult> {
  const applied = await storage.ontology.materializations.finalize({
    session,
    finalization: {
      sourceActivations: [projectionActivation(command, ready, commit)],
      result,
    },
  })
  return applied.commit.result as ProjectionCommitResult
}

function projectionOrigin(command: PreparedProjectionReplacement): OntologyMaterializationOrigin {
  return {
    kind: "projection",
    projectionId: command.resolved.projectionId,
    projectionRunId: command.execution.projectionRunId,
    datasetId: command.datasetVersion.datasetId,
    datasetVersionId: command.datasetVersion.versionId,
  }
}

function projectionCommit(
  projectId: string,
  command: PreparedProjectionReplacement,
  identity: TimedCommitIdentity
): OntologyCommitWrite {
  return {
    projectId,
    id: identity.commitId,
    idempotencyKey: identity.idempotencyKey,
    requestHash: identity.requestHash,
    executionId: command.scopeExecution.executionId,
    origin: projectionOrigin(command),
    ontologyRevision: command.runIdentity.ontologyRevision,
    projectionRevision: command.runIdentity.projectionRevision,
    ownershipHash: command.runIdentity.ownershipHash,
    intent: { kind: "projection", source: command.source, datasetVersion: command.datasetVersion },
    committedAt: identity.committedAt,
  }
}

/** The objects edits created, which only a projection that withdraws them has to decide. */
function createdObjectsToPlan(
  command: PreparedProjectionReplacement
): Pick<OpenReplacementPlanInput, "createdObjects"> {
  const { definition } = command.resolved
  if (!command.withdrawCreatesBefore || definition._tag !== "ObjectProjectionDefinition") return {}

  return { createdObjects: { objectTypeId: definition.objectTypeId } }
}

function planInput(
  command: PreparedProjectionReplacement,
  commit: OntologyCommitWrite
): ProjectionReplacementPlanInput {
  const input = {
    projectionKind: command.projectionKind,
    commit,
    ...(command.withdrawCreatesBefore
      ? { withdrawCreatesBefore: command.withdrawCreatesBefore }
      : {}),
  }
  return command.signal === undefined ? input : { ...input, signal: command.signal }
}

function projectionActivation(
  command: PreparedProjectionReplacement,
  ready: ReadyProjectionReplacement,
  commit: OntologyCommitWrite
) {
  return {
    source: command.source,
    materializationId: ready.materializationId,
    execution: command.execution,
    projectionKind: command.projectionKind,
    protocol: "replacement" as const,
    datasetVersion: command.datasetVersion,
    projectionRevision: command.runIdentity.projectionRevision,
    ownershipHash: command.runIdentity.ownershipHash,
    ontologyRevision: command.runIdentity.ontologyRevision,
    expected: ready.expectedSource,
    lastCommitId: commit.id,
    updatedAt: commit.committedAt,
  }
}

function validateProjectionWatermark(
  active: Awaited<ReturnType<OntologyStorage["sources"]["getActive"]>>,
  next: PinnedDatasetVersion
): void {
  if (!active) return
  assertPinnedDatasetWatermark(active.datasetVersion, next, "Projection replacement")
}

function sameSourceBase(
  candidate: Pick<OntologySourceRecord, "base" | "wholeVersion">,
  delta: Pick<ProjectionCandidate, "base" | "wholeVersion">
): boolean {
  return (
    candidate.base?.materializationId === delta.base?.materializationId &&
    candidate.base?.lastCommitId === delta.base?.lastCommitId &&
    candidate.wholeVersion === delta.wholeVersion
  )
}

/**
 * A delta applies only on the source it was staged against. One read from the dataset's changes
 * also needs the definition to assert what that source's did; a read of the whole version
 * asserts everything again.
 */
function assertDeltaBase(
  active: OntologySourceRecord | null,
  command: PreparedProjectionReplacement,
  delta: Pick<ProjectionCandidate, "base" | "wholeVersion">
): void {
  if (
    delta.base &&
    (!active ||
      active.materializationId !== delta.base.materializationId ||
      active.lastCommitId !== delta.base.lastCommitId ||
      (!delta.wholeVersion && !assertsLikeSource(active, command.resolved)))
  ) {
    throw new MaterializationConflictError(
      "source-materialization",
      "Projection delta no longer matches the active source or its definition."
    )
  }
}
