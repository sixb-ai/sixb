import type { EventDraft } from "../events/types"
import type {
  PipelineRunRecord,
  PipelineRunStatus,
  PipelineRunStorage,
  PipelineStepRunRecord,
} from "../storage/pipeline-runs"
import { endedWith } from "../storage/run-claim"
import type { PipelineDefinition } from "./types"

/** Where a step stands in its run. */
export interface PipelineStepPosition {
  readonly stepIndex: number
  readonly totalSteps: number
}

/**
 * Where a step of a run stands in its pipeline. One a deploy removed stands where its run started it.
 * `steps` is what the run recorded, in the order it started them.
 */
export function pipelineStepPosition(
  pipeline: PipelineDefinition | null | undefined,
  steps: readonly PipelineStepRunRecord[],
  step: PipelineStepRunRecord
): PipelineStepPosition {
  const nodes = pipeline?.graph.nodes ?? []
  const defined = nodes.findIndex((node) => node.step.id === step.stepId)
  const stepIndex = defined < 0 ? steps.findIndex(({ id }) => id === step.id) : defined

  return { stepIndex, totalSteps: Math.max(nodes.length, stepIndex + 1) }
}

/**
 * Keyed by the start, because it is said by whoever first executes the run, not by the claim that
 * starts it: a worker that dies in between leaves it to the next one, which says the same.
 */
export function pipelineRunStartedEvent(run: PipelineRunRecord): EventDraft {
  if (!run.startedAt) {
    throw new Error(`[Sixb] Pipeline run '${run.id}' started without a start time.`)
  }
  const startedAt = run.startedAt.toISOString()

  return {
    type: "pipeline.run.started",
    idempotencyKey: `pipeline.run.started:${run.id}:${startedAt}`,
    payload: { pipelineId: run.pipelineId, runId: run.id, startedAt },
  }
}

export function pipelineRunFinishedEvent(run: PipelineRunRecord): EventDraft {
  return {
    type: "pipeline.run.finished",
    payload: {
      pipelineId: run.pipelineId,
      runId: run.id,
      status: requireEnded(run.status, `Pipeline run '${run.id}'`),
      ...(run.output ? { datasetId: run.output.datasetId, versionId: run.output.versionId } : {}),
      ...(run.error ? { error: run.error } : {}),
    },
  }
}

export function pipelineStepStartedEvent(
  step: PipelineStepRunRecord,
  position: PipelineStepPosition
): EventDraft {
  return {
    type: "pipeline.run.step.started",
    payload: { ...stepPayload(step, position), startedAt: step.startedAt.toISOString() },
  }
}

export function pipelineStepFinishedEvent(
  step: PipelineStepRunRecord,
  position: PipelineStepPosition
): EventDraft {
  if (!step.finishedAt) {
    throw new Error(`[Sixb] Pipeline step run '${step.id}' finished without a finish time.`)
  }

  return {
    type: "pipeline.run.step.finished",
    payload: {
      ...stepPayload(step, position),
      status: requireEnded(step.status, `Pipeline step run '${step.id}'`),
      finishedAt: step.finishedAt.toISOString(),
      ...(step.output ? { versionId: step.output.versionId } : {}),
      ...(step.rowsWritten === undefined ? {} : { rowsWritten: step.rowsWritten }),
      ...(step.error ? { error: step.error } : {}),
    },
  }
}

/** What tells of a cancelled run: the steps that ended with it, at its time, then the run. */
export async function pipelineRunCancelledEvents(
  runs: Pick<PipelineRunStorage, "listSteps">,
  run: PipelineRunRecord,
  pipeline: PipelineDefinition | null | undefined
): Promise<readonly EventDraft[]> {
  const { steps } = await runs.listSteps({
    projectId: run.projectId,
    pipelineRunId: run.id,
    order: "asc",
  })

  return [
    ...steps
      .filter((step) => endedWith(run, step))
      .map((step) => pipelineStepFinishedEvent(step, pipelineStepPosition(pipeline, steps, step))),
    pipelineRunFinishedEvent(run),
  ]
}

function stepPayload(step: PipelineStepRunRecord, position: PipelineStepPosition) {
  return {
    pipelineId: step.pipelineId,
    runId: step.pipelineRunId,
    stepRunId: step.id,
    stepId: step.stepId,
    stepIndex: position.stepIndex,
    totalSteps: position.totalSteps,
    datasetId: step.datasetId,
  }
}

function requireEnded(
  status: PipelineRunStatus,
  what: string
): Exclude<PipelineRunStatus, "queued" | "running"> {
  if (status === "queued" || status === "running") {
    throw new Error(`[Sixb] ${what} is ${status}, so it has not finished.`)
  }
  return status
}
