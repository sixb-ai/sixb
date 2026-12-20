import {
  MaterializationConflictError,
  MaterializationValidationError,
} from "../../materialization/errors"
import type {
  PinnedDatasetVersion,
  ProjectionMaterializationIdentity,
  ProjectionRunFinishInput,
  ProjectionRunTerminalDecision,
} from "../../materialization/model"
import type { ProjectionDefinition, ResolvedProjection } from "../../projections/types"
import type { ProjectionRunRecord } from "../../storage"
import type { OntologyCommitRecord } from "../../storage/ontology"
import type { MaterializerContext, MaterializerStorage } from "../context"
import { withSerializationRetry } from "../execution/commit-lifecycle"
import {
  type LockedProjectionExecution,
  lockProjectionRunForMaterialization,
} from "../execution/run-correlation"
import {
  assertMaterializerRunExecution,
  assertTrustedPrimitiveMutationExecution,
  ensureMaterializerExecution,
  type MaterializerExecution,
  prepareMaterializerExecution,
} from "../execution/scope"
import type { MaterializerCommand } from "../materializer"
import {
  normalizePinnedDatasetVersion,
  normalizeProjectionExecution,
  normalizeProjectionSourceRef,
} from "../shared/normalize"
import { createProjectionRunMaterializationIdentity } from "../shared/projection-run"

interface PreparedProjectionRunFinish {
  readonly projectId: string
  readonly input: ProjectionRunFinishInput
  /**
   * The deployed definition a telemetry success must match. Every other decision needs none: it
   * only has to hold the run's execution token, and it must stay possible after a deploy changed
   * or removed the projection, or the run could never end. A replacement success is proven by its
   * commit instead, which was checked against the deployed definition when it landed.
   */
  readonly deployed: DeployedProjectionIdentity | null
  readonly finishedAt: Date
  readonly execution: MaterializerExecution
}

interface DeployedProjectionIdentity {
  readonly identity: ProjectionMaterializationIdentity
  readonly resolved: ResolvedProjection<ProjectionDefinition>
}

/**
 * Ends the run and returns it as it ended, which for a replacement run its commit decides. Under
 * READ COMMITTED, locking the run waits for a commit of the run still in progress, and what is
 * read next sees it: a snapshot taken before the wait would miss that commit.
 */
export async function finishProjectionRun(
  context: MaterializerContext,
  raw: MaterializerCommand<ProjectionRunFinishInput>
): Promise<ProjectionRunRecord> {
  const command = prepareProjectionRunFinish(context, raw)
  return withSerializationRetry(context, () =>
    context.storage.transaction((storage) => finishProjectionRunTransaction(storage, command), {
      isolation: "readCommitted",
    })
  )
}

function prepareProjectionRunFinish(
  context: Pick<MaterializerContext, "projectId" | "projectionRegistry" | "clock">,
  raw: MaterializerCommand<ProjectionRunFinishInput>
): PreparedProjectionRunFinish {
  assertValidTerminalDecision(raw.input)
  const source = normalizeProjectionSourceRef(raw.input.source)
  const datasetVersion = normalizePinnedDatasetVersion(raw.input.datasetVersion)
  const projectionExecution = normalizeProjectionExecution(raw.input.execution)
  const input = { ...raw.input, source, datasetVersion, execution: projectionExecution }
  return {
    projectId: context.projectId,
    input,
    deployed:
      input.protocol === "telemetry" && input.status === "succeeded"
        ? resolveDeployedTelemetry(context, input)
        : null,
    finishedAt: new Date(raw.input.finishedAt ?? context.clock()),
    execution: prepareMaterializerExecution(context.projectId, raw.scope),
  }
}

function resolveDeployedTelemetry(
  context: Pick<MaterializerContext, "projectionRegistry">,
  input: ProjectionRunFinishInput
): DeployedProjectionIdentity {
  const resolved = context.projectionRegistry.resolveTelemetry(input.source.projectionId)
  if (resolved.datasetId !== input.datasetVersion.datasetId) {
    throw new MaterializationValidationError(
      `Projection '${resolved.projectionId}' requires dataset '${resolved.datasetId}'.`
    )
  }
  const identity = createProjectionRunMaterializationIdentity({
    resolved,
    datasetVersion: input.datasetVersion,
  })
  return { identity, resolved }
}

