import { createSixbError, toSixbFailure } from "../errors/internal"
import type { SixbFailure } from "../errors/types"
import { appendEventsIn } from "../events/log-entries"
import type { EventDraft } from "../events/types"
import { pipelineRunCancelledEvents } from "../pipelines/run-events"
import type { PipelineDefinition } from "../pipelines/types"
import type { SixbRuntimeContext } from "../runtime/types"
import type {
  CancelRunInput,
  CancelRunResult,
  PipelineRunRecord,
  ProjectionRunRecord,
  StorageTransaction,
  SyncRunRecord,
} from "../storage"
import { syncRunFinishedEvent } from "../syncs/run-events"

type CancelContext = Pick<SixbRuntimeContext, "projectId" | "storage">

/**
 * Ends a sync run, unless it is saving its rows or over. Its worker finds out when it next renews
 * its lease or prepares its commit, and what it read is left where it is.
 */
export function cancelSyncRun(
  context: CancelContext,
  run: SyncRunRecord
): Promise<CancelRunResult<SyncRunRecord>> {
  const { syncId, id: runId } = run
  const input = cancelInput(context, runId, "Sync", { syncId, runId })

  return cancelWithEvents(
    context,
    run,
    (tx) => requireRuns(tx.syncRuns).cancel(input),
    async (_tx, ended) => [syncRunFinishedEvent(ended)]
  )
}

/** Ends a pipeline run with its running step, unless that step is saving its rows. */
export function cancelPipelineRun(
  context: CancelContext,
  run: PipelineRunRecord,
  pipeline: PipelineDefinition | null
): Promise<CancelRunResult<PipelineRunRecord>> {
  const { pipelineId, id: runId } = run
  const input = cancelInput(context, runId, "Pipeline", { pipelineId, runId })

  return cancelWithEvents(
    context,
    run,
    (tx) => requireRuns(tx.pipelineRuns).cancel(input),
    (tx, ended) => pipelineRunCancelledEvents(requireRuns(tx.pipelineRuns), ended, pipeline)
  )
}

/** Rolls the cancel back: the run saved all it was for, so it is as good as over. */
class ProjectionAppliedError extends Error {
  readonly name = "ProjectionAppliedError"
}

/**
 * Ends a projection run. What it committed so far stays, as after a run that failed, and the next
 * run of the projection goes on from there. One that saved all of its version is `saving`: its worker
 * is about to say that it succeeded.
 */
export async function cancelProjectionRun(
  context: CancelContext,
  run: ProjectionRunRecord
): Promise<CancelRunResult<ProjectionRunRecord>> {
  const { projectId, storage } = context
  const { projectionId, protocol } = run.identity
  const input = cancelInput(context, run.id, "Projection", { projectionId, runId: run.id })

  // Its commits overlap, and a cancel waits for those that are open: it must see the last one.
  if (protocol === "replacement") await requireRuns(storage.projectionRuns).interrupt(input)

  try {
    return await storage.transaction(
      async (tx) => {
        const result = await requireRuns(tx.projectionRuns).cancel(input)
        if (result.outcome !== "cancelled") return result

        const applied =
          protocol === "replacement"
            ? await tx.ontology.commits.getByOrigin({
                projectId,
                origin: { kind: "projection", projectionRunId: run.id },
              })
            : result.run.telemetryCheckpoint?.inputExhausted
        if (applied) throw new ProjectionAppliedError()
        return result
      },
      { isolation: "readCommitted" }
    )
  } catch (error) {
    if (!(error instanceof ProjectionAppliedError)) throw error

    const stored = await requireRuns(storage.projectionRuns).getById({ projectId, id: run.id })
    return { outcome: "saving", run: stored ?? run }
  }
}

/**
 * Whether someone cancelled the run, rather than the project ending one that lost its worker: only
 * what someone stopped must not start again by itself.
 */
export function wasCancelledByRequest(run: {
  readonly status: string
  readonly error?: SixbFailure
}): boolean {
  const details = run.error?.details
  return (
    run.status === "cancelled" &&
    typeof details === "object" &&
    details !== null &&
    "requested" in details &&
    details.requested === true
  )
}

function cancelInput(
  { projectId }: CancelContext,
  id: string,
  name: "Sync" | "Pipeline" | "Projection",
  details: Readonly<Record<string, string>>
): CancelRunInput {
  const cancelledAt = new Date()
  const cancelled = createSixbError("runtime.cancelled", `[Sixb] ${name} run cancelled.`, {
    details: { ...details, requested: true },
  })

  return {
    projectId,
    id,
    cancelledAt,
    error: toSixbFailure(cancelled, {
      allowedCodes: ["runtime.cancelled"],
      at: cancelledAt,
    }),
  }
}

/** Cancels, and logs what tells of it in the same transaction: the two go together or not. */
function cancelWithEvents<TRun extends { readonly id: string; readonly executionId: string }>(
  { projectId, storage }: CancelContext,
  run: TRun,
  cancel: (tx: StorageTransaction) => Promise<CancelRunResult<TRun>>,
  eventsOf: (tx: StorageTransaction, ended: TRun) => Promise<readonly EventDraft[]>
): Promise<CancelRunResult<TRun>> {
  return storage.transaction(
    async (tx) => {
      const result = await cancel(tx)
      if (result.outcome !== "cancelled") return result

      const execution = await tx.executions.getById({ projectId, id: run.executionId })
      await appendEventsIn(tx, {
        projectId,
        correlationId: execution?.correlationId ?? run.id,
        events: await eventsOf(tx, result.run),
      })
      return result
    },
    { isolation: "readCommitted" }
  )
}

function requireRuns<TRuns>(runs: TRuns | undefined): TRuns {
  if (!runs) throw new Error("[Sixb] Run storage is not configured.")
  return runs
}
