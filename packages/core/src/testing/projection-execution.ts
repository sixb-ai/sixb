import type { TrustedPrimitiveRef } from "../execution"
import type { ProjectionRunFinishInput } from "../materialization/model"
import type {
  ProjectionExecution,
  ProjectionRunClaim,
  ProjectionRunRecord,
  ProjectionRunStorage,
  QueueProjectionRunInput,
  Storage,
} from "../storage"
import type { ExecutionStorage } from "../storage/executions"

type ProjectionRunQueueFixtureInput = QueueProjectionRunInput extends infer TInput
  ? TInput extends QueueProjectionRunInput
    ? Omit<TInput, "executionId">
    : never
  : never

/** Create the durable execution required by a Projection-run storage fixture. */
export async function createTestProjectionExecution(
  executions: ExecutionStorage,
  input: {
    readonly projectId: string
    readonly projectionId: string
    readonly runId: string
    readonly datasetId: string
    readonly datasetVersionId: string
    readonly executionId?: string
  }
): Promise<string> {
  const executionId = input.executionId ?? `test_projection_execution:${input.runId}`
  const existing = await executions.getById({ projectId: input.projectId, id: executionId })
  if (existing) return executionId

  const primitive: TrustedPrimitiveRef = {
    kind: "projection",
    id: input.projectionId,
    runId: input.runId,
  }
  await executions.create({
    id: executionId,
    projectId: input.projectId,
    executor: { type: "primitive", kind: primitive.kind, runId: primitive.runId },
    source: {
      type: "datasetVersion",
      datasetId: input.datasetId,
      versionId: input.datasetVersionId,
    },
    correlationId: `test_correlation:${input.runId}`,
    authorizationRef: { type: "trustedPrimitive", primitive },
  })
  return executionId
}

/** Queue a Projection run with the valid durable execution fixture required by every provider. */
export async function queueTestProjectionRun(
  storage: Pick<Storage, "projectionRuns" | "executions">,
  input: ProjectionRunQueueFixtureInput
): Promise<ProjectionRunRecord> {
  const projectionRuns = requireProjectionRuns(storage)
  const executionId = await createTestProjectionExecution(storage.executions, {
    projectId: input.projectId,
    projectionId: input.identity.projectionId,
    runId: input.id,
    datasetId: input.identity.datasetVersion.datasetId,
    datasetVersionId: input.identity.datasetVersion.versionId,
  })
  return projectionRuns.queue({ ...input, executionId })
}

/**
 * Take a Projection run the way a worker's claim does: the next run `claimNext` takes must be this
 * one. Claims take the oldest ready run first, and runs queued in the same millisecond by id, so a
 * test takes its runs in that order or queues them at times of its own.
 */
export async function takeTestProjectionRun(
  projectionRuns: Pick<ProjectionRunStorage, "claimNext">,
  input: { readonly projectId: string; readonly id: string }
): Promise<ProjectionRunClaim> {
  const taken = await projectionRuns.claimNext({ projectId: input.projectId })
  if (!taken) {
    throw new Error(`[SixbTest] No Projection run was ready to claim; expected '${input.id}'.`)
  }
  if (taken.run.id !== input.id) {
    throw new Error(
      `[SixbTest] The next Projection run a worker claims is '${taken.run.id}', not '${input.id}': ` +
        "claims take the oldest ready run first, then the lowest id."
    )
  }

  const { execution, ...run } = taken.run
  return { run, execution: { projectionRunId: run.id, executionToken: execution.token } }
}

/** Queue a Projection run, with its durable execution, and take it as a worker's claim does. */
export async function startTestProjectionRun(
  storage: Pick<Storage, "projectionRuns" | "executions">,
  input: ProjectionRunQueueFixtureInput
): Promise<ProjectionRunClaim> {
  const projectionRuns = requireProjectionRuns(storage)
  await queueTestProjectionRun(storage, input)
  return takeTestProjectionRun(projectionRuns, input)
}

/**
 * What a worker that takes over a run its last execution held does: the run is handed back, its
 * attempt spent, and claimed again under a new token, which fences every write of the old one.
 */
export async function reclaimTestProjectionRun(
  projectionRuns: Pick<ProjectionRunStorage, "claimNext" | "handBack">,
  input: { readonly projectId: string; readonly execution: ProjectionExecution }
): Promise<ProjectionRunClaim> {
  const { projectId, execution } = input
  const handedBack = await projectionRuns.handBack({
    projectId,
    id: execution.projectionRunId,
    executionToken: execution.executionToken,
    spentAttempt: true,
  })
  if (!handedBack) {
    throw new Error(
      `[SixbTest] Projection run '${execution.projectionRunId}' is no longer held by this execution.`
    )
  }
  return takeTestProjectionRun(projectionRuns, { projectId, id: execution.projectionRunId })
}

function requireProjectionRuns(
  storage: Pick<Storage, "projectionRuns">
): NonNullable<Storage["projectionRuns"]> {
  if (!storage.projectionRuns)
    throw new Error("Projection run storage is not configured for this test.")
  return storage.projectionRuns
}

/** A materializer bound to a run's execution scope, which can end the run. */
interface ProjectionRunFinisher {
  readonly projections: {
    finishRun(input: ProjectionRunFinishInput): Promise<ProjectionRunRecord>
  }
}

/**
 * Ends a test's replacement run as its worker does once the run has nothing left to do. One run of
 * a projection runs at a time, so a test that publishes version after version ends each run before
 * the next one starts. The run's commit decides how it ends: `succeeded` if it landed, `failed` if
 * not, which releases the candidate it staged.
 */
export function endTestProjectionRun(
  materializer: ProjectionRunFinisher,
  input: Pick<ProjectionRunFinishInput, "source" | "datasetVersion" | "execution">
): Promise<ProjectionRunRecord> {
  return materializer.projections.finishRun({ ...input, protocol: "replacement", status: "failed" })
}