async function finishProjectionRunTransaction(
  storage: MaterializerStorage,
  command: PreparedProjectionRunFinish
): Promise<ProjectionRunRecord> {
  await ensureMaterializerExecution(storage.executions, command.execution)
  assertTrustedPrimitiveMutationExecution(command.execution, {
    kind: "projection",
    id: command.input.source.projectionId,
    runId: command.input.execution.projectionRunId,
  })
  const { projectionRuns, run } = command.deployed
    ? await lockProjectionRunForMaterialization(storage, {
        projectId: command.projectId,
        projectionRunId: command.input.execution.projectionRunId,
        executionToken: command.input.execution.executionToken,
        identity: command.deployed.identity,
        resolved: command.deployed.resolved,
        updatesRun: true,
      })
    : await lockProjectionRunAsStored(storage, command)
  assertMaterializerRunExecution(command.execution, run.executionId, `Projection run '${run.id}'`)

  const decision =
    command.input.protocol === "replacement"
      ? await replacementDecision(storage, projectionRuns, run, command)
      : terminalDecision(command.input)

  if (decision.protocol === "replacement" && decision.status !== "succeeded") {
    // The candidate belongs to the run: once the run ends, nothing may adopt or activate it.
    await storage.ontology.sources.abandon({
      kind: "run",
      projectId: command.projectId,
      source: command.input.source,
      execution: command.input.execution,
      abandonedAt: command.finishedAt.toISOString(),
    })
  }

  return projectionRuns.finish({
    id: command.input.execution.projectionRunId,
    projectId: command.projectId,
    executionToken: command.input.execution.executionToken,
    identity: run.identity,
    ...decision,
    finishedAt: command.finishedAt,
  })
}

/**
 * Once its commit landed, a replacement run applied its version and ends `succeeded`, whatever
 * the caller decided. Otherwise a run whose finish was lost could never end: a redelivery that
 * finds it stale, a deploy that changed its projection or a run that gave up all decide something
 * else. Without a commit, the run cannot succeed.
 */
async function replacementDecision(
  storage: MaterializerStorage,
  projectionRuns: LockedProjectionExecution["projectionRuns"],
  run: ProjectionRunRecord,
  command: PreparedProjectionRunFinish
): Promise<ProjectionRunTerminalDecision> {
  const commit = await storage.ontology.commits.getByOrigin({
    projectId: command.projectId,
    origin: { kind: "projection", projectionRunId: run.id },
  })
  if (commit) {
    assertReplacementCommitCorrelation(commit, run, command)
    return { protocol: "replacement", status: "succeeded" }
  }
  if (command.input.status === "succeeded") {
    throw new MaterializationConflictError(
      "run-correlation",
      `Projection replacement run '${run.id}' cannot succeed before its ontology commit exists.`
    )
  }
  if (command.input.status === "superseded") await assertRunSuperseded(projectionRuns, command)
  return terminalDecision(command.input)
}

/**
 * Checked again here, under the finish transaction, rather than trusted from the caller's earlier
 * read: the newer run may have failed since, and a run superseded by a failure would leave the
 * projection with neither version.
 */
async function assertRunSuperseded(
  projectionRuns: LockedProjectionExecution["projectionRuns"],
  command: PreparedProjectionRunFinish
): Promise<void> {
  const newer = await projectionRuns.findSupersedingRun({
    projectId: command.projectId,
    id: command.input.execution.projectionRunId,
  })
  if (newer) return
  throw new MaterializationConflictError(
    "run-correlation",
    `Projection run '${command.input.execution.projectionRunId}' cannot be superseded: no run of a later dataset version stands to replace it.`
  )
}

/** Locks a run by the identity it was pinned with, for a decision that needs no definition. */
async function lockProjectionRunAsStored(
  storage: MaterializerStorage,
  command: PreparedProjectionRunFinish
): Promise<LockedProjectionExecution> {
  const projectionRuns = storage.projectionRuns
  if (!projectionRuns) {
    throw new MaterializationValidationError(
      "Storage transaction does not provide projection run capabilities."
    )
  }
  const { input } = command
  const stored = await projectionRuns.getById({
    projectId: command.projectId,
    id: input.execution.projectionRunId,
  })
  if (
    !stored ||
    stored.identity.projectionId !== input.source.projectionId ||
    stored.identity.protocol !== input.protocol ||
    !datasetVersionsEqual(stored.identity.datasetVersion, input.datasetVersion)
  ) {
    throw new MaterializationConflictError(
      "run-correlation",
      `Projection run '${input.execution.projectionRunId}' does not match its finish decision.`
    )
  }
  const run = await projectionRuns.lockForMaterialization(
    {
      id: stored.id,
      projectId: command.projectId,
      executionToken: input.execution.executionToken,
      identity: stored.identity,
    },
    { updatesRun: true }
  )
  return { projectionRuns, run }
}

function assertValidTerminalDecision(input: ProjectionRunFinishInput): void {
  if (input.protocol !== "replacement" && input.protocol !== "telemetry") {
    throw new MaterializationValidationError("Projection finish protocol is invalid.")
  }
  if (
    input.status !== "succeeded" &&
    input.status !== "failed" &&
    input.status !== "cancelled" &&
    input.status !== "superseded"
  ) {
    throw new MaterializationValidationError("Projection finish status must be terminal.")
  }
  if (input.status === "superseded" && input.protocol !== "replacement") {
    throw new MaterializationValidationError("Only a replacement projection run can be superseded.")
  }
  const inputExhausted = "inputExhausted" in input ? input.inputExhausted : undefined
  if (input.status === "succeeded" && input.protocol === "telemetry") {
    if (inputExhausted === true) return
    throw new MaterializationValidationError(
      "Telemetry projection success requires an explicit exhausted-input acknowledgement."
    )
  }
  if (inputExhausted !== undefined) {
    throw new MaterializationValidationError(
      "Only telemetry projection success can acknowledge exhausted input."
    )
  }
}

function terminalDecision(input: ProjectionRunFinishInput): ProjectionRunTerminalDecision {
  if (input.status === "superseded") {
    return { protocol: "replacement", status: "superseded" }
  }
  if (input.status !== "succeeded") {
    return {
      protocol: input.protocol,
      status: input.status,
      ...(input.error === undefined ? {} : { error: input.error }),
    }
  }
  if (input.protocol === "telemetry") {
    return { protocol: "telemetry", status: "succeeded", inputExhausted: true }
  }
  return { protocol: "replacement", status: "succeeded" }
}

/** The commit is the run's own: made by its execution, for its version, under its identity. */
function assertReplacementCommitCorrelation(
  commit: OntologyCommitRecord,
  run: ProjectionRunRecord,
  command: PreparedProjectionRunFinish
): void {
  const { input } = command
  const { identity } = run
  if (
    commit.origin.kind !== "projection" ||
    commit.executionId !== command.execution.executionId ||
    commit.intent.kind !== "projection" ||
    commit.result.kind !== "projection" ||
    commit.origin.projectionRunId !== run.id ||
    commit.origin.projectionId !== input.source.projectionId ||
    commit.intent.source.projectionId !== input.source.projectionId ||
    !datasetVersionsEqual(commit.intent.datasetVersion, input.datasetVersion) ||
    commit.ontologyRevision !== identity.ontologyRevision ||
    commit.projectionRevision !== identity.projectionRevision ||
    commit.ownershipHash !== identity.ownershipHash
  ) {
    throw new MaterializationConflictError(
      "run-correlation",
      `Projection replacement run '${run.id}' commit identity does not match.`
    )
  }
}

function datasetVersionsEqual(left: PinnedDatasetVersion, right: PinnedDatasetVersion): boolean {
  return (
    left.datasetId === right.datasetId &&
    left.versionId === right.versionId &&
    left.createdAt === right.createdAt
  )
}
